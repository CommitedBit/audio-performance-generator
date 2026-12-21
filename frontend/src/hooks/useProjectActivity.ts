import { useEffect, useEffectEvent, useState } from 'react';
import { accountRequest, currentSession } from '../api/accounts';
import { accountSignal } from '../api/accountScope';
import { newId } from '../lib/id';
import store, { type ProjectState } from '../store/useProjectStore';
import type { Clip } from '../types/timeline';

type Server = NonNullable<ProjectState['server']>;
type Preview = { clip: Clip; patch: Partial<Clip> } | null;
type Peer = { name: string } | { name: string; clipId: string; start: number; duration: number };

function validPeer(value: unknown, server: Server): value is Peer {
  if (!value || typeof value !== 'object' || !('name' in value) ||
      typeof value.name !== 'string' || !value.name.trim()) return false;
  if (Object.keys(value).length === 1) return true;
  if (Object.keys(value).length !== 4 || !('clipId' in value) || !('start' in value) ||
      !('duration' in value)) return false;
  return server.clean.clips.some(c => c.id === value.clipId) &&
    typeof value.start === 'number' && value.start >= 0 &&
    typeof value.duration === 'number' && value.duration > 0 &&
    Number.isFinite(value.start + value.duration);
}

function geometry(preview: Preview) {
  if (!preview) return { state: 'here' };
  const { clip, patch } = preview;
  return { state: 'preview', clipId: clip.id, start: String(patch.start ?? clip.start),
    duration: String(patch.duration ?? clip.duration) };
}

// A heartbeat exchanges only the latest pointer position. Peer activity
// never enters the project, playback engine, draft writer or save queue.
export function useProjectActivity(server: Server | undefined, preview: Preview): Peer[] {
  const [roster, setRoster] = useState<{ server: Server; peers: Peer[] }>();
  // A fresh visit can reuse clip IDs while the previous pointer is down.
  const sample = useEffectEvent(() =>
    preview && server?.clean.clips.includes(preview.clip) ? preview : null);

  useEffect(() => {
    if (!server?.liveVisit || !server.activity || typeof currentSession !== 'object' ||
        server.accountId !== currentSession.id) return;
    const scope = accountSignal();
    let visit = newId();
    let seq = 0;
    let pending: AbortController | undefined;
    let last: Preview = null;
    let ticks = 0;
    let watching = false;
    let paused = false;

    const send = (payload: object, signal: AbortSignal) =>
      accountRequest(`projects/${server.id}/activity`, 'POST',
        JSON.stringify({ visit, seq: String(++seq), ...payload }), signal,
        server.accountId, { projectId: server.id, ifMatch: server.etag });

    const tick = async () => {
      if (paused || scope.aborted || store.getState().server !== server) return;
      const current = sample();
      // Stay responsive while watching a peer drag. Idle visits need
      // only every fourth tick to keep their three-second lease.
      if (seq && !watching && current === last && ++ticks < 4) return;
      if (pending) {
        // A cancellation can overtake a preview using its sequence.
        if (current || !last) return;
        pending.abort();
      }
      ticks = 0;
      last = current;
      const controller = new AbortController();
      pending = controller;
      const { signal } = controller;
      const deadline = setTimeout(() => {
        if (pending !== controller) return;
        controller.abort();
        pending = undefined;
        watching = false;
        setRoster(undefined);
      }, 1800);
      signal.addEventListener('abort', () => clearTimeout(deadline), { once: true });
      try {
        const response = await send(geometry(current), signal);
        if (response.status !== 200) throw new Error();
        const data = await response.json();
        if (!Array.isArray(data?.peers) || Object.keys(data).length !== 1 ||
            !data.peers.every((p: unknown) => validPeer(p, server))) {
          throw new Error();
        }
        if (signal.aborted || scope.aborted || store.getState().server !== server) return;
        watching = data.peers.some((p: Peer) => 'clipId' in p);
        setRoster(old => old?.server === server && JSON.stringify(old.peers) === JSON.stringify(data.peers)
          ? old : { server, peers: data.peers });
      } catch {
        // An unavailable roster must not block an edit or a live update.
        if (pending === controller) {
          watching = false;
          setRoster(undefined);
        }
      } finally {
        clearTimeout(deadline);
        if (pending === controller) pending = undefined;
      }
    };

    const stop = () => {
      if (paused) return;
      paused = true;
      pending?.abort();
      pending = undefined;
      if (!scope.aborted) {
        // The browser can drop this on close. The gateway also expires
        // visits whose owner stops checking in.
        void send({ state: 'leave' }, AbortSignal.timeout(1800)).catch(() => {});
      }
    };
    const hide = () => {
      stop();
      setRoster(undefined);
    };
    const show = () => {
      if (!paused || scope.aborted) return;
      visit = newId();
      seq = 0;
      watching = false;
      paused = false;
      void tick();
    };
    scope.addEventListener('abort', hide);
    window.addEventListener('pagehide', hide);
    window.addEventListener('pageshow', show);
    const timer = setInterval(tick, 160);
    void tick();
    return () => {
      clearInterval(timer);
      scope.removeEventListener('abort', hide);
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('pageshow', show);
      stop();
    };
  }, [server]);

  return roster && roster.server === server ? roster.peers : [];
}
