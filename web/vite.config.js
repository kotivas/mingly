import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import { getBuildInfo } from '../scripts/build-info.mjs';

// The Mini App client. Vite's root is this folder; the build lands in ../dist/public, next to the
// compiled server (dist/index.js), which serves it with @fastify/static.
//
// Development: `npm run dev:web` (port 5173) works on its own in Preview Mode (see src/preview/). For the
// real thing run the server too (`npm run dev`, port 3000) and open the page from Telegram: /api, /health
// and the /ws WebSocket are proxied to the server. Telegram needs HTTPS, so point a tunnel (cloudflared,
// ngrok) at the Vite port.

const backend = process.env.BACKEND_URL ?? 'http://127.0.0.1:3000';
const build = getBuildInfo();

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  // Build stamp for the settings footer (see scripts/build-info.mjs).
  define: {
    __APP_VERSION__: JSON.stringify(build.version),
    __APP_COMMIT__: JSON.stringify(build.commit),
  },
  build: {
    outDir: '../dist/public',
    // The folder is outside Vite's root, so clearing it has to be asked for. Only dist/public is
    // emptied; the compiled server in dist/ stays.
    emptyOutDir: true,
  },
  server: {
    port: 5173,
    // A tunnel brings its own host name.
    allowedHosts: true,
    proxy: {
      '/api': backend,
      '/health': backend,
      '/ws': { target: backend, ws: true },
    },
  },
});
