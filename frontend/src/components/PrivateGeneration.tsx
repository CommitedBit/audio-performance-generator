import { useId, useLayoutEffect, useRef, useState } from 'react';
import type { GenerateOptions, ModelsResponse, ProviderInfo } from '../api/client';
import { cancelTake, startTake, type ProjectJob } from '../api/projectJobs';
import { allFor, useModels } from '../hooks/useModels';
import useApprovedVoices from '../hooks/useApprovedVoices';
import { promptLength } from '../lib/promptLength';
import type useDrafts from '../store/useDrafts';
import type { DraftKind, DraftValue } from '../store/useDrafts';

type Props = {
  project: string;
  author: string;
  kind: DraftKind;
  label: string;
  draft: ReturnType<typeof useDrafts>;
  onReady: () => void;
};

type Notice = {
  visit: AbortSignal;
  text: string;
  busy?: boolean;
  cancel?: () => void;
  error?: boolean;
};

function progressText(job: ProjectJob, label: string) {
  if (job.status === 'queued') {
    const ahead = job.queue_position;
    return 'Queued · ' + label + (ahead ? ' · ' + ahead + ' of your requests ahead' : '');
  }
  const phase = job.message === 'waiting for the GPU' ? 'Waiting for the GPU'
    : job.message === 'loading model' ? 'Loading model'
    : job.message === 'saving' ? 'Saving' : 'Generating';
  return phase + ' · ' + label;
}

function draftProvider(models: ModelsResponse, kind: DraftKind, wanted: string) {
  const local = allFor(models, kind).filter(p => p.available && p.remote === false);
  return wanted
    ? local.find(p => p.id === wanted) ?? local.find(p => p.name === wanted)
    : local.find(p => p.id === models.defaults[kind]) ?? local[0];
}

function nativeHint(provider: ProviderInfo) {
  if (provider.capability === 'voice') return 'Built-in English voice only';
  const seconds = provider.params.find(p => p.name === 'seconds');
  if (!seconds || seconds.minimum === null || seconds.maximum === null) return;
  // A saved draft stores whole seconds even if the model accepts fractions.
  return `${Math.ceil(seconds.minimum)}–${Math.floor(seconds.maximum)} seconds · ${seconds.default} seconds if blank`;
}

function choice(
  provider: ProviderInfo | undefined, kind: DraftKind, value: DraftValue, approved: ReturnType<typeof useApprovedVoices>,
): GenerateOptions | string {
  const { model, voice, seconds } = value.settings;
  if (!provider) return model.trim() ? 'Choose an available local model or clear Model preference.'
    : 'No local model is available for this draft.';
  const options: GenerateOptions = { prompt: value.text, provider: provider.id };
  if (kind === 'voice') {
    const voices = provider.voices.filter(v => !v.cloned);
    const name = voice.trim();
    if (name.startsWith('clone:')) {
      if (provider.supports_voice_cloning === false) return 'Clear Voice preference to use the built-in voice on this model.';
      if (provider.id !== 'chatterbox') return 'Choose local Chatterbox to use an approved voice.';
      if (approved.loading) return 'Checking voice approval…';
      if (!approved.voices) return 'Could not check approved voices.';
      if (!approved.voices.includes(name)) return 'This voice is no longer approved for this story.';
      return { ...options, voiceId: name };
    }
    const match = name ? voices.find(v => v.id === name) ?? voices.find(v => v.name === name) : voices[0];
    if (name && !match) return 'Choose a built-in voice or clear Voice preference.';
    if (match) options.voiceId = match.id;
  } else if (seconds !== null) {
    const param = provider.params.find(p => p.name === 'seconds');
    if (!param || seconds < (param.minimum ?? 0) || seconds > (param.maximum ?? Infinity)) {
      return 'Change or clear Duration for this model.';
    }
    options.seconds = seconds;
  }
  return options;
}

export default function PrivateGeneration({ project, author, kind, label, draft, onReady }: Props) {
  const { models, account, expired, error, refresh } = useModels();
  const { signal: visit } = draft;
  const { settings, text } = draft.value;
  const selected = settings.voice.trim().startsWith('clone:') ? settings.voice.trim() : '';
  const dialogue = kind === 'voice' && !!models && allFor(models, 'voice')
    .some(p => p.id === 'chatterbox' && p.available && p.remote === false && p.supports_voice_cloning !== false);
  const approved = useApprovedVoices(project, author, visit, account, dialogue, !!selected);
  const details = useId();
  const active = useRef<AbortController | null>(null);
  const [last, setLast] = useState<Notice>();
  const notice = last?.visit === visit ? last : undefined;

  // A new tab in Private drafts keeps watching the original take. Leaving
  // the editor, losing access or reopening the story ends that watch.
  useLayoutEffect(() => () => {
    active.current?.abort();
    active.current = null;
  }, [visit]);

  if (expired || visit.aborted) return null;
  const provider = models ? draftProvider(models, kind, settings.model.trim()) : undefined;
  // Show the available model when a saved preference belongs to another
  // server, but only the selected provider can receive a request.
  const suggested = provider ?? (models && draftProvider(models, kind, ''));
  const native = suggested?.native_apple ? suggested : undefined;
  const length = promptLength(provider, text);
  const options = length?.over ? 'Shorten the draft to generate a take. You can still save all the text.'
    : models && choice(provider, kind, draft.value, approved);
  const saved = draft.status === 'saved' && !!draft.value.text.trim();

  async function submit() {
    if (!saved || active.current || visit.aborted || account.aborted || !options || typeof options === 'string') return;
    const view = active.current = new AbortController();
    const signal = AbortSignal.any([view.signal, visit, account]);
    let stopping = false;
    let completed = false;
    const watching = () => !completed && !signal.aborted;

    function finish(text: string, error = false) {
      if (signal.aborted) return;
      active.current = null;
      view.abort();
      setLast({ visit, text, error });
    }

    async function cancel(job: ProjectJob) {
      // A delayed poll can show the same job again while DELETE is in flight.
      if (stopping || !watching()) return;
      stopping = true;
      setLast({ visit, busy: true, text: 'Checking cancellation…' });
      try {
        const result = await cancelTake(project, author, job, signal);
        if (!watching()) return;
        if (result === 'cancelled') finish('Queued generation cancelled.');
        else setLast({ visit, busy: true, text: 'Already running. This take cannot be stopped.' });
      } catch {
        if (watching()) setLast({ visit, busy: true, error: true,
          text: 'Cancellation unconfirmed. Generation may continue.' });
      }
    }

    setLast({ visit, busy: true, text: 'Submitting…' });
    try {
      const result = await startTake(project, author, kind, options, signal, job => {
        if (!watching() || stopping || (job.status !== 'queued' && job.status !== 'running')) return;
        setLast({ visit, busy: true, text: progressText(job, label), cancel: () => void cancel(job) });
      });
      if (signal.aborted) return;
      if (result.status === 'done') {
        // A late cancellation reply must not retire the draft read.
        completed = true;
        setLast({ visit, busy: true, text: 'Private take ready. Checking for newer drafts…' });
        onReady();
        const checked = await draft.checkAfterTake(signal);
        finish(checked ? 'Private take ready.'
          : `Private take ready. Could not check for newer text. Open ${label} and choose Refresh drafts.`);
      } else if (result.status === 'cancelled') finish('Queued generation cancelled.');
      // The job API admits only fixed, displayable error messages.
      else finish((result.error || 'Generation failed.') + ' Your draft is unchanged.', true);
    } catch (cause) {
      if (!signal.aborted && options.voiceId?.startsWith('clone:') && cause instanceof Error &&
          cause.message === 'Check your access to this project.') {
        approved.refresh();
        finish('Check your project and voice permissions. Your draft is unchanged.', true);
        return;
      }
      finish('Generation unconfirmed. Check the original project before starting another take.', true);
    }
  }

  const reason = typeof options === 'string' ? options : undefined;
  const warning = !!reason && !!native;
  return (
    <div className="private-generation">
      {dialogue && !['loading', 'load-error'].includes(draft.status) && <div className="row">
        <button type="button" onClick={approved.refresh} disabled={approved.loading}>
          {approved.wanted ? 'Refresh approved voices' : 'Load approved voices'}
        </button>
        {approved.voices && <select aria-label="Approved voice" value={selected}
          onChange={e => {
            const voice = e.currentTarget.value;
            if (voice && !approved.voices?.includes(voice)) return;
            draft.update({ text, settings: { ...settings, model: 'chatterbox', voice } });
          }}>
          <option value="">{selected ? 'Use Chatterbox default' : 'Choose an approved voice'}</option>
          {selected && !approved.voices.includes(selected) && <option disabled value={selected}>Unavailable voice</option>}
          {approved.voices.map(token => <option value={token} key={token}>Voice {token.slice(6)}</option>)}
        </select>}
        {approved.wanted && !selected && <span className="muted" role="status">
          {approved.loading ? 'Checking voice approval…' : !approved.voices ? 'Could not check approved voices.'
            : !approved.voices.length ? 'No voices approved for this story.' : ''}
        </span>}
      </div>}
      {native && <p className="muted">
        Apple Silicon · {provider ? native.name : 'Available model · ' + native.name} · {nativeHint(native)}
      </p>}
      {length && <p className={length.over ? 'error' : 'muted'}>{length.label}</p>}
      <div className="row">
        {!notice?.busy && <button type="button" disabled={!saved || !options || !!reason} onClick={submit}
          aria-describedby={details}>
          Generate private take
        </button>}
        {notice?.cancel && <button type="button" onClick={notice.cancel}>Cancel generation</button>}
        <span role="status" className={notice?.error ? 'error' : 'muted'}>
          {notice?.text ?? (error ? 'Model discovery failed.' : '')}
        </span>
        {error && !notice?.busy && <button type="button" onClick={refresh}>Retry models</button>}
      </div>
      {notice?.busy
        ? <p className="muted">You can leave. Accepted work continues privately in this project.</p>
        : <p id={details} className={warning ? 'error' : 'muted'} role={warning ? 'alert' : undefined}>
          {typeof options === 'string' ? options : options ? <>
            {!native && <>Local model · {options.provider}{options.voiceId && ' · ' + options.voiceId}. </>}
            Only you can access this take.
          </> : 'A local model is required to generate a take.'}
        </p>}
    </div>
  );
}
