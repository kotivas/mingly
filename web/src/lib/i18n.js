// Translations and language state. Strings live in locales/<lang>.js.

import ru from '../locales/ru.js';
import en from '../locales/en.js';

const STRINGS = { ru, en };

export const LANGUAGES = ['ru', 'en'];
const STORE_KEY = 'mingly.lang';

let lang = 'ru';
let rules = new Intl.PluralRules(lang);

function readStored() {
  try {
    const v = localStorage.getItem(STORE_KEY);
    return LANGUAGES.includes(v) ? v : null;
  } catch {
    return null;
  }
}

/** Initial language: the saved choice, else Telegram's language, else the browser's. */
export function initLang(telegramCode) {
  const guess = (telegramCode || navigator.language || 'ru').slice(0, 2).toLowerCase();
  setLang(readStored() ?? (guess === 'ru' ? 'ru' : 'en'), false);
}

export function setLang(next, save = true) {
  if (!LANGUAGES.includes(next)) return;
  lang = next;
  rules = new Intl.PluralRules(next);
  document.documentElement.lang = next;
  if (save) {
    try {
      localStorage.setItem(STORE_KEY, next);
    } catch {
      // Storage can be blocked; the choice then lasts until the app closes.
    }
  }
}

export function getLang() {
  return lang;
}

/** Translate `key`; `params.n` selects the plural form when the entry has forms. */
export function t(key, params = {}) {
  let value = STRINGS[lang][key] ?? STRINGS.ru[key] ?? key;
  if (typeof value === 'object') value = value[rules.select(params.n)] ?? value.other;
  return value.replace(/\{(\w+)\}/g, (m, name) => (name in params ? String(params[name]) : m));
}
