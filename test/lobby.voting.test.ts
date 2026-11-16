import { describe, expect, it } from 'vitest';
import { LobbyHub } from '../src/lobby/hub.js';
import { Room, type GameOption, type LobbyUser } from '../src/lobby/room.js';
import { FakeConn } from './helpers/runtime.js';

const user = (userId: number): LobbyUser => ({
  userId,
  firstName: `P${userId}`,
  lastName: null,
  username: null,
  photoUrl: null,
  tag: null,
  isAdmin: false,
});

const DUEL: GameOption = { id: 'duel', title: 'Duel', min: 2, max: 2 };
const TABLE: GameOption = { id: 'table', title: 'Table', min: 2, max: 6 };
const SQUAD: GameOption = { id: 'squad', title: 'Squad', min: 4, max: 6 };

/** A room with `ids` online, all of them ready unless `readyIds` says otherwise. */
function roomWith(ids: number[], opts: { random?: () => number; voteMs?: number; games?: GameOption[]; ready?: number[] } = {}): Room {
  const room = new Room(opts.games ?? [DUEL, TABLE, SQUAD], { random: opts.random ?? (() => 0), voteMs: opts.voteMs ?? 1000 });
  for (const id of ids) room.connectionOpened(user(id));
  for (const id of opts.ready ?? ids) room.setReady(id, true);
  return room;
}

describe('Room: opening the vote', () => {
  it('waits while an online player is not ready', () => {
    const room = roomWith([1, 2, 3], { ready: [1, 2] });
    expect(room.advance(0)).toBeNull();
    expect(room.currentPhase).toBe('lobby');
  });

  it('opens a vote when everybody is ready and several games fit', () => {
    const room = roomWith([1, 2]);
    expect(room.advance(100)).toBeNull();
    const s = room.snapshot();
    expect(s.phase).toBe('voting');
    expect(s.voting).toMatchObject({ players: [1, 2], deadline: 1100, durationMs: 1000 });
    expect(s.voting!.games.map((g) => [g.id, g.eligible])).toEqual([['duel', true], ['table', true], ['squad', false]]);
  });

  it('skips the vote when only one game fits', () => {
    const room = roomWith([1, 2, 3]);
    expect(room.advance(0)).toEqual({ gameId: 'table', players: [1, 2, 3] });
    expect(room.currentPhase).toBe('lobby'); // the hub moves it on with startMatch
  });

  it('does nothing when no game fits the number of players', () => {
    const room = roomWith([1, 2, 3], { games: [DUEL, SQUAD] });
    expect(room.advance(0)).toBeNull();
    expect(room.currentPhase).toBe('lobby');
  });

  it('seats the first players to press Ready when more are ready than the biggest game takes', () => {
    const room = roomWith([1, 2, 3, 4, 5, 6, 7], { ready: [7, 1, 2, 3, 4, 5, 6] });
    room.advance(0);
    expect(room.snapshot().voting!.players).toEqual([7, 1, 2, 3, 4, 5]);
  });

  it('exposes the lowest and highest player counts as limits', () => {
    expect(roomWith([1]).snapshot().limits).toEqual({ min: 2, max: 6 });
  });
});

describe('Room: voting', () => {
  it('counts the votes as soon as every voter has voted', () => {
    const room = roomWith([1, 2]);
    room.advance(0);
    expect(room.setVote(1, 'duel')).toBe('ok');
    expect(room.advance(10)).toBeNull();
    expect(room.setVote(2, 'duel')).toBe('ok');
    expect(room.advance(20)).toEqual({ gameId: 'duel', players: [1, 2] });
  });

  it('shows every vote in the snapshot and lets a voter change or withdraw it', () => {
    const room = roomWith([1, 2]);
    room.advance(0);
    room.setVote(1, 'table');
    expect(room.snapshot().players.map((p) => p.vote)).toEqual(['table', null]);
    room.setVote(1, 'duel');
    room.setVote(1, null);
    expect(room.snapshot().players.map((p) => p.vote)).toEqual([null, null]);
  });

  it('breaks a tie at random', () => {
    for (const [roll, expected] of [[0, 'duel'], [0.99, 'table']] as const) {
      const room = roomWith([1, 2], { random: () => roll });
      room.advance(0);
      room.setVote(1, 'duel');
      room.setVote(2, 'table');
      expect(room.advance(1)?.gameId).toBe(expected);
    }
  });

  it('rejects votes outside a vote, from outsiders, and for unknown or unfit games', () => {
    const lobby = roomWith([1, 2], { ready: [] });
    expect(lobby.setVote(1, 'duel')).toBe('not_voting');

    const room = roomWith([1, 2, 3], { games: [DUEL, TABLE, SQUAD, { id: 'solo', title: 'Solo', min: 5, max: 5 }], ready: [1, 2] });
    room.connectionClosed(3, 0);
    room.advance(0);
    expect(room.setVote(3, 'duel')).toBe('not_a_voter');
    expect(room.setVote(9, 'duel')).toBe('unknown_user');
    expect(room.setVote(1, 'nope')).toBe('unknown_game');
    expect(room.setVote(1, 'squad')).toBe('game_unavailable');
    expect(room.setVote(1, 'duel')).toBe('ok');
  });

  it('does not let anybody change Ready during the vote', () => {
    const room = roomWith([1, 2]);
    room.advance(0);
    expect(room.setReady(1, false)).toBe('voting_in_progress');
  });

  it('lets a latecomer watch without voting', () => {
    const room = roomWith([1, 2]);
    room.advance(0);
    room.connectionOpened(user(3));
    expect(room.setVote(3, 'duel')).toBe('not_a_voter');
    expect(room.snapshot().voting!.players).toEqual([1, 2]);
  });
});

describe('Room: the vote runs out of time', () => {
  it('counts the votes that were cast', () => {
    const room = roomWith([1, 2, 3, 4]);
    room.advance(0);
    room.setVote(1, 'squad');
    room.setVote(2, 'squad');
    room.setVote(3, 'table');
    expect(room.voteExpired(999)).toBe(false);
    expect(room.advance(999)).toBeNull();
    expect(room.voteExpired(1000)).toBe(true);
    expect(room.advance(1000)).toEqual({ gameId: 'squad', players: [1, 2, 3, 4] });
  });

  it('picks any fitting game when nobody voted', () => {
    const room = roomWith([1, 2], { random: () => 0.99 });
    room.advance(0);
    expect(room.advance(1000)).toEqual({ gameId: 'table', players: [1, 2] });
  });
});

describe('Room: voters who leave', () => {
  it('does not wait for a voter who is offline', () => {
    const room = roomWith([1, 2, 3, 4]);
    room.advance(0);
    room.connectionClosed(4, 0);
    room.setVote(1, 'table');
    room.setVote(2, 'table');
    expect(room.advance(1)).toBeNull();
    room.setVote(3, 'table');
    expect(room.advance(2)).toEqual({ gameId: 'table', players: [1, 2, 3] });
  });

  it('plays the game that still fits with fewer players', () => {
    const room = roomWith([1, 2, 3, 4]);
    room.advance(0);
    room.setVote(1, 'squad');
    room.setVote(2, 'squad');
    room.setVote(3, 'table');
    room.connectionClosed(1, 0);
    room.connectionClosed(2, 0);
    room.connectionClosed(4, 0);
    // One voter is left: squad needs four, the duel and the table need two.
    expect(room.advance(1000)).toBeNull();
    expect(room.currentPhase).toBe('lobby');
    expect(room.snapshot().players.every((p) => p.vote === null)).toBe(true);
  });

  it('keeps a voter who dropped out for a moment while the vote is open', () => {
    const room = roomWith([1, 2]);
    room.advance(0);
    room.connectionClosed(1, 0);
    expect(room.sweep(60_000, 15_000)).toBe(false);
    expect(room.snapshot().players.map((p) => p.userId)).toEqual([1, 2]);
  });
});

describe('Room: after the vote', () => {
  it('clears votes and readiness when the match starts and ends', () => {
    const room = roomWith([1, 2]);
    room.advance(0);
    room.setVote(1, 'duel');
    room.startMatch([1, 2]);
    expect(room.snapshot()).toMatchObject({ phase: 'playing', voting: null });
    room.endMatch();
    expect(room.snapshot().players.map((p) => [p.vote, p.ready])).toEqual([[null, false], [null, false]]);
  });

  it('refuses votes in a room with one fixed game, which starts without voting', () => {
    const room = new Room({ min: 2, max: 2 });
    room.connectionOpened(user(1));
    room.connectionOpened(user(2));
    expect(room.setVote(1, 'duel')).toBe('not_voting');
    room.setReady(1, true);
    room.setReady(2, true);
    expect(room.advance(0)).toEqual({ gameId: null, players: [1, 2] });
  });

  it('needs at least one game', () => {
    expect(() => new Room([])).toThrow();
  });
});

describe('LobbyHub voting', () => {
  function setup(extra: { voteMs?: number } = {}) {
    let clock = 0;
    const started: Array<[number[], string | null]> = [];
    const hub = new LobbyHub({
      games: [DUEL, TABLE],
      random: () => 0,
      voteMs: extra.voteMs ?? 1000,
      now: () => clock,
      onMatchStart: (_g, players, gameId) => started.push([players, gameId]),
    });
    const a = new FakeConn();
    const b = new FakeConn();
    hub.connect(1, user(1), a);
    hub.connect(1, user(2), b);
    return { hub, a, b, started, tick: (ms: number) => (clock += ms) };
  }
  const lastState = (c: FakeConn) => (c.messages.filter((m) => m.type === 'state').at(-1) as { state: ReturnType<Room['snapshot']> }).state;

  it('opens the vote when both are ready, broadcasts votes and starts the winner', () => {
    const { hub, a, b, started } = setup();
    hub.setReady(a, true);
    expect(lastState(b).phase).toBe('lobby');
    hub.setReady(b, true);
    expect(lastState(a).phase).toBe('voting');
    expect(started).toEqual([]);

    expect(hub.setVote(a, 'table')).toBe('ok');
    expect(lastState(b).players[0]!.vote).toBe('table');
    expect(hub.setVote(b, 'table')).toBe('ok');
    expect(started).toEqual([[[1, 2], 'table']]);
    expect(lastState(a).phase).toBe('playing');
  });

  it('ends the vote on the sweep once time is up', () => {
    const { hub, a, b, started, tick } = setup({ voteMs: 500 });
    hub.setReady(a, true);
    hub.setReady(b, true);
    hub.setVote(a, 'duel');
    tick(400);
    hub.sweep();
    expect(started).toEqual([]);
    tick(200);
    hub.sweep();
    expect(started).toEqual([[[1, 2], 'duel']]);
  });

  it('refuses a vote from an unknown connection and reports no game for fixed rooms', () => {
    const hub = new LobbyHub({ games: [DUEL] });
    expect(hub.setVote(new FakeConn(), 'duel')).toBe('unknown_user');

    const started: Array<string | null> = [];
    const fixed = new LobbyHub({ limits: { min: 2, max: 2 }, onMatchStart: (_g, _p, gameId) => started.push(gameId) });
    const a = new FakeConn();
    const b = new FakeConn();
    fixed.connect(1, user(1), a);
    fixed.connect(1, user(2), b);
    fixed.setReady(a, true);
    fixed.setReady(b, true);
    expect(started).toEqual([null]);
  });
});
