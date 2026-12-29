import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { currentSession } from '../api/accounts';
import {
  type CapabilityStatus,
  type HealthInfo,
  type VoiceReference,
  deleteVoiceReference,
  fetchHealth,
  getApiKey,
  listVoiceReferences,
  setApiKey,
  uploadVoiceReference,
} from '../api/client';
import { useModels } from '../hooks/useModels';

const CAPABILITY_LABEL: Record<CapabilityStatus, string> = {
  ok: 'local model ready',
  cloud: 'cloud only',
  stub: 'placeholder only',
  down: 'unavailable',
};

/**
 * Server access, status, and voice-clone reference management.
 *
 * Model-provider credentials (ElevenLabs, HuggingFace) live in the server's
 * environment and never reach the browser.
 */
export default function SettingsPage() {
  const { models, loading, error, refresh, account, expired } = useModels();
  const [health, setHealth] = useState<HealthInfo | null>(null);
  const [voices, setVoices] = useState<VoiceReference[]>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const legacy = currentSession === 'disabled';
  // Discover capabilities before requesting any private reference names.
  // The native launcher can also run with just music or sound effects.
  const native = models && (models.device === 'apple-silicon' ||
    (models.providers.length > 0 && models.providers.every(p => p.native_apple)));
  // Other deployments keep personal references even when all workers are down.
  const references = !!models && !native && (models.providers.length === 0 ||
    models.providers.some(p => !p.native_apple && p.supports_voice_cloning !== false));
  const canUpload = references && (legacy || (typeof currentSession === 'object' && currentSession.kind === 'full'));
  const [keyInput, setKeyInput] = useState(() => legacy ? getApiKey() : '');
  const [keySaved, setKeySaved] = useState(keyInput !== '');

  useEffect(() => {
    const ac = new AbortController();
    const signal = AbortSignal.any([ac.signal, account]);
    if (signal.aborted) return;
    fetchHealth(signal)
      .then(result => { if (!signal.aborted) setHealth(result); })
      .catch(() => { if (!signal.aborted) setHealth(null); });
    return () => ac.abort();
  }, [models, account]);

  const reloadVoices = useCallback(() => {
    if (account.aborted || !references) return;
    return listVoiceReferences()
      .then(result => { if (!account.aborted) setVoices(result.voices); })
      .catch(() => { if (!account.aborted) setVoices([]); });
  }, [account, references]);

  useEffect(() => {
    void reloadVoices();
  }, [reloadVoices]);

  const onUpload = async () => {
    const file = fileRef.current?.files?.[0];
    if (account.aborted || !canUpload || !file) return;
    setBusy(true);
    setNotice(null);
    try {
      const rec = await uploadVoiceReference(file, file.name.replace(/\.[^.]+$/, ''));
      if (account.aborted) return;
      setNotice(`Added reference "${rec.name}"`);
      if (fileRef.current) fileRef.current.value = '';
      await reloadVoices();
      refresh();
    } catch (err: unknown) {
      if (!account.aborted) setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      if (!account.aborted) setBusy(false);
    }
  };

  const saveKey = (value: string) => {
    if (account.aborted) return;
    setApiKey(value);
    setKeyInput(value.trim());
    setKeySaved(value.trim() !== '');
    setNotice(value.trim() ? 'API key saved in this browser' : 'API key cleared');
    // Everything on this page may have failed with 401 before the key existed.
    refresh();
    void reloadVoices();
  };

  const onDelete = async (id: string) => {
    if (account.aborted) return;
    setBusy(true);
    try {
      await deleteVoiceReference(id);
      await reloadVoices();
      refresh();
    } finally {
      if (!account.aborted) setBusy(false);
    }
  };

  if (expired) return null;
  return (
    <div className="panel">
      {legacy ? (
        <>
          <Link to="/account">Account</Link>
          <h2>Access key</h2>
          <p className="muted small">
            Only needed when the server sets <code>API_KEY</code>. Stored in this browser for
            editor and server requests.
          </p>
          <div className="row">
            <input
              type="password"
              value={keyInput}
              onChange={e => setKeyInput(e.target.value)}
              placeholder={keySaved ? '' : 'not set'}
              autoComplete="off"
              aria-label="API key"
            />
            <button onClick={() => saveKey(keyInput)}>Save</button>
            {keySaved && <button onClick={() => saveKey('')}>Clear</button>}
          </div>
        </>
      ) : (
        <p>{currentSession === 'signed out' ? <Link to="/account">Sign in</Link> : 'Server access uses your account.'}</p>
      )}

      <h2>Model server</h2>

      {loading && <p className="muted">Contacting server…</p>}
      {error && (
        <p className="error">
          {error} <button onClick={refresh}>Retry</button>
        </p>
      )}

      <p className="muted small">
        UI v{__APP_VERSION__}
        {health?.version && <> · server v{health.version}</>}
        {health?.version && health.version !== __APP_VERSION__ && (
          <span className="warn"> · versions differ: rebuild or redeploy so they match</span>
        )}
      </p>

      {health && (
        <p className="muted">
          status <strong>{health.status}</strong> · device <strong>{native ? 'Apple Silicon' : health.device}</strong> ·{' '}
          {health.providers_available}/{health.providers_total} providers available
          {health.gpu && (
            <>
              {' '}
              · {health.gpu.name} ({health.gpu.vram_free_gb}/{health.gpu.vram_total_gb} GB free)
            </>
          )}
        </p>
      )}

      {health && (
        <ul className="health small">
          {Object.entries(health.capabilities ?? {}).map(([cap, s]) => (
            <li key={cap} className={s.status === 'ok' ? '' : 'warn'}>
              {cap}: {CAPABILITY_LABEL[s.status]}
            </li>
          ))}
          {Object.entries(health.required ?? {})
            .filter(([, r]) => r.status !== 'ok')
            .map(([id, r]) => (
              <li key={id} className="warn">
                required model {id} is {r.status}: {r.reason}
              </li>
            ))}
          {Object.entries(health.upstreams ?? {})
            .filter(([, state]) => state === 'down')
            .map(([name]) => (
              <li key={name} className="warn">
                service {name} is unreachable
              </li>
            ))}
        </ul>
      )}

      {models && (
        <table className="providers">
          <thead>
            <tr>
              <th>Provider</th>
              <th>Type</th>
              <th>Licence</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {models.providers.map(p => (
              <tr key={p.id} className={p.available ? '' : 'dim'}>
                <td>
                  {p.name}
                  {p.loaded && <span className="badge">loaded</span>}
                </td>
                <td>{p.capability}</td>
                <td className="small">{p.license}</td>
                <td>{p.available ? 'ready' : p.unavailable_reason}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {native && <p className="muted">
        {models.providers.some(p => p.capability === 'voice') && 'Built-in English voice only. '}
        Voice cloning and sample uploads are unavailable on this Mac.
      </p>}
      {references && <h2>Voice references</h2>}
      {references && !legacy && <p className="muted">Full accounts can upload personal voice samples. Deletion is unavailable.</p>}
      {canUpload && (
        <>
          <p className="muted small">
            Uploaded samples are used for zero-shot voice cloning. Only clone a voice you have
            permission to use.
          </p>
          <div className="row">
            <input ref={fileRef} type="file" accept="audio/*" disabled={busy} />
            <button onClick={onUpload} disabled={busy}>Upload reference</button>
          </div>
        </>
      )}
      {notice && <p className="muted">{notice}</p>}

      {references && <ul className="voices">
        {voices.map(v => (
          <li key={v.id}>
            {v.name} <span className="muted small">({Math.round(v.bytes / 1024)} KB)</span>
            {legacy && <button onClick={() => onDelete(v.id)} disabled={busy}>remove</button>}
          </li>
        ))}
        {voices.length === 0 && <li className="muted">none yet</li>}
      </ul>}
    </div>
  );
}
