import { useCallback, useEffect, useRef, useState } from 'react';
import { accountRequest } from '../api/accounts';

const permissions = [
  ['approveMix', 'mix approval'],
  ['offline', 'offline access'],
  ['copy', 'independent copy'],
] as const;
type Flags = Record<typeof permissions[number][0], boolean>;
type Editor = Flags & { id: string; login: string; full: boolean };
type Target = { projectId: string; accountId: string };
type Voice = { id: string; label: string; grants: Target[] };
type Grants = { effective: Flags & { voices: string[] }; editors?: Editor[] } | { voices: Voice[] };
type Change = Record<string, string>;

const validId = (id: string) => typeof id === 'string' && /^[a-f0-9]{32}$/.test(id);
// Saved stories can retain a hyphenated project ID. Accounts and voices
// still use the catalog's fixed-length IDs.
const projectIdPattern = '(?:[A-Za-z0-9_]|-){1,64}';
const projectId = new RegExp('^' + projectIdPattern + '$');
const validFlags = (flags: Flags) => permissions.every(([key]) => typeof flags?.[key] === 'boolean');
const validEditor = (e: Editor) => validId(e.id) && typeof e.login === 'string' &&
  typeof e.full === 'boolean' && validFlags(e);
const validVoice = (v: Voice) => validId(v.id) && typeof v.label === 'string' &&
  Array.isArray(v.grants) && v.grants.every(g => typeof g.projectId === 'string' && projectId.test(g.projectId) && validId(g.accountId));

type Props = {
  accountId: string;
  project?: { id: string; role: 'owner' | 'editor' };
  onDenied: (message: string) => void;
};

/** Voice owners can manage samples without being members of any project. */
export default function Permissions({ accountId, project, onDenied }: Props) {
  const [grants, setGrants] = useState<Grants>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const controller = useRef<AbortController | null>(null);
  const id = project?.id;
  const role = project?.role;

  const request = useCallback((signal: AbortSignal, change?: Change) => {
    const path = id ? `projects/${encodeURIComponent(id)}/permissions` as const : 'voice-permissions';
    accountRequest(path, change ? 'POST' : 'GET', JSON.stringify(change), signal, accountId)
      .then(async response => {
        if (signal.aborted) return;
        if (response.status === 401 || response.status === 403) {
          onDenied('Access denied. Check your account, project and Editor.');
          return;
        }
        if (response.status !== 200) throw new Error('Permissions unavailable');
        const next = await response.json();
        if (signal.aborted) return;
        if (id) {
          if (next.id !== id || next.role !== role) {
            onDenied('Project access changed. Check the current project list.');
            return;
          }
          // A missing boolean must not turn into a button that grants access.
          if (!validFlags(next.effective) || !Array.isArray(next.effective.voices) ||
              !next.effective.voices.every(validId) ||
              (role === 'owner' && (!Array.isArray(next.editors) || !next.editors.every(validEditor)))) {
            throw new Error('Incomplete project permissions');
          }
          setGrants({ effective: next.effective, editors: next.editors });
        } else {
          if (!Array.isArray(next.voices) || !next.voices.every(validVoice)) throw new Error('Invalid samples');
          setGrants({ voices: next.voices });
        }
        if (change) setNotice('Permission updated.');
      })
      .catch(() => {
        if (!signal.aborted) setError('Could not confirm permissions. Refresh before trying again.');
      })
      .finally(() => { if (!signal.aborted) setBusy(false); });
  }, [accountId, id, role, onDenied]);

  useEffect(() => {
    const ac = new AbortController();
    controller.current = ac;
    request(ac.signal);
    return () => ac.abort();
  }, [request]);

  function update(change?: Change) {
    if (busy || document.hidden || !controller.current) return;
    // A recheck can remove any grant. Never leave the old list actionable.
    setGrants(undefined);
    setBusy(true);
    setError('');
    setNotice('');
    request(controller.current.signal, change);
  }

  return (
    <div className="permissions">
      <p className="muted">These settings record permissions only. They do not generate audio, approve a mix, download a project or make a copy.</p>
      <button type="button" disabled={busy} onClick={() => update()}>
        {project ? 'Refresh project permissions' : 'Refresh voice permissions'}
      </button>
      <p role="status">{busy ? 'Checking permissions…' : notice}</p>
      {error && <p role="alert" className="error">{error}</p>}
      {grants && 'effective' in grants && (
        <>
          <h3>Your permissions</h3>
          {permissions.map(([key, label]) => (
            <div key={key}>{label[0].toUpperCase() + label.slice(1)} {grants.effective[key] ? 'granted' : 'not granted'}</div>
          ))}
          <div>Voice grants {grants.effective.voices.length}</div>
          {grants.effective.voices.map(voiceId => <div className="small" key={voiceId}>{voiceId}</div>)}
          {role === 'editor' && (
            <>
              <p>Share this reference privately with the sample owner to request voice access.</p>
              <label>Editor reference
                <input readOnly aria-label="Editor reference" value={id + '.' + accountId} onFocus={e => e.currentTarget.select()} />
              </label>
            </>
          )}
          {role === 'owner' && (
            <>
              <h3>Editor permissions</h3>
              {!grants.editors?.length && <p>No Editors yet.</p>}
              {grants.editors?.map(editor => (
                <div key={editor.id}>
                  <strong>{editor.login}</strong> · {editor.full ? 'Full account' : 'Guest'}
                  <div className="row">
                    {permissions.map(([key, label]) => {
                      if (key === 'copy' && !editor.full) return null;
                      const granted = editor[key];
                      return (
                        <button key={key} type="button" onClick={() => update({
                          accountId: editor.id, permission: key, enabled: String(!granted),
                        })}>
                          {granted ? 'Revoke ' + label + ' from ' : 'Grant ' + label + ' to '}{editor.login}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </>
          )}
        </>
      )}
      {grants && 'voices' in grants && (
        <>
          <h3>Your voice samples</h3>
          {!grants.voices.length && <p>No samples registered to this account.</p>}
          {grants.voices.map(voice => <VoiceControls key={voice.id} voice={voice} update={update} />)}
        </>
      )}
    </div>
  );
}

function VoiceControls({ voice, update }: { voice: Voice; update: (body: Change) => void }) {
  const label = 'Editor reference for ' + voice.label;
  return (
    <>
      <form method="post" autoComplete="off" onSubmit={event => {
        event.preventDefault();
        const reference = String(new FormData(event.currentTarget).get('reference')).trim();
        const [projectId, accountId] = reference.split('.');
        update({ voiceId: voice.id, projectId, accountId, enabled: 'true' });
      }}>
        <label>{label}
          <input name="reference" aria-label={label} required pattern={projectIdPattern + '[.][0-9a-f]{32}'}
            autoCapitalize="none" spellCheck={false} title="Paste the private reference from the Editor's project permissions." />
        </label>
        <button type="submit">Grant voice {voice.label}</button>
      </form>
      {voice.grants.map(({ projectId, accountId }) => (
        <button key={projectId + accountId} type="button" onClick={() => update({
          voiceId: voice.id, projectId, accountId, enabled: 'false',
        })}>Revoke voice {voice.label} for {projectId}.{accountId}</button>
      ))}
    </>
  );
}
