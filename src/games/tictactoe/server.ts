/**
 * Reference implementation of the plugin contract.
 * Intentionally trivial: its job is to validate the interface, not to be a product.
 */

import type { GameModule, PlayerId } from '../plugin.js';

type Mark = 'X' | 'O';

interface State {
  players: [PlayerId, PlayerId];
  /** Index into `players`, or null for an empty cell. */
  board: (0 | 1 | null)[];
  next: 0 | 1;
  status: 'playing' | 'won' | 'draw';
  winner: PlayerId | null;
  deadline: number | null;
}

type Action = { type: 'place'; cell: number };

interface View {
  board: (Mark | null)[];
  yourMark: Mark | null;
  nextPlayer: PlayerId | null;
  status: State['status'];
  winner: PlayerId | null;
}

export const TURN_TIMEOUT_MS = 60_000;

const LINES: readonly (readonly [number, number, number])[] = [
  [0, 1, 2], [3, 4, 5], [6, 7, 8],
  [0, 3, 6], [1, 4, 7], [2, 5, 8],
  [0, 4, 8], [2, 4, 6],
];

function hasLine(board: State['board'], who: 0 | 1): boolean {
  return LINES.some(([a, b, c]) => board[a] === who && board[b] === who && board[c] === who);
}

function forfeit(state: State, loser: PlayerId): State {
  if (state.status !== 'playing') return state;
  const winner = state.players.find((p) => p !== loser) ?? null;
  return { ...state, status: 'won', winner, deadline: null };
}

export const tictactoe: GameModule<State, Action, View> = {
  manifest: {
    id: 'tictactoe',
    title: 'Tic-Tac-Toe',
    minPlayers: 2,
    maxPlayers: 2,
    ratingWeight: 0.5,
    turnTimeoutMs: TURN_TIMEOUT_MS,
    availability: 'public',
    hasHiddenInfo: false,
  },

  init(players, ctx) {
    // Randomize who goes first.
    const [a, b] = ctx.rng.shuffle(players);
    return {
      players: [a as PlayerId, b as PlayerId],
      board: Array<0 | 1 | null>(9).fill(null),
      next: 0,
      status: 'playing',
      winner: null,
      deadline: ctx.now + TURN_TIMEOUT_MS,
    };
  },

  parseAction(raw) {
    if (typeof raw !== 'object' || raw === null) return null;
    const { type, cell } = raw as Record<string, unknown>;
    if (type !== 'place') return null;
    if (typeof cell !== 'number' || !Number.isInteger(cell) || cell < 0 || cell > 8) return null;
    return { type: 'place', cell };
  },

  applyAction(state, playerId, action, ctx) {
    if (state.status !== 'playing') return { ok: false, error: 'match_finished' };
    if (state.players[state.next] !== playerId) return { ok: false, error: 'not_your_turn' };
    if (state.board[action.cell] !== null) return { ok: false, error: 'cell_taken' };

    const board = state.board.slice();
    board[action.cell] = state.next;

    if (hasLine(board, state.next)) {
      return {
        ok: true,
        state: { ...state, board, status: 'won', winner: playerId, deadline: null },
        events: [{ type: 'win', playerId }],
      };
    }

    if (board.every((c) => c !== null)) {
      return { ok: true, state: { ...state, board, status: 'draw', deadline: null } };
    }

    return {
      ok: true,
      state: {
        ...state,
        board,
        next: state.next === 0 ? 1 : 0,
        deadline: ctx.now + TURN_TIMEOUT_MS,
      },
    };
  },

  // A timeout in a 2-player game is a forfeit.
  onTimeout: (state, playerId) => forfeit(state, playerId),
  onPlayerLeave: (state, playerId) => forfeit(state, playerId),

  getTurn(state) {
    if (state.status !== 'playing') return { active: [], deadline: null };
    return { active: [state.players[state.next]], deadline: state.deadline };
  },

  getView(state, viewer) {
    const marks: Mark[] = ['X', 'O'];
    const idx = viewer === null ? -1 : state.players.indexOf(viewer);
    return {
      board: state.board.map((c) => (c === null ? null : marks[c]!)),
      yourMark: idx === -1 ? null : marks[idx]!,
      nextPlayer: state.status === 'playing' ? state.players[state.next] : null,
      status: state.status,
      winner: state.winner,
    };
  },

  getOutcome(state) {
    if (state.status === 'playing') return null;
    if (state.status === 'draw') {
      return { placements: state.players.map((playerId) => ({ playerId, place: 1 })) };
    }
    return {
      placements: state.players.map((playerId) => ({
        playerId,
        place: playerId === state.winner ? 1 : 2,
      })),
    };
  },
};
