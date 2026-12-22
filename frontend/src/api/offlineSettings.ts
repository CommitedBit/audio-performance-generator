import type { TimelineEdit } from '../store/timelineEdits';

export type Setting = 'gain' | 'fadeIn' | 'fadeOut';
type SettingEdit = TimelineEdit & { kind: Setting };

export function isSetting(edit: TimelineEdit): edit is SettingEdit {
  return edit.kind === 'gain' || edit.kind === 'fadeIn' || edit.kind === 'fadeOut';
}

// A slider can produce several gestures before reconnect. Compare its
// final value, leaving other controls and clips in their original order.
export function settingGroup(edits: readonly TimelineEdit[], first: SettingEdit) {
  const later = edits.slice(edits.indexOf(first) + 1).filter((e): e is SettingEdit =>
    e.clipId === first.clipId && e.kind === first.kind);
  return { later, mine: later.at(-1)?.after ?? first.after };
}
