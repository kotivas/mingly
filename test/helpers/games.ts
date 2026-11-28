import type { AnyGameModule, GameModule, PlayerId } from '../../src/games/plugin.js';
import type { GameOption } from '../../src/lobby/room.js';

/** A room's only game: it starts as soon as enough players are ready, without a vote. */
export const soloGame = (id = 'solo', min = 2, max = 2): GameOption => ({ id, title: id, min, max });

/**
 * Test games that exercise what tic-tac-toe does not:
 * simultaneous turns, hidden information, more than two players, and misbehaving modules.
 */

// ---------------------------------------------------------------------------
// NumberDuel: everyone secretly picks 1..10 at the same time; the highest wins.
// ---------------------------------------------------------------------------

export const NUMBER_DUEL_TIMEOUT_MS = 30_000;

interface DuelState {
  players: PlayerId[];
  picks: Record<PlayerId, number | null>;
  /** Order used to break ties in the log; comes from the seeded RNG. */
  order: PlayerId[];
  deadline: number | null;
  done: boolean;
}

type DuelAction = { type: 'pick'; n: number };

interface DuelView {
  picks: Record<PlayerId, number | 'hidden' | null>;
  done: boolean;
}

function settle(state: DuelState): DuelState {
  const done = state.players.every((p) => state.picks[p] !== null);
  return { ...state, done, deadline: done ? null : state.deadline };
}

export const numberDuel: GameModule<DuelState, DuelAction, DuelView> = {
  manifest: {
    id: 'numberduel',
    title: 'Number Duel',
    minPlayers: 2,
    maxPlayers: 3,
    ratingWeight: 1,
    turnTimeoutMs: NUMBER_DUEL_TIMEOUT_MS,
    hasHiddenInfo: true,
    availability: 'public',
  },

  init(players, ctx) {
    return {
      players: [...players],
      picks: Object.fromEntries(players.map((p) => [p, null])),
      order: ctx.rng.shuffle(players),
      deadline: ctx.now + NUMBER_DUEL_TIMEOUT_MS,
      done: false,
    };
  },

  parseAction(raw) {
    if (typeof raw !== 'object' || raw === null) return null;
    const { type, n } = raw as Record<string, unknown>;
    if (type !== 'pick' || typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 10) {
      return null;
    }
    return { type: 'pick', n };
  },

  applyAction(state, playerId, action) {
    if (state.done) return { ok: false, error: 'match_finished' };
    if (!state.players.includes(playerId)) return { ok: false, error: 'not_a_player' };
    if (state.picks[playerId] !== null) return { ok: false, error: 'already_picked' };
    return { ok: true, state: settle({ ...state, picks: { ...state.picks, [playerId]: action.n } }) };
  },

  onTimeout(state, playerId) {
    if (state.picks[playerId] !== null) return state;
    return settle({ ...state, picks: { ...state.picks, [playerId]: 0 } });
  },

  onPlayerLeave(state, playerId) {
    if (state.picks[playerId] === -1) return state;
    return settle({ ...state, picks: { ...state.picks, [playerId]: -1 } });
  },

  getTurn(state) {
    if (state.done) return { active: [], deadline: null };
    return {
      active: state.players.filter((p) => state.picks[p] === null),
      deadline: state.deadline,
    };
  },

  getView(state, viewer) {
    const picks: DuelView['picks'] = {};
    for (const p of state.players) {
      const v = state.picks[p]!;
      picks[p] = state.done || p === viewer ? v : v === null ? null : 'hidden';
    }
    return { picks, done: state.done };
  },

  getOutcome(state) {
    if (!state.done) return null;
    const scores = [...new Set(state.players.map((p) => state.picks[p]!))].sort((a, b) => b - a);
    return {
      placements: state.players.map((playerId) => ({
        playerId,
        place: scores.indexOf(state.picks[playerId]!) + 1,
      })),
      stats: Object.fromEntries(state.players.map((p) => [p, { pick: state.picks[p]! }])),
    };
  },
};

// ---------------------------------------------------------------------------
// Misbehaving games, built by overriding one method of a well-behaved base.
// ---------------------------------------------------------------------------

export function brokenGame(id: string, override: Partial<GameModule<any, any, any>>): AnyGameModule {
  return {
    ...numberDuel,
    ...override,
    manifest: { ...numberDuel.manifest, id },
  } as AnyGameModule;
}
