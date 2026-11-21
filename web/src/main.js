// Mingly Mini App entry point. Styles first, so that they come before the games' own.
import './styles/main.css';
import { main } from './app.js';

async function start() {
  // Preview Mode, for the dev server only. Vite replaces `import.meta.env.DEV` with `false` in a
  // production build, so this branch and everything in ./preview/ are left out of it.
  if (import.meta.env.DEV) await (await import('./preview/index.js')).installPreview();
  main();
}

start();
