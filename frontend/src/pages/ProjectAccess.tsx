import { useCallback, useEffect, useRef, useState } from 'react';
import { accountRequest, type Project } from '../api/accounts';
import { isPublishedMix } from '../api/mixes';
import ApprovedMix from '../components/ApprovedMix';
import Permissions from './Permissions';

const trackLabels = { voice: 'Voice', sfx: 'SFX', music: 'Music' };
type Track = { id: string; type: keyof typeof trackLabels; name: string };
type Member = { id: string; login: string; role: Exclude<Project['role'], 'owner'> };
type Details = Project & { actions: string[]; mix: unknown; timelineUnavailable?: boolean; tracks?: Track[]; members?: Member[] };
type Change = { path: 'tracks' | 'members'; body: Record<string, string> };

type Props = {
  id: string;
  label: string;
  accountId: string;
  onUpdate: (project: Project) => void;
  onDenied: (reason: string) => void;
};

export default function ProjectAccess({ id, label, accountId, onUpdate, onDenied }: Props) {
  const [permissionsOpen, setPermissionsOpen] = useState(false);
  const [details, setDetails] = useState<Details>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const controller = useRef<AbortController | null>(null);

  const request = useCallback((signal: AbortSignal, change?: Change) => {
    const project = encodeURIComponent(id);
    const read = () => accountRequest(`projects/${project}/access`, 'GET', undefined, signal, accountId);
    const pending = change
      ? accountRequest(`projects/${project}/${change.path}`, 'POST', JSON.stringify(change.body), signal, accountId)
      : read();
    pending.then(async response => {
      if (signal.aborted) return;
      const conflict = change && response.status === 409;
      if (conflict) {
        // Load the winning change. Retrying this write would overwrite it.
        response = await read();
        if (signal.aborted) return;
      }
      if (response.status === 401 || response.status === 403) {
        onDenied('Your access changed. Check the current account and project list.');
        return;
      }
      if (response.status !== 200) throw new Error('Access unavailable');
      const next: Details = await response.json();
      if (signal.aborted) return;
      if (next.id !== id || !Array.isArray(next.actions)) throw new Error('Unexpected project');
      onUpdate({ id, role: next.role, title: next.title });
      setDetails(next);
      if (conflict) setError('The project changed. Review the latest details before trying again.');
      else if (change) setNotice('Changes saved.');
    }).catch(() => {
      if (!signal.aborted) setError('Could not confirm project details. Refresh access before trying again.');
    }).finally(() => {
      if (!signal.aborted) setBusy(false);
    });
  }, [accountId, id, onDenied, onUpdate]);

  useEffect(() => {
    const ac = new AbortController();
    controller.current = ac;
    request(ac.signal);
    return () => ac.abort();
  }, [request]);

  function update(change?: Change) {
    if (busy || !controller.current || document.hidden) return;
    // Discard old fields before reading a potentially less privileged view.
    setPermissionsOpen(false);
    setDetails(undefined);
    setNotice('');
    setError('');
    setBusy(true);
    request(controller.current.signal, change);
  }

  const canRead = details?.role !== 'listener' && details?.actions.includes('readTimeline');
  const canEdit = (details?.role === 'owner' || details?.role === 'editor') && details.actions.includes('editTimeline');
  const canManage = details?.role === 'owner' && details.actions.includes('manageMembers');

  return (
    <div role="region" className="project-access" aria-label={'Project details for ' + label} aria-busy={busy}>
      <button type="button" disabled={busy} onClick={() => update()}>Refresh access</button>
      {error && <p role="alert" className="error">{error}</p>}
      <p role="status">{busy ? 'Checking access…' : notice}</p>
      {details?.actions.includes('listen') && (details.mix === null ? <p>No approved mix yet.</p>
        : isPublishedMix(details.mix) ? <ApprovedMix key={id} id={id} label={label} accountId={accountId} />
        : <p role="alert">Approved mix unavailable. Refresh access.</p>)}
      {(details?.role === 'owner' || details?.role === 'editor') && (
        <>
          <button type="button" aria-expanded={permissionsOpen} onClick={() => setPermissionsOpen(!permissionsOpen)}>
            Project permissions
          </button>
          {permissionsOpen && (
            <Permissions accountId={accountId} project={{ id, role: details.role }} onDenied={onDenied} />
          )}
        </>
      )}
      {details?.timelineUnavailable && (
        <p role="alert" className="error">Timeline unavailable. You can still manage access.</p>
      )}
      {canRead && !details?.timelineUnavailable && (
        <>
          <h3>Track names</h3>
          {details?.tracks?.map(track => {
            const type = trackLabels[track.type];
            return canEdit ? (
              <form key={track.id} method="post" onSubmit={event => {
                event.preventDefault();
                const name = String(new FormData(event.currentTarget).get('name')).trim();
                if (!name || name.length > 80 || name.includes('\0')) {
                  setError('Enter a track name of 1–80 characters.');
                  return;
                }
                update({ path: 'tracks', body: { trackId: track.id, previousName: track.name, name } });
              }}>
                <label>{type} track name<input name="name" defaultValue={track.name} required maxLength={80} /></label>
                <button type="submit">Rename {type} track</button>
              </form>
            ) : (
              <dl key={track.id}><dt>{type}</dt><dd>{track.name}</dd></dl>
            );
          })}
        </>
      )}
      {canManage && (
        <>
          <h3>Members</h3>
          {!details.members?.length && <p>No other members.</p>}
          {details.members?.map(member => {
            const change = (role: string) => update({
              path: 'members', body: { accountId: member.id, previousRole: member.role, role },
            });
            return (
              <form key={member.id} method="post" onSubmit={event => {
                event.preventDefault();
                change(String(new FormData(event.currentTarget).get('role')));
              }}>
                <label>Role for {member.login}
                  <select name="role" aria-label={'Role for ' + member.login} defaultValue={member.role}>
                    <option value="editor">Editor</option>
                    <option value="viewer">Viewer</option>
                    <option value="listener">Listener</option>
                  </select>
                </label>
                <button type="submit">Change role for {member.login}</button>
                <button type="button" onClick={() => {
                  if (window.confirm('Remove ' + member.login + ' from ' + label + '?')) change('remove');
                }}>Remove {member.login}</button>
              </form>
            );
          })}
        </>
      )}
    </div>
  );
}
