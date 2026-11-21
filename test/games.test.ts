import { describe, expect, it } from 'vitest';
import { createDefaultRegistry } from '../src/games/index.js';
import { GameRegistry, type AnyGameModule, type GameContext } from '../src/games/plugin.js';
import { TURN_TIMEOUT_MS, tictactoe } from '../src/games/tictactoe/server.js';
import { createRng } from '../src/match/rng.js';

const ctx = (now = 1000, seed = 1): GameContext => ({ rng: createRng(seed), now });
const P1 = '1';
const P2 = '2';

/** Start a game and return the state plus who plays X (moves first) and who plays O. */
function newGame(seed = 1) {
  const state = tictactoe.init([P1, P2], ctx(1000, seed));
  const [x, o] = state.players;
  return { state, x, o };
}

/** Apply moves alternately, X first; throws if any move is rejected. */
function play(cells: number[], seed = 1) {
  let { state } = newGame(seed);
  for (const cell of cells) {
    const mover = state.players[state.next];
    const res = tictactoe.applyAction(state, mover, { type: 'place', cell }, ctx(2000));
    if (!res.ok) throw new Error(`move ${cell} rejected: ${res.error}`);
    state = res.state;
  }
  return state;
}

describe('GameRegistry', () => {
  const manifest = (over: Partial<AnyGameModule['manifest']> = {}) =>
    ({ manifest: { id: 'g', title: 'G', minPlayers: 2, maxPlayers: 4, ratingWeight: 1, turnTimeoutMs: null, hasHiddenInfo: false, availability: 'public', ...over } }) as AnyGameModule;

  it('registers, finds and requires games', () => {
    const r = new GameRegistry();
    const g = manifest();
    r.register(g);
    expect(r.get('g')).toBe(g);
    expect(r.require('g')).toBe(g);
    expect(r.get('nope')).toBeUndefined();
    expect(() => r.require('nope')).toThrow(/Unknown game/);
  });

  it('rejects duplicates and invalid manifests', () => {
    const r = new GameRegistry();
    r.register(manifest());
    expect(() => r.register(manifest())).toThrow(/already registered/);
    expect(() => r.register(manifest({ id: '' }))).toThrow();
    expect(() => r.register(manifest({ id: 'a', minPlayers: 0 }))).toThrow(/player range/);
    expect(() => r.register(manifest({ id: 'b', minPlayers: 3, maxPlayers: 2 }))).toThrow(/player range/);
    expect(() => r.register(manifest({ id: 'c', ratingWeight: 0 }))).toThrow(/rating weight/);
    expect(() => r.register(manifest({ id: 'd', ratingWeight: NaN }))).toThrow(/rating weight/);
  });

  it('lists games that fit a player count', () => {
    const r = new GameRegistry();
    r.register(manifest({ id: 'duel', minPlayers: 2, maxPlayers: 2 }));
    r.register(manifest({ id: 'party', minPlayers: 3, maxPlayers: 6 }));
    expect(r.listFor(2).map((g) => g.manifest.id)).toEqual(['duel']);
    expect(r.listFor(4).map((g) => g.manifest.id)).toEqual(['party']);
    expect(r.listFor(1)).toEqual([]);
    expect(r.listFor(7)).toEqual([]);
  });

  it('ships tic-tac-toe in the default registry', () => {
    expect(createDefaultRegistry().require('tictactoe')).toBe(tictactoe);
  });
});

describe('tictactoe', () => {
  it('starts with an empty board, a deadline and both players seated', () => {
    const { state, x, o } = newGame();
    expect(state.board).toEqual(Array(9).fill(null));
    expect(state.status).toBe('playing');
    expect(new Set([x, o])).toEqual(new Set([P1, P2]));
    expect(tictactoe.getTurn(state)).toEqual({ active: [x], deadline: 1000 + TURN_TIMEOUT_MS });
  });

  it('chooses the first player from the seeded RNG, deterministically', () => {
    const firsts = new Set<string>();
    for (let seed = 0; seed < 40; seed++) {
      const a = tictactoe.init([P1, P2], ctx(0, seed));
      const b = tictactoe.init([P1, P2], ctx(0, seed));
      expect(a.players).toEqual(b.players);
      firsts.add(a.players[0]);
    }
    expect(firsts).toEqual(new Set([P1, P2]));
  });

  it('parses only well-formed actions', () => {
    expect(tictactoe.parseAction({ type: 'place', cell: 4 })).toEqual({ type: 'place', cell: 4 });
    for (const bad of [null, undefined, 5, 'x', [], {}, { type: 'place' }, { type: 'place', cell: -1 }, { type: 'place', cell: 9 }, { type: 'place', cell: 1.5 }, { type: 'place', cell: '1' }, { type: 'move', cell: 1 }]) {
      expect(tictactoe.parseAction(bad)).toBeNull();
    }
  });

  it('extra fields in an action are dropped', () => {
    expect(tictactoe.parseAction({ type: 'place', cell: 2, evil: true })).toEqual({ type: 'place', cell: 2 });
  });

  it('enforces turn order, occupied cells and finished matches', () => {
    const { state, x, o } = newGame();
    expect(tictactoe.applyAction(state, o, { type: 'place', cell: 0 }, ctx())).toEqual({ ok: false, error: 'not_your_turn' });
    expect(tictactoe.applyAction(state, '999', { type: 'place', cell: 0 }, ctx())).toEqual({ ok: false, error: 'not_your_turn' });

    const after = tictactoe.applyAction(state, x, { type: 'place', cell: 0 }, ctx());
    expect(after.ok).toBe(true);
    if (!after.ok) return;
    expect(tictactoe.applyAction(after.state, o, { type: 'place', cell: 0 }, ctx())).toEqual({ ok: false, error: 'cell_taken' });

    const won = play([0, 3, 1, 4, 2]);
    expect(tictactoe.applyAction(won, won.players[1], { type: 'place', cell: 8 }, ctx())).toEqual({ ok: false, error: 'match_finished' });
  });

  it('does not mutate the previous state', () => {
    const { state, x } = newGame();
    const snapshot = JSON.stringify(state);
    tictactoe.applyAction(state, x, { type: 'place', cell: 4 }, ctx());
    expect(JSON.stringify(state)).toBe(snapshot);
  });

  it('refreshes the deadline after every move', () => {
    const { state, x } = newGame();
    const res = tictactoe.applyAction(state, x, { type: 'place', cell: 4 }, ctx(5000));
    expect(res.ok && res.state.deadline).toBe(5000 + TURN_TIMEOUT_MS);
  });

  // Each line is won by X (first mover) with O playing harmless cells elsewhere.
  const winningLines: Array<[string, number[]]> = [
    ['row 0', [0, 3, 1, 4, 2]],
    ['row 1', [3, 0, 4, 1, 5]],
    ['row 2', [6, 0, 7, 1, 8]],
    ['column 0', [0, 1, 3, 2, 6]],
    ['column 1', [1, 0, 4, 2, 7]],
    ['column 2', [2, 0, 5, 1, 8]],
    ['diagonal', [0, 1, 4, 2, 8]],
    ['anti-diagonal', [2, 0, 4, 1, 6]],
  ];
  it.each(winningLines)('detects a win on %s', (_name, cells) => {
    const state = play(cells);
    expect(state.status).toBe('won');
    expect(state.winner).toBe(state.players[0]);
    expect(tictactoe.getTurn(state)).toEqual({ active: [], deadline: null });
    const outcome = tictactoe.getOutcome(state)!;
    expect(outcome.placements).toEqual([
      { playerId: state.players[0], place: 1 },
      { playerId: state.players[1], place: 2 },
    ]);
  });

  it('lets the second player win too', () => {
    const state = play([0, 3, 1, 4, 8, 5]); // O completes the middle row
    expect(state.status).toBe('won');
    expect(state.winner).toBe(state.players[1]);
  });

  it('detects a draw with both players sharing first place', () => {
    const state = play([0, 1, 2, 4, 3, 5, 7, 6, 8]);
    expect(state.status).toBe('draw');
    expect(state.winner).toBeNull();
    const outcome = tictactoe.getOutcome(state)!;
    expect(outcome.placements.map((p) => p.place)).toEqual([1, 1]);
  });

  it('a win on the last free cell is a win, not a draw', () => {
    // X: 0 2 5 7 8 (column 2 completes on the 9th move), O: 1 3 4 6 (no line).
    const state = play([0, 1, 2, 3, 5, 4, 7, 6, 8]);
    expect(state.board.every((c) => c !== null)).toBe(true);
    expect(state.status).toBe('won');
    expect(state.winner).toBe(state.players[0]);
  });

  it('timeout and leaving are forfeits', () => {
    const { state, x, o } = newGame();
    for (const fn of [tictactoe.onTimeout, tictactoe.onPlayerLeave]) {
      const res = fn(state, x, ctx());
      expect(res.status).toBe('won');
      expect(res.winner).toBe(o);
      expect(tictactoe.getOutcome(res)!.placements.find((p) => p.playerId === x)!.place).toBe(2);
    }
  });

  it('forfeit after the match is over changes nothing', () => {
    const won = play([0, 3, 1, 4, 2]);
    expect(tictactoe.onTimeout(won, won.players[1], ctx())).toBe(won);
    expect(tictactoe.onPlayerLeave(won, won.players[0], ctx())).toBe(won);
  });

  it('getOutcome is null while playing', () => {
    expect(tictactoe.getOutcome(newGame().state)).toBeNull();
  });

  it('shows players their own mark and spectators none', () => {
    const { state, x, o } = newGame();
    expect(tictactoe.getView(state, x).yourMark).toBe('X');
    expect(tictactoe.getView(state, o).yourMark).toBe('O');
    expect(tictactoe.getView(state, null).yourMark).toBeNull();
    expect(tictactoe.getView(state, '404').yourMark).toBeNull();
    expect(tictactoe.getView(state, x).nextPlayer).toBe(x);
  });

  it('state survives a JSON round trip (it is stored as jsonb)', () => {
    const state = play([0, 3, 1]);
    expect(JSON.parse(JSON.stringify(state))).toEqual(state);
  });
});
