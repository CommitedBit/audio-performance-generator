import { useState } from 'react';
import useDrafts, { type DraftKind } from '../store/useDrafts';
import projects from '../store/useProjectStore';
import PrivateGeneration from './PrivateGeneration';
import PrivateTakes from './PrivateTakes';
import './PrivateDrafts.css';

const kinds = [
  ['voice', 'Dialogue'],
  ['music', 'Music'],
  ['sfx', 'Sound effects'],
] as const;

const messages = {
  loading: 'Loading private draft…',
  'load-error': 'Could not load private draft.',
  empty: 'No private draft yet',
  saved: 'Private draft saved',
  saving: 'Saving private draft…',
  'save-error': 'Private draft not saved. Keep this page open.',
  denied: 'Check your access to this project.',
};

export default function PrivateDrafts() {
  const [kind, setKind] = useState<DraftKind>('voice');
  const [completed, setCompleted] = useState(0);
  const draft = useDrafts(kind);
  const server = projects(s => s.server);
  const editable = ['empty', 'saved', 'saving', 'save-error'].includes(draft.status);
  const others = draft.pendingKinds.filter(item => item.kind !== kind);
  const failed = others.some(item => item.failed);

  return (
    <section className="panel private-drafts" aria-label="Private drafts">
      <h2>Private drafts</h2>
      <p className="muted">Only you can resume these drafts. Adding a clip to the timeline shares
        the full prompt with the Owner, Editors and Viewers.</p>
      <div className="row" role="group" aria-label="Draft type">
        {kinds.map(([id, title]) => (
          <button key={id} type="button" aria-pressed={kind === id}
            className={kind === id ? 'tab tab-active' : 'tab'} onClick={() => setKind(id)}>
            {title}
          </button>
        ))}
      </div>
      {others.length > 0 && (
        <p role={failed ? 'alert' : undefined} aria-live={failed ? 'assertive' : 'polite'}
          className={failed ? 'error' : 'muted'}>
          {others.map(item => {
            const title = kinds.find(([id]) => id === item.kind)![1];
            return item.failed ? `${title} draft not saved. Open ${title} to retry.` : `${title} draft is saving.`;
          }).join(' ')}
        </p>
      )}
      {/* Even reopening the same story must drop a half-typed duration. */}
      <DraftEditor key={editable ? kind : 'unavailable'} kind={kind} draft={draft} editable={editable} />
      {server && server.role !== 'viewer' && draft.status !== 'denied' && <>
        <PrivateGeneration project={server.id} author={server.accountId}
          draft={draft} kind={kind} label={kinds.find(([id]) => id === kind)![1]}
          onReady={() => setCompleted(value => value + 1)} />
        <PrivateTakes project={server.id} author={server.accountId} visit={draft.signal} completed={completed} />
      </>}
    </section>
  );
}

function DraftEditor({ kind, draft, editable }: {
  kind: DraftKind;
  draft: ReturnType<typeof useDrafts>;
  editable: boolean;
}) {
  const { value, status, variants, selectedId, update, select, retry, refresh } = draft;
  const { text, settings } = value;
  const clean = status === 'empty' || status === 'saved';
  const failed = status === 'save-error' || status === 'load-error';
  const [error, setError] = useState('');
  const [duration, setDuration] = useState<string>();
  const pending = duration !== undefined;

  function edit(field: 'text' | 'model' | 'voice', next: string) {
    const label = { text: 'Draft text', model: 'Model preference', voice: 'Voice preference' }[field];
    const limit = field === 'text' ? 10000 : 128;
    // Native maxlength counts UTF-16 units and can silently cut a pasted draft.
    if (next.includes('\0') || [...next].length > limit) {
      setError(`${label} unchanged. Use up to ${limit} characters without null characters.`);
      return;
    }
    setError('');
    update(field === 'text' ? { text: next, settings } : { text, settings: { ...settings, [field]: next } });
  }

  function commitDuration(raw: string) {
    draft.editingDuration(false);
    setDuration(undefined);
    const seconds = raw === '' ? null : Number(raw);
    if (seconds !== null && (!/^\d+$/.test(raw) || seconds < 1 || seconds > 600)) {
      setError('Duration unchanged. Enter a whole number from 1 to 600 or leave it blank.');
      return;
    }
    setError('');
    if (seconds !== settings.seconds) update({ text, settings: { ...settings, seconds } });
  }

  return (
    <>
      <div className="row">
        <span role="status" className={failed || status === 'denied' ? 'error' : 'muted'}>
          {pending && clean ? 'Press Enter or leave Duration to save it.' : messages[status]}
        </span>
        {failed && <button type="button" onClick={retry}>Retry draft</button>}
        <button type="button" onClick={refresh} disabled={pending || (!clean && status !== 'denied')}>Refresh drafts</button>
      </div>
      {editable && <>
        <div className="draft-fields">
          <label>Draft text
            <textarea rows={5} autoComplete="off" spellCheck={false} value={text}
              onChange={e => edit('text', e.currentTarget.value)} />
          </label>
          <label>Model preference
            <input autoComplete="off" spellCheck={false} placeholder="Optional" value={settings.model}
              onChange={e => edit('model', e.currentTarget.value)} />
          </label>
          {kind === 'voice' ? (
            <label>Voice preference
              <input autoComplete="off" spellCheck={false} placeholder="Optional" value={settings.voice}
                onChange={e => edit('voice', e.currentTarget.value)} />
            </label>
          ) : (
            <label>Duration (seconds)
              {/* Save the whole number on blur. Saving each digit could turn an invalid 650 into 65. */}
              <input autoComplete="off" inputMode="numeric" placeholder="1–600, optional"
                value={duration ?? settings.seconds ?? ''} onChange={e => {
                  draft.editingDuration(true);
                  setDuration(e.currentTarget.value);
                }}
                onBlur={e => commitDuration(e.currentTarget.value)} onKeyDown={e => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.currentTarget.blur();
                }} />
            </label>
          )}
          {error && <span className="error" role="alert">{error}</span>}
        </div>
        {variants.length > 1 && <>
          <h3>Compare drafts</h3>
          <p className="muted">Choose a version to keep writing. Switching keeps the other versions.</p>
          <div className="draft-versions">
            {variants.map(({ id, revision, text, settings }, index) => (
              <article key={id} aria-label={`Draft ${index + 1}`}>
                <div className="row">
                  <button type="button" aria-pressed={id === selectedId} disabled={pending || !clean || id === selectedId}
                    onClick={() => { setError(''); select(id); }}>Use draft {index + 1}</button>
                  <span className="muted">{id === selectedId && 'Current · '}Revision {revision}</span>
                </div>
                <p className="draft-preview" tabIndex={0}>{text || 'Empty draft'}</p>
                <div>Model · {settings.model || 'No preference'}</div>
                <div>{kind === 'voice' ? `Voice · ${settings.voice || 'No preference'}`
                  : `Duration · ${settings.seconds === null ? 'No preference' : settings.seconds + 's'}`}</div>
              </article>
            ))}
          </div>
        </>}
      </>}
    </>
  );
}
