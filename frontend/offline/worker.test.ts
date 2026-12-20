import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import { build } from 'vite'
import { beforeAll, expect, it, vi } from 'vitest'

const origin = 'https://story.test'
const index = '/index.html'
const status = { type: 'story-shell-status' }
type Files = Record<string, string>
type Store = Map<string, Map<string, Response>>

// Exercise the production plugin with a tiny standalone build, even before npm run build.
async function bundle(text: string): Promise<Files> {
  const root = mkdtempSync(resolve(tmpdir(), 'story-build-'))
  try {
    writeFileSync(resolve(root, 'index.html'), '<script type="module" src="/test.js"></script>')
    writeFileSync(resolve(root, 'test.js'), 'import "./test.css"; console.log("test")')
    writeFileSync(resolve(root, 'test.css'), 'body { color: red }')
    mkdirSync(resolve(root, 'public'))
    writeFileSync(resolve(root, 'public/favicon.svg'), text)
    await build({ root, configFile: resolve('vite.config.ts'), logLevel: 'silent' })
    const dist = resolve(root, 'dist')
    return Object.fromEntries(readdirSync(dist, { recursive: true, withFileTypes: true })
      .filter(file => file.isFile()).map(file => {
        const path = resolve(file.parentPath, file.name)
        return [path.slice(dist.length), readFileSync(path, 'utf8')]
      }))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

let files: Files
let update: Files
beforeAll(async () => {
  files = await bundle('<svg/>')
  update = await bundle('<svg>updated</svg>')
})

function worker(files: Files, store: Store = new Map()) {
  const url = (key: string | Request) => new URL(typeof key === 'string' ? key : key.url, origin)
  const listeners: Record<string, (event: object) => void> = {}
  const write = vi.fn(async (name: string, path: string, response: Response) => {
    store.get(name)!.set(path, response.clone())
  })
  const cache = (name: string) => ({
    match: async (key: string) => store.get(name)?.get(url(key).pathname)?.clone(),
    put: (key: string, response: Response) => write(name, url(key).pathname, response),
  })
  const caches = {
    keys: async () => [...store.keys()],
    delete: async (name: string) => store.delete(name),
    open: async (name: string) => {
      if (!store.has(name)) store.set(name, new Map())
      return cache(name)
    },
    match: (key: string, opts: CacheQueryOptions) => cache(opts.cacheName!).match(key),
  }
  const fetch = vi.fn(async (input: string | Request, init: RequestInit) => {
    const path = url(input).pathname
    const type = path.endsWith('.js') ? 'text/javascript' : path.endsWith('.css') ? 'text/css'
      : path.endsWith('.svg') ? 'image/svg+xml' : 'text/html'
    if (init.credentials !== 'omit' || init.redirect !== 'error' || init.cache !== 'no-store') throw Error('unsafe fetch')
    return new Response(files[path], { headers: { 'Content-Type': type } })
  })
  const self = {
    addEventListener: (name: string, listener: (event: object) => void) => { listeners[name] = listener },
    location: new URL(origin + '/story-worker.js'), clients: { claim: vi.fn() }, skipWaiting: vi.fn(),
  }
  expect(files['/story-worker.js']).toBeDefined()
  runInNewContext(files['/story-worker.js'], { self, caches, fetch, URL, Request, Response, crypto })
  async function dispatch(name: string, data?: object) {
    const postMessage = vi.fn()
    const work: Promise<unknown>[] = []
    listeners[name]({ data, ports: [{ postMessage }], waitUntil: (p: Promise<unknown>) => work.push(p) })
    await Promise.all(work)
    return postMessage.mock.calls[0]?.[0]
  }
  function request(path: string, options = {}) {
    let result: Promise<Response> | undefined
    listeners.fetch({ request: { method: 'GET', headers: new Headers(), url: url(path).href, mode: 'navigate', ...options },
      respondWith: (value: Promise<Response>) => { result = value } })
    return result
  }
  return { store, write, fetch, dispatch, request, self }
}

it('installs all four public resources and confirms readiness only while complete', async () => {
  const w = worker(files)
  expect(await w.dispatch('message', status)).toEqual({ ...status, ready: false })
  await w.dispatch('install')
  await w.dispatch('activate')
  expect(w.fetch).toHaveBeenCalledTimes(4)
  const [cache] = [...w.store.values()]
  expect([...cache.keys()].sort()).toEqual(Object.keys(files).filter(p => p !== '/story-worker.js').sort())
  expect(await w.dispatch('message', status)).toEqual({ ...status, ready: true })
  cache.set(index, new Response('wrong', { headers: { 'Content-Type': 'text/html' } }))
  expect(await w.dispatch('message', status)).toEqual({ ...status, ready: false })
  cache.delete(index)
  expect(await w.dispatch('message', status)).toEqual({ ...status, ready: false })
})

it('only falls back on connection loss and never takes over other requests', async () => {
  const w = worker(files)
  await w.dispatch('install')
  w.fetch.mockResolvedValueOnce(new Response('new app'))
  expect(await (await w.request('/'))?.text()).toBe('new app')
  w.fetch.mockResolvedValueOnce(new Response('', { status: 403 }))
  expect((await w.request('/'))?.status).toBe(403)
  w.fetch.mockRejectedValue(Error('offline'))
  for (const p of ['/', '/projects', index]) expect(await (await w.request(p))?.text()).toBe(files[index])
  for (const p of Object.keys(files).filter(p => p.startsWith('/assets/'))) {
    expect(await (await w.request(p, { mode: 'cors' }))?.text()).toBe(files[p])
  }
  for (const p of ['/api/v1/session', '/api/v1/audio/x', '/projects/', '/?x', '/projects?', 'https://other.test/', '/unlisted']) {
    expect(w.request(p)).toBeUndefined()
  }
  const script = Object.keys(files).find(path => path.endsWith('.js') && path.startsWith('/assets/'))!
  for (const path of [script + '?v', 'https://other.test' + script, '/api/v1/session', '/assets/extra.js']) {
    expect(w.request(path, { mode: 'cors' })).toBeUndefined()
  }
  for (const header of ['Range', 'Authorization', 'X-API-Key', 'X-Story-Account', 'X-Story-Relay']) {
    expect(w.request('/', { headers: new Headers({ [header]: 'value' }) })).toBeUndefined()
  }
  expect(w.request('/', { method: 'POST' })).toBeUndefined()
  expect(w.request('/projects', { mode: 'cors' })).toBeUndefined()
})

it('keeps the old shell on a failed update and prunes only its own obsolete cache on success', async () => {
  const old = worker(files)
  await old.dispatch('install')
  const [name] = [...old.store.keys()]
  old.store.set('story-shell-user-data', new Map())
  const next = worker(update, old.store)
  next.fetch.mockResolvedValueOnce(new Response('unexpected'))
  await expect(next.dispatch('install')).rejects.toBeDefined()
  expect(await old.dispatch('message', status)).toEqual({ ...status, ready: true })
  expect(next.self.skipWaiting).not.toHaveBeenCalled()
  next.write.mockImplementationOnce(next.write.getMockImplementation()!).mockRejectedValueOnce(Error('quota'))
  await expect(next.dispatch('install')).rejects.toThrow('quota')
  expect([...old.store.keys()]).toEqual([name, 'story-shell-user-data'])
  expect(await old.dispatch('message', status)).toEqual({ ...status, ready: true })
  await next.dispatch('install')
  expect(next.self.skipWaiting).not.toHaveBeenCalled()
  expect(old.store.has(name)).toBe(true)
  await next.dispatch('activate')
  expect(next.self.clients.claim).toHaveBeenCalledOnce()
  expect(old.store.has(name)).toBe(false)
  expect(old.store.has('story-shell-user-data')).toBe(true)
  expect(await next.dispatch('message', status)).toEqual({ ...status, ready: true })
})

it('repairs missing files only on request and rejects private or damaged downloads', async () => {
  const w = worker(files)
  const repair = { type: 'story-shell-repair' }
  await w.dispatch('install')
  const [cache] = [...w.store.values()]
  cache.delete(index)
  expect(await w.dispatch('message', status)).toEqual({ ...status, ready: false })
  expect(w.fetch).toHaveBeenCalledTimes(4)
  const fetch = w.fetch.getMockImplementation()!
  for (const control of ['private', 'no-store', 'wrong bytes', 'Cookie', 'Authorization']) {
    w.fetch.mockImplementation(async (input, options) => {
      const response = await fetch(input, options)
      if (control === 'wrong bytes') return new Response('unexpected', { headers: response.headers })
      response.headers.set(['Cookie', 'Authorization'].includes(control) ? 'Vary' : 'Cache-Control', control)
      return response
    })
    expect(await w.dispatch('message', repair)).toEqual({ ...status, ready: false })
  }
  w.fetch.mockImplementation(fetch)
  w.fetch.mockClear()
  await Promise.all([w.dispatch('message', repair), w.dispatch('message', repair)])
  expect(w.fetch).toHaveBeenCalledTimes(4)
  w.fetch.mockClear()
  expect(await w.dispatch('message', repair)).toEqual({ ...status, ready: true })
  expect(w.fetch).not.toHaveBeenCalled()
  expect(await w.dispatch('message', { type: 'other' })).toBeUndefined()
})
