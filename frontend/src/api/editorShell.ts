const path = '/story-worker.js';
const timeout = 15_000;
type Status = 'ready' | 'failed' | 'unsupported';
let pending: Promise<Status> | undefined;
const listeners = new Set<(status: Status) => void>();

// Downloads recheck the active worker after Projects has mounted.
// A later repair or failure must also update the original banner.
export function watchEditorStatus(listener: (status: Status) => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function ours(worker: ServiceWorker) {
  return worker.scriptURL === location.origin + path;
}

// Only a cold start on a supported document can use the empty timeline.
// A session check failing in an open tab must still cover the private story.
export function offlineLaunch() {
  if (!import.meta.env.PROD || !isSecureContext || location.search ||
    !['/', '/index.html', '/projects'].includes(location.pathname)) return false;
  try {
    const worker = navigator.serviceWorker?.controller;
    return !!worker && ours(worker);
  } catch {
    return false;
  }
}

function activated(worker: ServiceWorker) {
  return new Promise<boolean>(resolve => {
    const finish = () => {
      clearTimeout(timer);
      worker.removeEventListener('statechange', check);
      resolve(worker.state === 'activated');
    };
    function check() {
      if (worker.state === 'activated' || worker.state === 'redundant') finish();
    }
    const timer = setTimeout(finish, timeout);
    worker.addEventListener('statechange', check);
    check();
  });
}

function ask(worker: ServiceWorker, type: 'story-shell-status' | 'story-shell-repair') {
  return new Promise<boolean | undefined>(resolve => {
    const { port1, port2 } = new MessageChannel();
    const finish = (value?: boolean) => {
      clearTimeout(timer);
      port1.close();
      resolve(value);
    };
    const timer = setTimeout(finish, timeout);
    port1.onmessage = ({ data }) => {
      finish(data?.type === 'story-shell-status' && typeof data.ready === 'boolean' ? data.ready : undefined);
    };
    port1.onmessageerror = () => finish();
    try {
      worker.postMessage({ type }, [port2]);
    } catch {
      port2.close();
      finish();
    }
  });
}

// Bound each browser call separately so that a late lookup cannot start
// another registration or overwrite a later attempt's result.
async function bounded<T>(operation: Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Offline setup timed out')), timeout);
  });
  try {
    return await Promise.race([operation, expired]);
  } finally {
    clearTimeout(timer);
  }
}

async function install(): Promise<Status> {
  if (!import.meta.env.PROD || !isSecureContext || !navigator.serviceWorker) return 'unsupported';
  const service = navigator.serviceWorker;
  const prior = await bounded(service.getRegistration('/'));
  if (prior && [prior.active, prior.waiting, prior.installing].some(w => w && !ours(w))) return 'unsupported';
  const registration = await bounded(service.register(path, { scope: '/', updateViaCache: 'none' }));
  // A new build can be waiting for other windows. Verify the version
  // actually serving this browser until that upgrade takes over.
  const worker = registration.active ?? registration.installing ?? registration.waiting;
  if (!worker || !ours(worker) || registration.scope !== location.origin + '/') return 'failed';
  if (worker.state !== 'activated' && !await activated(worker)) return 'failed';
  let ready = await ask(worker, 'story-shell-status');
  if (ready === false && registration.active === worker) ready = await ask(worker, 'story-shell-repair');
  return ready && registration.active === worker ? 'ready' : 'failed';
}

// Never block sign-in or editing on permission to use browser storage.
export function prepareEditor() {
  return pending ??= install().catch(() => 'failed' as const).then(status => {
    for (const listener of listeners) listener(status);
    return status;
  }).finally(() => { pending = undefined; });
}
