// Preview Mode: lets the interface run in an ordinary browser, with no Telegram, no login and no
// backend. Loaded by main.js only in the Vite dev server (`npm run dev:web`); the production build
// drops it entirely, because `import.meta.env.DEV` is false there.

import { installTelegram } from './telegram.js';
import { installApi } from './api.js';
import { installSocket } from './socket.js';

export function installPreview() {
  // Opened inside Telegram (for example through a tunnel to the dev server): real login, real server.
  if (window.Telegram?.WebApp?.initData) return;
  installTelegram();
  installApi();
  installSocket();
  document.title = 'Mingly (preview)';
  console.info('[preview] Preview Mode: demo data, no Telegram, no backend. Rooms play tic-tac-toe against Bob.');
}
