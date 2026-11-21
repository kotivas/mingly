import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { GameRegistry, type AnyGameModule, type GameAvailability } from '../src/games/plugin.js';
import { createDefaultRegistry } from '../src/games/index.js';
import { LobbyHub } from '../src/lobby/hub.js';
import type { GameOption, LobbyUser } from '../src/lobby/room.js';
import { FakeConn } from './helpers/runtime.js';

const game = (id: string, availability: GameAvailability) =>
  ({ manifest: { id, title: id, minPlayers: 2, maxPlayers: 4, ratingWeight: 1, turnTimeoutMs: null, hasHiddenInfo: false, availability } }) as AnyGameModule;

const user = (userId: number): LobbyUser => ({
  userId,
  firstName: `P${userId}`,
  lastName: null,
  username: null,
  photoUrl: null,
  tag: null,
  isAdmin: false,
});

describe('game availability', () => {
  it('lists public games for every group, test games for the test group, disabled games never', () => {
    const r = new GameRegistry();
    for (const [id, a] of [['p', 'public'], ['t', 'test'], ['d', 'disabled']] as const) r.register(game(id, a));
    expect(r.listAvailable(false).map((g) => g.manifest.id)).toEqual(['p']);
    expect(r.listAvailable(true).map((g) => g.manifest.id)).toEqual(['p', 't']);
    expect(r.list()).toHaveLength(3); // the registry still knows them, so running matches can finish
  });

  it('rejects an unknown availability', () => {
    expect(() => new GameRegistry().register(game('x', 'beta' as GameAvailability))).toThrow(/availability/);
  });

  it('keeps every shipped game public by default', () => {
    expect(createDefaultRegistry().list().map((g) => g.manifest.availability)).toEqual(['public', 'public', 'public', 'public']);
  });
});

describe('TEST_GROUP_ID', () => {
  const base = { BOT_TOKEN: '1:a', MINI_APP_SHORT_NAME: 'play', DATABASE_URL: 'postgres://x/y', SESSION_SECRET: 's'.repeat(32) };

  it('is optional', () => {
    expect(loadConfig(base).testGroupChatId).toBeNull();
    expect(loadConfig({ ...base, TEST_GROUP_ID: '  ' }).testGroupChatId).toBeNull();
  });

  it('reads a Telegram chat id, negative or not', () => {
    expect(loadConfig({ ...base, TEST_GROUP_ID: '-1001234567890' }).testGroupChatId).toBe(-1001234567890);
    expect(loadConfig({ ...base, TEST_GROUP_ID: '42' }).testGroupChatId).toBe(42);
  });

  it('rejects anything else', () => {
    for (const bad of ['abc', '0', '-100.5', '1e3']) {
      expect(() => loadConfig({ ...base, TEST_GROUP_ID: bad })).toThrow(/TEST_GROUP_ID/);
    }
  });
});

describe('LobbyHub: games per group', () => {
  const DUEL: GameOption = { id: 'duel', title: 'Duel', min: 2, max: 4 };
  const BETA: GameOption = { id: 'beta', title: 'Beta', min: 2, max: 4 };

  function twoReady(hub: LobbyHub, groupId: number, testGroup: boolean) {
    const a = new FakeConn();
    const b = new FakeConn();
    hub.connect(groupId, user(1), a, { testGroup });
    hub.connect(groupId, user(2), b, { testGroup });
    hub.setReady(a, true);
    hub.setReady(b, true);
    return a;
  }

  it('offers only public games to an ordinary group', () => {
    const started: Array<string | null> = [];
    const hub = new LobbyHub({ games: [DUEL], testGames: [DUEL, BETA], onMatchStart: (_g, _p, gameId) => void started.push(gameId) });
    twoReady(hub, 1, false);
    expect(started).toEqual(['duel']); // the only game that fits starts at once
  });

  it('offers the games in testing to the test group, in a vote', () => {
    const hub = new LobbyHub({ games: [DUEL], testGames: [DUEL, BETA] });
    const conn = twoReady(hub, 2, true);
    expect(conn.lobby.phase).toBe('voting');
    expect(conn.lobby.voting.games.map((g: any) => g.id)).toEqual(['duel', 'beta']);
  });

  it('refuses a vote for a game the group does not offer', () => {
    const hub = new LobbyHub({ games: [DUEL, { ...DUEL, id: 'other', title: 'Other' }], testGames: [DUEL, BETA, { ...DUEL, id: 'other', title: 'Other' }] });
    const a = twoReady(hub, 3, false);
    expect(a.lobby.voting.games.map((g: any) => g.id)).toEqual(['duel', 'other']);
    expect(hub.setVote(a, 'beta')).toBe('unknown_game');
  });
});
