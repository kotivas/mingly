// Settings tab: theme, vibration, animations and language. The markup is static; this file only wires it.

import settingsHtml from '../templates/settings.html?raw';
import { page, refs } from '../lib/dom.js';
import { bindSegmented } from '../lib/components.js';
import { bindSwitch } from '../lib/components.js';
import { t, getLang, setLang } from '../lib/i18n.js';
import { applyTheme, getThemeMode } from '../lib/theme.js';
import { hapticsEnabled, setHaptics, motionMode, setMotion } from '../lib/preferences.js';
import { tap } from '../lib/haptics.js';
import { telegram } from '../lib/telegram.js';
import { ui } from '../state.js';
import { onLanguage } from '../lib/relang.js';

const makeSettings = page(settingsHtml);
let themeSub = null;

/** Build the tab once; `onChange` redraws the rest of the app after a language change. */
export function initSettings(onChange) {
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
    onChange();
  });
  bindLink(r.privacyRow, openPrivacy);
  ui.views.settings.replaceChildren(screen);
}

/** The policy is a static page (web/public/privacy*.html), one file per language. */
function openPrivacy() {
  const path = getLang() === 'en' ? '/privacy.en.html' : '/privacy.html';
  const url = new URL(path, window.location.origin).href;
  const tg = telegram();
  if (tg?.openLink) tg.openLink(url);
  else window.open(url, '_blank', 'noopener');
}

/** A tappable row that also works from the keyboard. */
function bindLink(row, onOpen) {
  const open = () => {
    tap();
    onOpen();
  };
  row.addEventListener('click', open);
  row.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      open();
    }
  });
}

/** The line under "Theme" names the chosen theme in the current language. */
export function updateThemeSub() {
  if (themeSub) themeSub.textContent = t(`theme.${getThemeMode()}`);
}

onLanguage(updateThemeSub);
