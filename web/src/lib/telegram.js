// The Telegram Mini App API (telegram-web-app.js in index.html). Read when needed, not when this
// module loads, so that Preview Mode can put its stand-in in place first (see preview/).
export const telegram = () => window.Telegram?.WebApp;

const WRITE_ACCESS_KEY = 'mingly.writeAccessAsked';

/**
 * Ask once per device for permission to write to the user in private. Invitations are private
 * messages from the bot, so only people who allowed it can be invited. Telegram shows its own dialog;
 * the bot hears about the answer in a service message.
 */
export function askWriteAccessOnce() {
  const tg = telegram();
  if (!tg?.requestWriteAccess || tg.initDataUnsafe?.user?.allows_write_to_pm) return;
  try {
    if (localStorage.getItem(WRITE_ACCESS_KEY)) return;
    localStorage.setItem(WRITE_ACCESS_KEY, '1');
    tg.requestWriteAccess();
  } catch {
    // Older clients or blocked storage: no invitations for this user, nothing else is lost.
  }
}
