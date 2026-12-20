import { useState } from 'react';
import { submission, type DraftKind, type Submission } from '../api/drafts';
import type { WorkBase } from '../api/offlineWork';
import type { LocalSave } from '../store/offlineSession';
import './PrivateDrafts.css';

const kinds = [['voice', 'Dialogue'], ['music', 'Music'], ['sfx', 'Sound effects']] as const;

type Props = {
  originals: WorkBase['drafts'];
  progress: LocalSave;
  edit: (kind: DraftKind, next: Submission) => void;
};

export default function OfflineDrafts({ originals, progress, edit }: Props) {
  const [kind, setKind] = useState<DraftKind>('voice');
  const [versions, setVersions] = useState<Partial<Record<DraftKind, number>>>({});
  const [error, setError] = useState('');
  const variants = originals[kind];
  const index = versions[kind] ?? 0;
  const original = variants[index];
  const target = original ?? { id: null, revision: 0 };
  const pending = progress.work.drafts[kind]?.find(d => d.id === target.id);
  const value = pending?.value ?? original ?? { text: '', settings: { model: '', voice: '', seconds: null } };
  const saved = pending && progress.saved.drafts[kind]?.includes(pending);

  return (
    <section className="panel private-drafts" aria-label="Private drafts">
      <h2>Private drafts</h2>
      <p className="muted">These drafts stay in this browser profile. Reconnect to generate audio.</p>
      <div className="row" role="group" aria-label="Draft type">
        {kinds.map(([id, title]) => (
          <button key={id} aria-pressed={kind === id} className={kind === id ? 'tab tab-active' : 'tab'}
            onClick={() => { setError(''); setKind(id); }}>{title}</button>
        ))}
      </div>
      {variants.length > 1 && <div className="row" role="group" aria-label="Draft version">
        {variants.map((v, i) => <button key={v.id} aria-pressed={i === index}
          className={i === index ? 'tab tab-active' : 'tab'}
          onClick={() => { setError(''); setVersions({ ...versions, [kind]: i }); }}>Version {i + 1}</button>)}
      </div>}
      <label className="offline-draft">Draft text
        <textarea key={kind + index} autoComplete="off" spellCheck={false} rows={5} value={value.text} onChange={event => {
          const text = event.currentTarget.value;
          if (text.includes('\0') || [...text].length > 10000) {
            setError('Draft unchanged. Use up to 10000 characters without null characters.');
            return;
          }
          setError('');
          edit(kind, submission({ text, settings: value.settings }, target));
        }} />
      </label>
      {error && <p role="alert" className="error">{error}</p>}
      <p className="small muted" role="status">{pending
        ? saved ? 'Private draft saved locally' : progress.error ? 'Private draft save failed' : 'Saving private draft…'
        : original ? 'Downloaded private draft' : 'No private draft yet'}</p>
    </section>
  );
}
