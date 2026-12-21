import { useLayoutEffect, useRef, useState } from 'react';
import useProjectStore, { holdUpdates } from '../store/useProjectStore';
import type { Clip, Project } from '../types/timeline';
import './ClipSettings.css';

const fields = [
  ['gain', 'Gain'],
  ['fadeIn', 'Fade in (seconds)'],
  ['fadeOut', 'Fade out (seconds)'],
] as const;

function selected(project: Project, id?: string) {
  return project.clips.find(clip => clip.id === id) ?? project.clips[0];
}

export default function ClipSettings() {
  const server = useProjectStore(s => s.server);
  const project = useProjectStore(s => s.project);
  const selectedId = useProjectStore(s => s.selectedClipId);
  const clip = selected(project, selectedId);
  if (!server || server.role === 'viewer' || server.id !== project.id || !clip) return null;

  const tracks = new Map(project.tracks.map(track => [track.id, track.name]));
  return (
    <section className="panel clip-settings" aria-label="Clip settings">
      <label>
        Clip
        <select value={clip.id} onChange={event => {
          if (useProjectStore.getState().project === project) {
            useProjectStore.setState({ selectedClipId: event.currentTarget.value });
          }
        }}>
          {project.clips.map((item, index) => (
            <option key={item.id} value={item.id}>
              {index + 1} · {tracks.get(item.trackId)} · {item.label || 'Untitled clip'}
            </option>
          ))}
        </select>
      </label>
      {fields.map(([field, label]) => (
        <ClipField key={[server.accountId, project.id, clip.id, field].join('/')}
          project={project} clip={clip} field={field} label={label} />
      ))}
      <span className="small muted">Gain 1 keeps the original level. Long fades scale to fit during playback.</span>
    </section>
  );
}

type FieldProps = { project: Project; clip: Clip; field: typeof fields[number][0]; label: string };

function ClipField({ project, clip, field, label }: FieldProps) {
  const ref = useRef<HTMLInputElement>(null);
  const [invalid, setInvalid] = useState(false);
  const value = clip[field] ?? (field === 'gain' ? 1 : 0);

  useLayoutEffect(() => {
    const input = ref.current!;
    // Keep partial numbers in the input. A new project can reuse a clip ID,
    // while a save acknowledgement alone must leave typing untouched.
    input.value = String(value);
    // Keep the first keystroke's revision even if a prior save finishes
    // while the user is typing. A cancelled or unchanged edit ends it too.
    let started: number | undefined;
    let resume: ReturnType<typeof holdUpdates>;
    const begin = () => {
      started ??= useProjectStore.getState().server?.revision;
      resume ??= holdUpdates();
    };
    const commit = () => {
      resume?.();
      resume = undefined;
      const revision = started;
      started = undefined;
      const state = useProjectStore.getState();
      if (state.project !== project || !state.server || state.server.role === 'viewer' ||
          selected(project, state.selectedClipId) !== clip) return;
      const next = input.valueAsNumber;
      const otherFade = field === 'fadeIn' ? clip.fadeOut : clip.fadeIn;
      if (!Number.isFinite(next) || next < 0 ||
          (field !== 'gain' && !Number.isFinite(next + (otherFade ?? 0)))) {
        input.value = String(value);
        setInvalid(true);
        return;
      }
      if (next !== value) state.updateClip(clip.id, { [field]: next }, revision);
    };
    // React's onChange also fires on every keystroke. Native change covers
    // the number stepper, which can finish a change without losing focus.
    input.addEventListener('input', begin);
    input.addEventListener('change', commit);
    input.addEventListener('blur', commit);
    return () => {
      input.removeEventListener('input', begin);
      input.removeEventListener('change', commit);
      input.removeEventListener('blur', commit);
      resume?.();
    };
  }, [clip, field, project, value]);

  return (
    <label>
      {label}
      {/* Leave min unset so the stepper starts at the exact saved value,
          including 0.875. Reject negatives only when the edit is finished. */}
      <input ref={ref} aria-label={label} type="number" step="0.01" inputMode="decimal"
        defaultValue={value} onInput={() => setInvalid(false)} onKeyDown={event => {
          if (event.nativeEvent.isComposing || (event.key !== 'Enter' && event.key !== 'Escape')) return;
          event.preventDefault();
          if (event.key === 'Escape') {
            event.currentTarget.value = String(value);
            setInvalid(false);
          }
          event.currentTarget.blur();
        }} />
      {invalid && <span className="error small" role="alert">Use zero or a positive number within range. Previous value restored.</span>}
    </label>
  );
}
