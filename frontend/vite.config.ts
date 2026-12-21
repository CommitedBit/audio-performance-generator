import react from '@vitejs/plugin-react'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig } from 'vite'

// The UI's version, built in from package.json so the Settings page can show
// it beside the server's -- a mismatched pair is the first thing to check.
const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    react(),
    {
      name: 'story-offline-shell',
      apply: 'build',
      writeBundle({ dir }, bundle) {
        // Pin the bytes Vite actually wrote, including the public icon.
        // A new chunk needs an explicit decision about caching it.
        const assets = Object.keys(bundle).filter(path => /\.(js|css)$/.test(path)).sort()
        if (!dir || assets.length !== 2 || !['.js', '.css'].every(ext => assets.some(path => path.endsWith(ext)))) {
          throw new Error('Expected one editor script and one stylesheet')
        }
        const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
        const files = ['/index.html', '/favicon.svg', ...assets.map(path => '/' + path)]
        const manifest = JSON.stringify(Object.fromEntries(files.map(path => [
          path, hash(readFileSync(resolve(dir, path.slice(1)))),
        ])))
        const worker = readFileSync(new URL('./offline/worker.js', import.meta.url), 'utf8')
        const version = hash(manifest + worker)
        writeFileSync(resolve(dir, 'story-worker.js'),
          "const VERSION = '" + version + "'\nconst FILES = " + manifest + '\n' + worker)
      },
    },
  ],
  define: {
    __APP_VERSION__: JSON.stringify(version),
  },
  server: {
    proxy: {
      // Same-origin /api in dev as in the nginx image, so VITE_API_BASE can
      // stay '/api' everywhere and CORS never comes up.
      '/api': {
        target: process.env.VITE_API_TARGET ?? 'http://localhost:8000',
        changeOrigin: true,
        rewrite: path => path.replace(/^\/api/, ''),
        // Longer than the gateway's FORWARD_TIMEOUT (600 s), matching nginx.
        timeout: 660_000,
        proxyTimeout: 660_000,
      },
    },
  },
})
