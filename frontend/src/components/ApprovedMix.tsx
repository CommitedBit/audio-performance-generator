import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { accountSignal, onAccessPaused, pausePlayback } from '../api/accountScope';
import { listenToMix, MixError, publishedMix } from '../api/mixes';
import './ApprovedMix.css';

type Props = { id: string; accountId: string; label: string };

function problem(error: unknown) {
  if (error instanceof MixError) {
    if (error.message === 'access') return 'Listening access ended. Refresh Projects.';
    if (error.message === 'missing') return 'No approved mix yet.';
    if (error.message === 'changed') return 'The approved mix changed. Choose Listen again.';
  }
  return 'Approved mix unavailable. Check your connection and try again.';
}

function Player({ id, accountId, label, close }: Props & { close: (message?: string) => void }) {
  const element = useRef<HTMLAudioElement>(null);
  const [ready, setReady] = useState(false);

  useLayoutEffect(() => {
    const player = element.current!;
    const view = new AbortController();
    const session = accountSignal();
    const signal = AbortSignal.any([view.signal, session]);
    const scope = { id, accountId, signal };
    let url: string | undefined;
    let timer: number | undefined;
    let checking = false;

    function stop() { close(); }
    const off = onAccessPaused(stop);
    session.addEventListener('abort', stop);
    window.addEventListener('pagehide', stop);
    window.addEventListener('offline', stop);

    async function load() {
      const expected = await publishedMix(scope);
      const blob = await listenToMix(scope, expected);
      // Permission or publication can change while the response streams
      // or while we hash it. Never give the player a URL before rechecking.
      async function check() {
        if (await publishedMix(scope) !== expected) throw new MixError('changed');
      }
      await check();
      if (signal.aborted) return;
      url = URL.createObjectURL(blob);
      player.src = url;
      setReady(true);
      async function verify() {
        if (checking || signal.aborted) return;
        checking = true;
        try { await check(); }
        catch (error) { if (!signal.aborted) close(problem(error)); }
        finally { checking = false; }
      }
      timer = window.setInterval(verify, 5000);
      window.addEventListener('focus', verify, { signal: view.signal });
      player.addEventListener('play', verify, { signal: view.signal });
    }
    void load().catch(error => { if (!signal.aborted) close(problem(error)); });

    return () => {
      view.abort();
      off();
      session.removeEventListener('abort', stop);
      window.removeEventListener('pagehide', stop);
      window.removeEventListener('offline', stop);
      window.clearInterval(timer);
      if (url) {
        player.pause();
        player.removeAttribute('src');
        player.load();
        URL.revokeObjectURL(url);
      }
    };
  }, [id, accountId, close]);

  return <div className="approved-mix">
    {!ready && <span role="status">Checking approved mix…</span>}
    <audio hidden={!ready} aria-label={'Approved mix for ' + label} ref={element} controls preload="metadata"
      onError={() => close(problem(undefined))} />
    <button type="button" aria-label={'Close player for ' + label} onClick={() => close()}>Close</button>
  </div>;
}

export default function ApprovedMix(props: Props) {
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState<string>();
  const close = useCallback((notice?: string) => {
    setOpen(false);
    setMessage(notice);
  }, []);
  if (open) return <Player {...props} close={close} />;
  return <div className="approved-mix">
    {message && <span role={message === 'No approved mix yet.' ? 'status' : 'alert'}>{message}</span>}
    <button type="button" aria-label={'Listen to ' + props.label} onClick={() => {
      pausePlayback();
      setOpen(true);
    }}>Listen</button>
  </div>;
}
