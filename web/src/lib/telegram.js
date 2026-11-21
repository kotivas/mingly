// The Telegram Mini App API (telegram-web-app.js in index.html). Read when needed, not when this
// module loads, so that Preview Mode can put its stand-in in place first (see preview/).
export const telegram = () => window.Telegram?.WebApp;
