// The Telegram Mini App API (telegram-web-app.js in index.html). Read when needed, not when this
// module loads, so that Preview Mode can put its stand-in in place first (see preview/).
export const telegram = () => window.Telegram?.WebApp;

/**
 * Ask for permission to write to the user in private on every launch until Telegram says it is
 * granted (allows_write_to_pm). Invitations are private messages from the bot, so only people who
 * allowed it can be invited; asking again also re-enables someone who blocked the bot and came back.
 * Telegram shows its own dialog; the bot hears about the answer in a service message.
 */
export function askWriteAccess() {
  const tg = telegram();
  if (!tg?.requestWriteAccess || tg.initDataUnsafe?.user?.allows_write_to_pm) return;
  try {
    tg.requestWriteAccess();
  } catch {
    // Older clients: no invitations for this user, nothing else is lost.
  }
}

/**
 * While a game is on, a swipe down must not collapse or close the Mini App (Bot API 7.7). Back to the
 * normal behaviour in the lobby, so that the app can still be dismissed with a swipe there.
 */
export function lockSwipes(lock) {
  const tg = telegram();
  if (!tg?.isVersionAtLeast?.('7.7')) return;
  try {
    if (lock) tg.disableVerticalSwipes?.();
    else tg.enableVerticalSwipes?.();
  } catch {
    // Not available on this client.
  }
}
