// The theme setting is 'light', 'dark' or 'system', the default, which follows the device. Only a
// choice of light or dark is stored. With 'system' the device is asked again at every launch, every
// time the app comes back to the front, and whenever the device switches.

import { telegram } from './telegram.js';

// Page background per theme, mirrored in styles/tokens.css; used for the Telegram header and bottom bar.
const THEME_COLORS = { light: '#f2f2f7', dark: '#000000' };
// The same key is read by the inline script in index.html before first paint.
const THEME_KEY = 'mingly.theme';

const deviceDark = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : null;
let themeMode = 'system';

export const getThemeMode = () => themeMode;

export function storedThemeMode() {
  try {
    const v = localStorage.getItem(THEME_KEY);
    return v === 'light' || v === 'dark' ? v : 'system';
  } catch {
    return 'system';
  }
}

function resolveTheme(mode) {
  if (mode === 'light' || mode === 'dark') return mode;
  return deviceDark?.matches ? 'dark' : 'light';
}

export function applyTheme(mode, save = false) {
  themeMode = mode;
  const theme = resolveTheme(mode);
  document.documentElement.dataset.theme = theme;
  if (save) {
    try {
      if (mode === 'system') localStorage.removeItem(THEME_KEY);
      else localStorage.setItem(THEME_KEY, mode);
    } catch {
      // Without storage the choice lasts until the app closes.
    }
  }
  // Fixed colors for the Telegram chrome, so it never shows Telegram's own theme.
  try {
    const tg = telegram();
    tg?.setHeaderColor?.(THEME_COLORS[theme]);
    tg?.setBackgroundColor?.(THEME_COLORS[theme]);
    tg?.setBottomBarColor?.(THEME_COLORS[theme]);
  } catch {
    // Older clients do not support these calls.
  }
}

/** Ask the device again; only the 'system' setting follows it. */
export function followDevice() {
  if (themeMode === 'system') applyTheme('system');
}

deviceDark?.addEventListener?.('change', followDevice);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) followDevice();
});
