import { describe, expect, it } from 'vitest';
import { LobbyHub } from '../src/lobby/hub.js';
import { Room, type GameOption, type LobbyUser } from '../src/lobby/room.js';
import { FakeConn } from './helpers/runtime.js';
import { soloGame } from './helpers/games.js';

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

type Started = Array<{ gameId: string | null; voted: boolean }>;

function setup(games: GameOption[] = [DUEL, TABLE]) {
  const started: Started = [];
  const hub = new LobbyHub({
    games,
    random: () => 0,
    onMatchStart: (_g, _p, gameId, voted) => started.push({ gameId, voted }),
  });
  const conns = [1, 2].map((id) => {
    const c = new FakeConn();
    hub.connect(1, user(id), c);
    return c;
  });
  return { hub, started, conns: conns as [FakeConn, FakeConn] };
}

describe('LobbyHub: the chosen game', () => {
  it('tells the runner that the game came from a vote', () => {
    const { hub, started, conns } = setup();
    for (const c of conns) hub.setReady(c, true);
    expect(started).toEqual([]);
    hub.setVote(conns[0], 'table');
    hub.setVote(conns[1], 'table');
    expect(started).toEqual([{ gameId: 'table', voted: true }]);
  });

  it('also counts a vote that ran out of time', () => {
    let now = 0;
    const started: Started = [];
    const hub = new LobbyHub({
      games: [DUEL, TABLE],
      voteMs: 1000,
      random: () => 0,
      now: () => now,
      onMatchStart: (_g, _p, gameId, voted) => started.push({ gameId, voted }),
    });
    const a = new FakeConn();
    const b = new FakeConn();
    hub.connect(1, user(1), a);
    hub.connect(1, user(2), b);
    hub.setReady(a, true);
    hub.setReady(b, true);
    now = 1500;
    hub.sweep();
    expect(started).toEqual([{ gameId: 'duel', voted: true }]);
  });

  it('says it was not a vote when only one game fits', () => {
    const { hub, started, conns } = setup([TABLE, { id: 'big', title: 'Big', min: 4, max: 6 }]);
    for (const c of conns) hub.setReady(c, true);
    expect(started).toEqual([{ gameId: 'table', voted: false }]);
  });

  it('says it was not a vote when a lone game starts without one', () => {
    const started: Started = [];
    const hub = new LobbyHub({
      games: [soloGame()],
      onMatchStart: (_g, _p, gameId, voted) => started.push({ gameId, voted }),
    });
    for (const id of [1, 2]) {
      const c = new FakeConn();
      hub.connect(1, user(id), c);
      hub.setReady(c, true);
    }
    expect(started).toEqual([{ gameId: 'solo', voted: false }]);
  });

  it('puts the chosen game and the votes into the lobby state', () => {
    const { hub, conns } = setup();
    for (const c of conns) hub.setReady(c, true);
    hub.setVote(conns[0], 'duel');
    hub.setVote(conns[1], 'duel');
    expect(conns[0].lobby.phase).toBe('playing');
    expect(conns[0].lobby.match).toEqual({
      players: [1, 2],
      gameId: 'duel',
      votes: [
        { userId: 1, gameId: 'duel' },
        { userId: 2, gameId: 'duel' },
      ],
    });
  });

  it('leaves out players who did not vote and clears everything when the match ends', () => {
    let now = 0;
    const hub = new LobbyHub({ games: [DUEL, TABLE], voteMs: 1000, random: () => 0, now: () => now });
    const a = new FakeConn();
    const b = new FakeConn();
    hub.connect(1, user(1), a);
    hub.connect(1, user(2), b);
    hub.setReady(a, true);
    hub.setReady(b, true);
    hub.setVote(a, 'table');
    now = 1500;
    hub.sweep();
    expect(a.lobby.match.gameId).toBe('table');
    expect(a.lobby.match.votes).toEqual([{ userId: 1, gameId: 'table' }]);

    hub.endMatch(1);
    expect(a.lobby.match).toBeNull();
  });
});

describe('Room: the match in the snapshot', () => {
  it('has no game for a match restored after a restart', () => {
    const room = new Room([soloGame()]);
    room.restoreMatch([user(1), user(2)], 0);
    expect(room.snapshot().match).toEqual({ players: [1, 2], gameId: null, votes: [] });
  });

  it('is empty outside a match', () => {
    expect(new Room([DUEL, TABLE]).snapshot().match).toBeNull();
  });
});
