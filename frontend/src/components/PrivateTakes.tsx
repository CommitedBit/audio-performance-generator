import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { onAccessPaused, pausePlayback } from '../api/accountScope';
import { listTakes, previewTake, TakeError, type TakePage } from '../api/privateTakes';
import { TakePreview } from '../engine/TakePreview';
import projects, { timelineLocked } from '../store/useProjectStore';
import { placeTake } from '../api/library';
import './PrivateTakes.css';

type Props = { project: string; author: string; visit: AbortSignal; completed: number };
type Page = { visit: AbortSignal; completed: number; cursors: string[] };
type Result = { page: Page; data?: TakePage; error?: string };
type Preview = { id: string; playing: boolean };
const names = { speech: 'Dialogue', music: 'Music', sfx: 'Sound effects' };
const access = 'Check your access to this project.';

function denied(error: unknown) {
  return error instanceof TakeError && error.reason === 'access';
}

export default function PrivateTakes({ project, author, visit, completed }: Props) {
  const [page, setPage] = useState<Page>({ visit, completed, cursors: [] });
  const [result, setResult] = useState<Result>();
  const [preview, setPreview] = useState<Preview>();
  const [problem, setProblem] = useState('');
  const [player] = useState(() => new TakePreview());
  const active = useRef<AbortController | null>(null);
  const current = result?.page === page ? result : undefined;
  const server = projects(s => s.server);
  const timeline = projects(s => s.project);
  const unsaved = projects(s => s.saving || !!s.saveError || s.project !== s.server?.clean);
  const placement = server?.placement;
  const phase = placement?.phase;
  const data = phase === 'denied' ? undefined : current?.data;
  // Keep a lost reply retryable even when the refreshed list already
  // excludes the recording. A newly placed clip hides its stale list row.
  const available = data?.takes.filter(item => !timeline.clips.some(c => c.audioId === item.audioId));

  // Never display a page from an earlier visit, even when a project is
  // reopened with the same ID. Finish listening before showing a new take.
  if (page.visit !== visit || (!preview && page.completed !== completed)) {
    setPage({ visit, completed, cursors: [] });
    setPreview(undefined);
    setProblem('');
  }

  const stop = useCallback(() => {
    active.current?.abort();
    active.current = null;
    setPreview(undefined);
  }, []);

  useLayoutEffect(() => {
    const view = new AbortController();
    const signal = AbortSignal.any([page.visit, view.signal]);
    void listTakes(project, author, signal, page.cursors.at(-1)).then(
      data => { if (!signal.aborted) setResult({ page, data }); },
      err => {
        if (!signal.aborted) setResult({ page, error: denied(err) ? access : 'Private takes unavailable. Refresh to retry.' });
      },
    );
    return () => {
      view.abort();
      active.current?.abort();
      active.current = null;
    };
  }, [project, author, page]);

  useLayoutEffect(() => {
    const off = onAccessPaused(stop);
    const unsubscribe = projects.subscribe((state, previous) => {
      if (state.playing && !previous.playing) stop();
    });
    const hide = () => { if (document.hidden) stop(); };
    document.addEventListener('visibilitychange', hide);
    return () => {
      off();
      unsubscribe();
      document.removeEventListener('visibilitychange', hide);
    };
  }, [stop]);

  function show(cursors: string[]) {
    stop();
    setProblem('');
    setPage({ visit, completed, cursors });
  }

  async function play(id: string) {
    if (visit.aborted) return;
    // Stop timeline playback before opening the private audio context.
    pausePlayback();
    const controller = active.current = new AbortController();
    const signal = AbortSignal.any([controller.signal, visit]);
    setProblem('');
    setPreview({ id, playing: false });
    try {
      await player.play(
        request => previewTake(project, author, id, request), signal,
        () => { if (!signal.aborted) setPreview({ id, playing: true }); },
      );
    } catch (error) {
      if (signal.aborted) return;
      if (denied(error)) setResult({ page, error: access });
      else setProblem(error instanceof TakeError && error.reason === 'damaged'
        ? 'Recording damaged. Check the original file.' : 'Preview unavailable. Try again.');
    } finally {
      // The prior download or decode can finish after a new preview starts.
      if (!signal.aborted) stop();
    }
  }

  return (
    <section className="private-takes" aria-label="Private takes">
      <div className="row">
        <h3 className="spacer">Private takes</h3>
        <button type="button" onClick={() => show([])}>Refresh takes</button>
      </div>
      <p className="muted">Only you can preview these recordings. Listening leaves the timeline unchanged.</p>
      {phase === 'done' && <p role="status">Added to timeline.</p>}
      {phase === 'pending' && <p role="status">Adding the recording to the shared timeline…</p>}
      {placement?.phase === 'retry' && <div role="alert">
        <p>Placement unconfirmed. Retry to check or finish adding this recording.</p>
        <button type="button" onClick={() => void placeTake(project, author, placement.take, visit, true)}>
          Retry placement
        </button>
      </div>}
      {phase === 'denied' && <p role="alert" className="error">{access} Reopen the story to continue.</p>}
      {phase === 'changed' && <p role="alert" className="error">The story changed. Reopen it to check the timeline.</p>}
      {phase === 'failed' && <p role="alert" className="error">Could not add this recording. Check the track and audio.</p>}
      {!current && <p role="status" className="muted">Loading takes…</p>}
      {current?.error && <p role="alert" className="error">{current.error}</p>}
      {problem && <p role="alert" className="error">{problem}</p>}
      {data && available && <>
        {!available.length && !phase &&
          <p role="status" className="muted">No private takes yet. Refresh after generation finishes.</p>}
        {available.length > 0 && <p className="muted">Adding a take shares the full recording and its original prompt with
          the Owner, Editors and Viewers.</p>}
        {unsaved && available.length > 0 && <p className="muted">Save timeline changes before adding a take.</p>}
        <ul>
          {available.map(item => {
            const date = new Date(item.finishedAt * 1000);
            const selected = preview?.id === item.audioId;
            const target = item.kind === 'speech' ? 'voice' : item.kind;
            const track = timeline.tracks.find(t => t.type === target);
            const adding = placement?.phase === 'pending' && placement.take.audioId === item.audioId;
            return (
              <li key={item.audioId}>
                <div className="take-description">
                  <strong>{names[item.kind]}</strong>
                  <span>{item.duration.toFixed(2)} s</span>
                  <time dateTime={date.toISOString()} className="muted">{date.toLocaleString()}</time>
                </div>
                {selected && <span role="status">{preview.playing ? 'Playing' : 'Loading…'}</span>}
                <button type="button" disabled={phase === 'pending'}
                  onClick={() => selected ? stop() : void play(item.audioId)}>
                  {selected ? 'Stop preview' : 'Preview'}
                </button>
                {track ? (
                  <button type="button" disabled={unsaved || timelineLocked(server)}
                    onClick={() => void placeTake(project, author, item, visit)}>
                    {adding ? 'Adding…' : 'Add to timeline'}
                  </button>
                ) : <span className="muted">No matching track</span>}
              </li>
            );
          })}
        </ul>
        {(page.cursors.length > 0 || data.next) && <div className="row">
          {page.cursors.length > 0 &&
            <button type="button" onClick={() => show(page.cursors.slice(0, -1))}>Newer takes</button>}
          {data.next &&
            <button type="button" onClick={() => show([...page.cursors, data.next!])}>Older takes</button>}
        </div>}
      </>}
    </section>
  );
}
