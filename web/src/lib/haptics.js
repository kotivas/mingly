// Telegram haptic feedback. Every call is optional: older clients and browsers have none, and the
// user can switch vibration off in Settings.

import { hapticsEnabled } from './preferences.js';

const h = () => window.Telegram?.WebApp?.HapticFeedback;

function safe(fn) {
  if (!hapticsEnabled()) return;
  try {
    fn();
  } catch {
    // Feedback is a nicety; never let it break an action.
  }
}

/** Light tap for ordinary controls. */
export const tap = () => safe(() => h()?.impactOccurred('light'));
/** Firmer tap for a committed choice such as ready. */
export const press = () => safe(() => h()?.impactOccurred('medium'));
/** Moving between options, for example tabs and segments. */
export const select = () => safe(() => h()?.selectionChanged());
export const success = () => safe(() => h()?.notificationOccurred('success'));
export const warning = () => safe(() => h()?.notificationOccurred('warning'));
export const error = () => safe(() => h()?.notificationOccurred('error'));
