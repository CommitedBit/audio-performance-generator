import { useEffect, useMemo, useState } from 'react';
import { accountRequest, currentSession } from '../api/accounts';

type Approval = { request: object; voices?: string[] };

export default function useApprovedVoices(
  project: string, author: string, visit: AbortSignal, account: AbortSignal,
  dialogue: boolean, selected: boolean,
) {
  const [manual, setManual] = useState<{ visit: AbortSignal }>();
  const [reply, setReply] = useState<Approval>();
  const refresh = () => setManual({ visit });
  const wanted = dialogue && (selected || manual?.visit === visit);
  // Refresh immediately hides previous choices. Even an identical project
  // ID on a later visit must not inherit a list of private voice references.
  const request = useMemo(() => wanted ? { project, author, visit, manual } : null,
    [wanted, project, author, visit, manual]);

  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, account, request.visit]);
    const { author, project } = request;

    const check = async () => {
      try {
        if (typeof currentSession !== 'object' || currentSession.id !== author) throw new Error();
        const response = await accountRequest(`projects/${encodeURIComponent(project)}/permissions`,
          'GET', undefined, signal, author, { projectId: project });
        if (response.status !== 200) throw new Error();
        const data = await response.json();
        const ids: unknown = data?.effective?.voices;
        if (data?.id !== project || !['owner', 'editor'].includes(data.role) ||
            !Array.isArray(ids) || !ids.every(id => typeof id === 'string' && /^[a-f0-9]{32}$/.test(id)) ||
            new Set(ids).size !== ids.length) throw new Error();
        if (!signal.aborted) setReply({ request, voices: ids.map(id => 'clone:' + id) });
      } catch {
        if (!signal.aborted) setReply({ request });
      }
    };
    if (!signal.aborted) void check();
    return () => controller.abort();
  }, [request, account]);

  const current = reply?.request === request ? reply : undefined;
  return { refresh, wanted, voices: current?.voices, loading: wanted && !current };
}
