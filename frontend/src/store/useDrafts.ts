import { useEffect } from 'react';
import { create } from 'zustand';
import { onAccountChange } from '../api/accountScope';
import { currentSession } from '../api/accounts';
import {
  AccessDenied, requestDrafts, sameValue, submission, type DraftKind,
  type DraftValue, type Submission, type Target, type Variant,
} from '../api/drafts';
import projects from './useProjectStore';

export type { DraftKind, DraftValue };

type Status = 'loading' | 'empty' | 'saved' | 'saving' | 'load-error' | 'save-error' | 'denied';
type Slot = {
  status: Status;
  value: DraftValue;
  variants: Variant[];
  base: Target;
  // Reads and saves to the same draft keep this identity. Switching
  // variants retires earlier reads, even after switching back.
  selection?: symbol;
  pending?: Submission;
  timer?: ReturnType<typeof setTimeout>;
};
type Slots = Partial<Record<DraftKind, Slot>>;
const blank: Slot = {
  status: 'loading', value: { text: '', settings: { model: '', voice: '', seconds: null } },
  variants: [], base: { id: null, revision: 0 },
};

// The author can navigate to Projects while a draft is saving. Keep one
// writer per kind for the lifetime of this account's open story.
let visit = new AbortController();
let edits = 0;
// A manual refresh can outlive the editor that started it. Check the
// current editor's uncommitted duration even after returning from Projects.
const pendingDurations = new Set<DraftKind>();
const useBook = create<{ slots: Slots; signal: AbortSignal }>(() => ({ slots: {}, signal: visit.signal }));
const slots = () => useBook.getState().slots;

function set(kind: DraftKind, slot: Slot) {
  useBook.setState({ slots: { ...slots(), [kind]: slot } });
}

function unsaved(slot: Slot) {
  return slot.timer !== undefined || !!slot.pending;
}

export function hasPendingDrafts() {
  return Object.values(slots()).some(unsaved);
}

export function draftEditNumber() {
  return edits;
}

function reset(denied = false) {
  const previous = visit;
  visit = new AbortController();
  pendingDurations.clear();
  const next: Slots = {};
  for (const kind of ['voice', 'music', 'sfx'] as const) {
    const slot = slots()[kind];
    if (!slot) continue;
    clearTimeout(slot.timer);
    // An access failure hides all three kinds. Retain unconfirmed words
    // for an explicit retry only after a successful access check.
    if (denied) next[kind] = {
      ...blank, status: 'denied',
      ...(unsaved(slot) && { value: slot.value, base: slot.base,
        pending: slot.pending ?? submission(slot.value, slot.base) }),
    };
  }
  previous.abort();
  useBook.setState({ slots: next, signal: visit.signal });
}

onAccountChange(() => reset());
projects.subscribe((now, before) => {
  // A live update can rename a track without ending the draft author's
  // visit. Legacy opens still use their fresh tracks array as the boundary.
  const visit = now.server?.liveVisit ?? now.project.tracks;
  if (visit !== (before.server?.liveVisit ?? before.project.tracks) || now.server?.id !== before.server?.id ||
      now.server?.accountId !== before.server?.accountId || now.server?.role !== before.server?.role) reset();
  else if (now.server?.liveStopped && !before.server?.liveStopped) reset(true);
});

function author() {
  const { project, server } = projects.getState();
  return server && !server.liveStopped && server.role !== 'viewer' && server.id === project.id &&
    typeof currentSession === 'object' && currentSession.id === server.accountId ? server : undefined;
}

function selected(variants: Variant[], id: string | null, selection = Symbol()): Slot {
  const item = variants.find(v => v.id === id) ?? variants[0];
  if (!item) return { ...blank, status: 'empty' };
  const { text, settings, revision } = item;
  return { status: 'saved', selection, value: { text, settings }, variants, base: { id: item.id, revision } };
}

function cleanSelection(kind: DraftKind, prior: Slot) {
  const now = slots()[kind];
  if (!prior.selection || now?.selection !== prior.selection || now.base.id !== prior.base.id ||
      unsaved(now) || pendingDurations.has(kind) || (now.status !== 'saved' && now.status !== 'loading')) return;
  return now;
}

function acceptNewer(kind: DraftKind, latest: Slot, variants: Variant[]) {
  const current = variants.find(v => v.id === latest.base.id);
  if (!current || current.revision < latest.base.revision) return false;
  if (current.revision === latest.base.revision) return sameValue(latest.value, current);
  set(kind, selected(variants, current.id, latest.selection));
  return true;
}

async function load(kind: DraftKind, signal: AbortSignal) {
  const server = author();
  const slot = slots()[kind];
  if (signal.aborted || !server || slot?.status === 'loading' || slot?.status === 'saving' ||
      slot?.status === 'save-error') return;
  const loading: Slot = { ...(slot ?? blank), status: 'loading' };
  set(kind, loading);
  try {
    const { variants } = await requestDrafts(server.id, server.accountId, kind, signal);
    if (signal.aborted) return;
    // A post-take check can reopen the editor before this read returns.
    // Compare both replies by revision while the same selection stays clean.
    if (slots()[kind] !== loading) {
      const latest = slot && cleanSelection(kind, slot);
      if (latest) acceptNewer(kind, latest, variants);
      return;
    }
    set(kind, slot?.pending ? { ...slot, variants, status: 'save-error' } :
      selected(variants, slot?.base.id ?? null, slot?.selection));
  } catch (error) {
    if (signal.aborted) return;
    if (error instanceof AccessDenied) reset(true);
    else if (slots()[kind] === loading) set(kind, { ...(slot ?? blank), status: 'load-error' });
  }
}

async function save(kind: DraftKind, signal: AbortSignal) {
  const server = author();
  const slot = slots()[kind];
  if (!server || signal.aborted || !slot) return;
  // A timeout can conceal a committed write. Reuse its exact ID and
  // content on retry, then send newer edits against the receipt.
  const sent = slot.pending ?? submission(slot.value, slot.base);
  set(kind, { ...slot, pending: sent, timer: undefined, status: 'saving' });
  try {
    const { variants, receipt } = await requestDrafts(server.id, server.accountId, kind, signal, sent);
    if (signal.aborted || !receipt) return;
    const latest = slots()[kind]!;
    if (!sameValue(latest.value, sent.value)) {
      set(kind, { ...latest, variants, base: receipt, pending: undefined });
      void save(kind, signal);
    } else {
      set(kind, selected(variants, receipt.id, latest.base.id === receipt.id ? latest.selection : undefined));
    }
  } catch (error) {
    if (signal.aborted) return;
    if (error instanceof AccessDenied) reset(true);
    else set(kind, { ...slots()[kind]!, status: 'save-error' });
  }
}

export default function useDrafts(kind: DraftKind) {
  const { signal, slots: drafts } = useBook();
  const slot = drafts[kind];
  useEffect(() => {
    if (!slots()[kind]) void load(kind, signal);
    return () => {
      if (!signal.aborted) pendingDurations.delete(kind);
    };
  }, [kind, signal]);

  function update(value: DraftValue) {
    const current = slots()[kind];
    if (signal.aborted || !author() || !current || !['saved', 'empty', 'saving', 'save-error'].includes(current.status) ||
        sameValue(current.value, value)) return;
    edits++;
    if (current.pending) {
      set(kind, { ...current, value });
      return;
    }
    clearTimeout(current.timer);
    set(kind, { ...current, value, status: 'saving', timer: setTimeout(() => void save(kind, signal), 400) });
  }

  // Duration stays in the editor until blur. It must also protect the
  // original base from a background read while the writer is typing.
  function editingDuration(pending: boolean) {
    if (signal.aborted) return;
    if (pending) {
      // A switch confirmed between keystrokes must yield to the next digit,
      // even though the draft writer won't receive the duration until blur.
      edits++;
      pendingDurations.add(kind);
    } else pendingDurations.delete(kind);
  }

  async function checkAfterTake(watch: AbortSignal) {
    const server = author();
    if (!server || slot?.status !== 'saved') return true;
    const current = () => watch.aborted || signal.aborted ? undefined : cleanSelection(kind, slot);
    if (!current()) return true;
    try {
      const { variants } = await requestDrafts(server.id, server.accountId, kind, watch);
      const latest = current();
      return !latest || acceptNewer(kind, latest, variants);
    } catch (error) {
      if (!watch.aborted && !signal.aborted && error instanceof AccessDenied) reset(true);
      return !current();
    }
  }

  function select(id: string) {
    const current = slots()[kind];
    if (!signal.aborted && current?.status === 'saved' && current.variants.some(v => v.id === id)) {
      set(kind, selected(current.variants, id));
    }
  }

  function retry() {
    if (signal.aborted) return;
    if (slots()[kind]?.status === 'save-error') void save(kind, signal);
    else if (slots()[kind]?.status === 'load-error') void load(kind, signal);
  }

  const status = author() ? (slot?.status ?? 'loading') : 'denied';
  const pendingKinds = (['voice', 'music', 'sfx'] as const).flatMap(k => {
    const state = drafts[k]?.status;
    return state === 'saving' || state === 'save-error' ? [{ kind: k, failed: state === 'save-error' }] : [];
  });
  const visible = slot && status !== 'denied' && status !== 'loading' && status !== 'load-error' ? slot : blank;
  return {
    signal, status, pendingKinds, value: visible.value, selectedId: visible.base.id, variants: visible.variants,
    update, editingDuration, checkAfterTake, select, retry, refresh: () => void load(kind, signal),
  };
}
