// VERSION and FILES come from the production build. This cache contains
// only the public editor, never a project, recording or session response.
const cacheName = 'story-editor-shell-v1-' + VERSION
const paths = Object.keys(FILES)
const pages = new Set(['/', '/index.html', '/projects'])
const fresh = { cache: 'no-store', credentials: 'omit', mode: 'same-origin', redirect: 'error' }

function privateHeader(value) {
  const key = value.trim().toLowerCase()
  return key.startsWith('x-story-') || ['*', 'range', 'if-range', 'cookie', 'authorization', 'x-api-key'].includes(key)
}

async function checked(path, response) {
  if (!response || response.status !== 200 || response.redirected ||
      response.headers.has('Content-Range') || response.headers.has('Set-Cookie') ||
      response.headers.get('Vary')?.split(',').some(privateHeader) ||
      /\b(private|no-store)\b/i.test(response.headers.get('Cache-Control'))) {
    throw Error('Unavailable editor file')
  }
  const bytes = await response.arrayBuffer()
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  const hex = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('')
  if (hex !== FILES[path]) throw Error('Editor file does not match build')
  // Do not store origin-specific headers or a server-supplied cache policy.
  const type = { html: 'text/html', js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml' }
  return new Response(bytes, { headers: { 'Content-Type': type[path.split('.').pop()] } })
}

async function cached(path) {
  return checked(path, await caches.match(path, { cacheName }))
}

async function ready() {
  try {
    await Promise.all(paths.map(cached))
    return true
  } catch {
    return false
  }
}

async function install() {
  if (await ready()) return
  // Complete all anonymous downloads before writing. An update always
  // uses its own namespace, so a failed install leaves the active build intact.
  const files = await Promise.all(paths.map(async path => checked(path, await fetch(path, fresh))))
  const cache = await caches.open(cacheName)
  try {
    for (const [i, path] of paths.entries()) await cache.put(path, files[i])
    if (!await ready()) throw Error('Incomplete editor')
  } catch (error) {
    await caches.delete(cacheName)
    throw error
  }
}

self.addEventListener('install', event => event.waitUntil(install()))

self.addEventListener('activate', event => event.waitUntil((async () => {
  // Wait for previous clients to close before retiring their assets.
  if (await ready()) {
    for (const key of await caches.keys()) {
      if (key !== cacheName && /^story-editor-shell-v1-[0-9a-f]{64}$/.test(key)) await caches.delete(key)
    }
  }
  await self.clients.claim()
})()))

let repairing
self.addEventListener('message', event => {
  const type = event.data?.type
  const port = event.ports[0]
  if (!port || (type !== 'story-shell-status' && type !== 'story-shell-repair')) return
  event.waitUntil((async () => {
    if (type === 'story-shell-repair') {
      repairing ??= install().catch(() => {}).finally(() => { repairing = undefined })
      await repairing
    }
    port.postMessage({ type: 'story-shell-status', ready: await ready() })
  })())
})

self.addEventListener('fetch', event => {
  const request = event.request
  const path = new URL(request.url).pathname
  if (request.method !== 'GET' || request.url !== self.location.origin + path ||
      Array.from(request.headers.keys()).some(privateHeader)) return
  if (request.mode === 'navigate') {
    // Never hide an HTTP error or an online update behind yesterday's HTML.
    if (pages.has(path)) event.respondWith(fetch(request, { cache: 'no-store' }).catch(() => cached('/index.html')))
  } else if (path !== '/index.html' && paths.includes(path)) {
    event.respondWith(cached(path).catch(async () => checked(path, await fetch(path, fresh))))
  }
})
