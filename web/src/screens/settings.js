// Settings tab: theme, vibration, animations and language. The markup is static; this file only wires it.

import settingsHtml from '../templates/settings.html?raw';
import { page, refs } from '../lib/dom.js';
import { bindSegmented } from '../lib/components.js';
import { bindSwitch } from '../lib/components.js';
import { t, getLang, setLang } from '../lib/i18n.js';
import { applyTheme, getThemeMode } from '../lib/theme.js';
import { hapticsEnabled, setHaptics, motionMode, setMotion } from '../lib/preferences.js';
import { ui } from '../state.js';

const makeSettings = page(settingsHtml);
let themeSub = null;

/** Build the tab once; `onLanguage` redraws the rest of the app after a language change. */
export function initSettings(onLanguage) {
  const screen = makeSettings();
  const r = refs(screen);
  themeSub = r.themeSub;
  // __APP_VERSION__ and __APP_COMMIT__ are substituted by Vite (web/vite.config.js).
  r.buildInfo.textContent = `v${__APP_VERSION__} · ${__APP_COMMIT__}`;
  updateThemeSub();
  bindSegmented(r.themeSeg, getThemeMode(), (value) => {
    applyTheme(value, true);
    updateThemeSub();
  });
  bindSwitch(r.hapticsSwitch, hapticsEnabled(), (value) => setHaptics(value));
  bindSwitch(
    r.motionSwitch,
    motionMode() === 'full',
    (enabled) => setMotion(enabled ? 'full' : 'reduced')
  );
  bindSegmented(r.languageSeg, getLang(), (value) => {
    setLang(value);
    onLanguage();
  });
  ui.views.settings.replaceChildren(screen);
}

/** The line under "Theme" names the chosen theme in the current language. */
export function updateThemeSub() {
  if (themeSub) themeSub.textContent = t(`theme.${getThemeMode()}`);
}
