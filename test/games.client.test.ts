import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createDefaultRegistry } from '../src/games/index.js';

const WEB = join(__dirname, '../web');
const registry = createDefaultRegistry();
const ids = registry.list().map((g) => g.manifest.id);

/** Keys of a locale file, and the ids listed in the client's GAMES object. */
const localeKeys = (lang: string): Set<string> =>
  new Set([...readFileSync(join(WEB, `src/locales/${lang}.js`), 'utf8').matchAll(/^ {2}'([^']+)':/gm)].map((m) => m[1]!));
const clientIds = (): string[] => {
  const body = /export const GAMES = \{([^}]*)\}/.exec(readFileSync(join(WEB, 'src/games/index.js'), 'utf8'))?.[1] ?? '';
  return body.split(',').map((part) => part.split(':')[0]!.trim().replace(/^'|'$/g, '')).filter(Boolean);
};

// The server's registry is the source of truth; a game that is missing on the client would start a
// match nobody can see.
describe('every server game has what the client needs', () => {
  it('a client module', () => {
    expect(ids.filter((id) => !clientIds().includes(id))).toEqual([]);
  });

  it('a name in every language', () => {
    for (const lang of ['ru', 'en']) {
      const keys = localeKeys(lang);
      expect(ids.filter((id) => !keys.has(`game.name.${id}`)), lang).toEqual([]);
    }
  });

  it('a description and rules for the Games tab in every language', () => {
    for (const lang of ['ru', 'en']) {
      const keys = localeKeys(lang);
      expect(ids.filter((id) => !keys.has(`games.${id}.about`) || !keys.has(`games.${id}.rules`)), lang).toEqual([]);
    }
  });

  it('an icon, when the game is offered to every group', () => {
    const publicIds = registry.listAvailable(false).map((g) => g.manifest.id);
    expect(publicIds.filter((id) => !existsSync(join(WEB, `public/games/icons/${id}.png`)))).toEqual([]);
  });
});
