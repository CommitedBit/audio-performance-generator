import { useLayoutEffect, useRef, useState } from 'react';
import type { GenerateOptions, ModelsResponse } from '../api/client';
import { cancelTake, startTake, type ProjectJob } from '../api/projectJobs';
import { allFor, useModels } from '../hooks/useModels';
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

function choice(models: ModelsResponse, kind: DraftKind, value: DraftValue): GenerateOptions | string {
  const { model, voice, seconds } = value.settings;
  const local = allFor(models, kind).filter(p => p.available && p.remote === false);
  const wanted = model.trim();
  const provider = wanted
    ? local.find(p => p.id === wanted) ?? local.find(p => p.name === wanted)
    : local.find(p => p.id === models.defaults[kind]) ?? local[0];
  if (!provider) return wanted ? 'Choose an available local model or clear Model preference.'
    : 'No local model is available for this draft.';
  const options: GenerateOptions = { prompt: value.text, provider: provider.id };
  if (kind === 'voice') {
    const voices = provider.voices.filter(v => !v.cloned);
    const name = voice.trim();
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
  const options = models && choice(models, kind, draft.value);
  const saved = draft.status === 'saved' && !!draft.value.text.trim();

  async function submit() {
    if (!saved || active.current || visit.aborted || account.aborted || !options || typeof options === 'string') return;
    const view = active.current = new AbortController();
    const signal = AbortSignal.any([view.signal, visit, account]);
    let stopping = false;

    function finish(text: string, error = false) {
      if (signal.aborted) return;
      active.current = null;
      view.abort();
      setLast({ visit, text, error });
    }

    async function cancel(job: ProjectJob) {
      // A delayed poll can show the same job again while DELETE is in flight.
      if (stopping || signal.aborted) return;
      stopping = true;
      setLast({ visit, busy: true, text: 'Checking cancellation…' });
      try {
        const result = await cancelTake(project, author, job, signal);
        if (signal.aborted) return;
        if (result === 'cancelled') finish('Queued generation cancelled.');
        else setLast({ visit, busy: true, text: 'Already running. This take cannot be stopped.' });
      } catch {
        if (!signal.aborted) setLast({ visit, busy: true, error: true,
          text: 'Cancellation unconfirmed. Generation may continue.' });
      }
    }

    setLast({ visit, busy: true, text: 'Submitting…' });
    try {
      const result = await startTake(project, author, kind, options, signal, job => {
        if (signal.aborted || stopping || (job.status !== 'queued' && job.status !== 'running')) return;
        const phase = job.status === 'queued' ? 'Queued' : 'Generating';
        setLast({ visit, busy: true, text: phase + ' · ' + label, cancel: () => void cancel(job) });
      });
      if (signal.aborted) return;
      if (result.status === 'done') {
        finish('Private take ready.');
        onReady();
      } else if (result.status === 'cancelled') finish('Queued generation cancelled.');
      else finish('Generation failed. Your draft is unchanged.', true);
    } catch {
      finish('Generation unconfirmed. Check the original project before starting another take.', true);
    }
  }

  const reason = typeof options === 'string' ? options : undefined;
  return (
    <div className="private-generation">
      <div className="row">
        {!notice?.busy && <button type="button" disabled={!saved || !options || !!reason} onClick={submit}>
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
        : <p className="muted">{typeof options === 'string' ? options : options
          ? <>Local model · {options.provider}{options.voiceId && ' · ' + options.voiceId}. Only you can access this take.</>
          : 'A local model is required to generate a take.'}</p>}
    </div>
  );
}
