import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const LOCALES = join(__dirname, '../web/src/locales');
const WEB_SRC = join(__dirname, '../web/src');

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'preview' ? [] : sources(path);
    return name.endsWith('.js') && !path.startsWith(LOCALES) ? [path] : [];
  });
}

/** The keys a locale file defines, in order (one per line at two-space indent). */
const keysOf = (lang: string): string[] =>
  [...readFileSync(join(LOCALES, `${lang}.js`), 'utf8').matchAll(/^ {2}'([^']+)':/gm)].map((m) => m[1]!);

describe('locales', () => {
  it('have the same keys in every language', () => {
    expect(keysOf('en').sort()).toEqual(keysOf('ru').sort());
  });

  it('define no key twice (the last would silently win)', () => {
    for (const lang of ['ru', 'en']) {
      const keys = keysOf(lang);
      expect(keys.filter((k, i) => keys.indexOf(k) !== i), lang).toEqual([]);
    }
  });

  it('contain every key the code asks for by a literal name', () => {
    const defined = new Set(keysOf('ru'));
    const missing = new Set<string>();
    for (const file of sources(WEB_SRC)) {
      for (const m of readFileSync(file, 'utf8').matchAll(/\bt\('([a-zA-Z0-9_.-]+)'\s*[,)]/g)) {
        if (!defined.has(m[1]!)) missing.add(`${m[1]} (${file.slice(WEB_SRC.length + 1)})`);
      }
    }
    expect([...missing]).toEqual([]);
  });
});
