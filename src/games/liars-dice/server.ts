/**
 * Liar's Dice.
 *
 * Every player starts with five dice. In each round everybody rolls under a cup, so each sees only
 * their own dice. Players then take turns: either raise the bid, a claim about how many dice of one
 * face there are on the whole table, or call the previous bidder a liar. After a call all dice are
 * shown: if there are at least as many as bid, the caller loses a die, otherwise the bidder does.
 * The player who lost the die opens the next round; a player without dice is out. The last one left wins.
 *
 * A raise has a higher quantity, or the same quantity and a higher face. Faces are not wild and there
 * is no exact call. A player who leaves while others remain ends the round: the rest roll again.
 */

import type { GameContext, GameModule, PlayerId } from '../plugin.js';
import { at as seatAt, isIntIn } from '../util.js';

export const START_DICE = 5;
const MAX_PLAYERS = 6;
export const FACES = 6;
export const TURN_TIMEOUT_MS = 30_000;
/** A player who lets this many turns in a row time out is treated as having left. */
export const MAX_IDLE_TURNS = 2;

export interface Bid {
  qty: number;
  face: number;
}

interface Seat {
  id: PlayerId;
  /** The dice under the cup; empty once the player is out of the match. */
  dice: number[];
  /** Consecutive turns that timed out. */
  idle: number;
  left: boolean;
}

/** What was on the table when a round ended in a call; sent to everybody. */
export interface Reveal {
  round: number;
  bidder: PlayerId;
  caller: PlayerId;
  qty: number;
  face: number;
  /** How many dice showed the bid's face. */
  count: number;
  /** Who lost a die. */
  loser: PlayerId;
  dice: Record<PlayerId, number[]>;
}

export interface State {
  seats: Seat[];
  /** 1-based number of the round being played. */
  round: number;
  /** Index of the seat that must act, or -1. */
  turn: number;
  bid: (Bid & { seat: number }) | null;
  /** Seats that dropped out of the match (no dice, or left), in that order. */
  out: number[];
  previous: Reveal | null;
  phase: 'playing' | 'finished';
  deadline: number | null;
}

export type Action = { type: 'bid'; qty: number; face: number } | { type: 'call' };

export interface SeatView {
  id: PlayerId;
  dice: number;
  out: boolean;
  left: boolean;
}

export interface View {
  phase: State['phase'];
  round: number;
  seats: SeatView[];
  /** `null` for a spectator, also for a player who is out. */
  you: PlayerId | null;
  yourDice: number[];
  turn: PlayerId | null;
  bid: { by: PlayerId; qty: number; face: number } | null;
  /** All dice still in play: the highest quantity that may be bid. */
  total: number;
  previous: Reveal | null;
  winner: PlayerId | null;
}

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

const at = <T>(items: readonly T[], i: number): T => seatAt(items, i, 'liars-dice');

const inPlay = (seat: Seat): boolean => seat.dice.length > 0;

function totalDice(state: State): number {
  return state.seats.reduce((sum, s) => sum + s.dice.length, 0);
}

/** The next seat after `from` that is still in the match, or -1. */
function nextInPlay(state: State, from: number): number {
  const n = state.seats.length;
  for (let step = 1; step <= n; step++) {
    const i = (from + step) % n;
    if (inPlay(at(state.seats, i))) return i;
  }
  return -1;
}

/** Whether `next` is a legal bid after `prev` (or an opening bid) with `total` dice on the table. */
export function isValidBid(prev: Bid | null, next: Bid, total: number): boolean {
  if (!isIntIn(next.face, 1, FACES) || !isIntIn(next.qty, 1, total)) return false;
  return prev === null || next.qty > prev.qty || (next.qty === prev.qty && next.face > prev.face);
}

/** The smallest bid that beats `prev`, or null when there is none (the only move left is a call). */
export function lowestRaise(prev: Bid | null, total: number): Bid | null {
  const bid = prev === null ? { qty: 1, face: 1 } : prev.face < FACES ? { qty: prev.qty, face: prev.face + 1 } : { qty: prev.qty + 1, face: 1 };
  return isValidBid(prev, bid, total) ? bid : null;
}

// ---------------------------------------------------------------------------
// Flow. These helpers mutate a private copy of the state.
// ---------------------------------------------------------------------------

function startRound(state: State, ctx: GameContext, starter: number): void {
  state.round++;
  for (const seat of state.seats) seat.dice = seat.dice.map(() => ctx.rng.int(FACES) + 1);
  state.bid = null;
  state.turn = starter;
  state.deadline = ctx.now + TURN_TIMEOUT_MS;
}

function finish(state: State): void {
  state.phase = 'finished';
  state.turn = -1;
  state.deadline = null;
}

/** The bidder's claim is checked against every die on the table. */
function call(state: State, caller: number, ctx: GameContext): void {
  const bid = state.bid;
  if (!bid) throw new Error('No bid to call');
  const all = Object.fromEntries(state.seats.filter(inPlay).map((s) => [s.id, [...s.dice]]));
  const count = state.seats.reduce((sum, s) => sum + s.dice.filter((d) => d === bid.face).length, 0);
  const loserSeat = count >= bid.qty ? caller : bid.seat;
  const loser = at(state.seats, loserSeat);

  state.previous = {
    round: state.round,
    bidder: at(state.seats, bid.seat).id,
    caller: at(state.seats, caller).id,
    qty: bid.qty,
    face: bid.face,
    count,
    loser: loser.id,
    dice: all,
  };
  loser.dice.pop();
  if (!inPlay(loser)) state.out.push(loserSeat);

  if (state.seats.filter(inPlay).length <= 1) return finish(state);
  startRound(state, ctx, inPlay(loser) ? loserSeat : nextInPlay(state, loserSeat));
}

function raise(state: State, seat: number, bid: Bid, ctx: GameContext): void {
  state.bid = { seat, qty: bid.qty, face: bid.face };
  state.turn = nextInPlay(state, seat);
  state.deadline = ctx.now + TURN_TIMEOUT_MS;
}

/** A player leaves for good. The round cannot go on with a bid that may rest on their dice: roll again. */
function leave(state: State, seat: number, ctx: GameContext): void {
  const s = at(state.seats, seat);
  s.left = true;
  s.dice = [];
  state.out.push(seat);
  if (state.seats.filter(inPlay).length <= 1) return finish(state);
  startRound(state, ctx, nextInPlay(state, seat));
}

function placements(state: State): Array<{ playerId: PlayerId; place: number }> {
  const n = state.seats.length;
  const placeOf = new Map<number, number>();
  state.out.forEach((seat, k) => placeOf.set(seat, n - k));
  return state.seats.map((s, i) => ({ playerId: s.id, place: placeOf.get(i) ?? 1 }));
}

// ---------------------------------------------------------------------------
// Module
// ---------------------------------------------------------------------------

export const liarsDice: GameModule<State, Action, View> = {
  manifest: {
    id: 'liars-dice',
    title: "Liar's Dice",
    minPlayers: 2,
    maxPlayers: MAX_PLAYERS,
    ratingWeight: 0.7,
    turnTimeoutMs: TURN_TIMEOUT_MS,
    hasHiddenInfo: true,
    availability: 'public',
  },

  init(players, ctx) {
    const state: State = {
      seats: ctx.rng.shuffle(players).map((id) => ({ id, dice: Array<number>(START_DICE).fill(0), idle: 0, left: false })),
      round: 0,
      turn: -1,
      bid: null,
      out: [],
      previous: null,
      phase: 'playing',
      deadline: null,
    };
    startRound(state, ctx, 0);
    return state;
  },

  parseAction(raw) {
    if (typeof raw !== 'object' || raw === null) return null;
    const { type, qty, face } = raw as Record<string, unknown>;
    if (type === 'call') return { type: 'call' };
    if (type === 'bid' && isIntIn(qty, 1, START_DICE * MAX_PLAYERS) && isIntIn(face, 1, FACES)) return { type: 'bid', qty, face };
    return null;
  },

  applyAction(state, playerId, action, ctx) {
    if (state.phase !== 'playing') return { ok: false, error: 'match_finished' };
    const index = state.seats.findIndex((s) => s.id === playerId);
    if (index === -1 || index !== state.turn) return { ok: false, error: 'not_your_turn' };

    if (action.type === 'call') {
      if (!state.bid) return { ok: false, error: 'no_bid' };
      const next = structuredClone(state);
      at(next.seats, index).idle = 0;
      call(next, index, ctx);
      return { ok: true, state: next };
    }

    if (!isValidBid(state.bid, action, totalDice(state))) return { ok: false, error: 'bad_bid' };
    const next = structuredClone(state);
    at(next.seats, index).idle = 0;
    raise(next, index, action, ctx);
    return { ok: true, state: next };
  },

  // A player who lets the clock run out makes the smallest possible raise (or calls when there is none);
  // two such turns in a row count as leaving.
  onTimeout(state, playerId, ctx) {
    if (state.phase !== 'playing') return state;
    const index = state.seats.findIndex((s) => s.id === playerId);
    if (index === -1 || index !== state.turn) return state;

    const next = structuredClone(state);
    const seat = at(next.seats, index);
    seat.idle += 1;
    if (seat.idle >= MAX_IDLE_TURNS) {
      leave(next, index, ctx);
      return next;
    }
    const bid = lowestRaise(next.bid, totalDice(next));
    if (bid) raise(next, index, bid, ctx);
    else call(next, index, ctx);
    return next;
  },

  onPlayerLeave(state, playerId, ctx) {
    if (state.phase !== 'playing') return state;
    const index = state.seats.findIndex((s) => s.id === playerId);
    if (index === -1 || !inPlay(at(state.seats, index))) return state;
    const next = structuredClone(state);
    leave(next, index, ctx);
    return next;
  },

  // Out of dice or gone: no more turns, and the dice of the others stay hidden from them too.
  isSpectating(state, playerId) {
    const seat = state.seats.find((s) => s.id === playerId);
    return seat !== undefined && !inPlay(seat);
  },

  getTurn(state) {
    if (state.phase !== 'playing' || state.turn === -1) return { active: [], deadline: null };
    return { active: [at(state.seats, state.turn).id], deadline: state.deadline };
  },

  getView(state, viewer) {
    const me = viewer === null ? undefined : state.seats.find((s) => s.id === viewer);
    const mine = me && inPlay(me) ? me : undefined;
    return {
      phase: state.phase,
      round: state.round,
      seats: state.seats.map((s) => ({ id: s.id, dice: s.dice.length, out: !inPlay(s), left: s.left })),
      you: mine?.id ?? null,
      yourDice: mine ? [...mine.dice] : [],
      turn: state.phase === 'playing' && state.turn !== -1 ? at(state.seats, state.turn).id : null,
      bid: state.bid && { by: at(state.seats, state.bid.seat).id, qty: state.bid.qty, face: state.bid.face },
      total: totalDice(state),
      previous: state.previous,
      winner: state.phase === 'finished' ? (state.seats.find(inPlay)?.id ?? null) : null,
    };
  },

  getOutcome(state) {
    if (state.phase !== 'finished') return null;
    return {
      placements: placements(state),
      stats: Object.fromEntries(state.seats.map((s) => [s.id, { diceLeft: s.dice.length }])),
    };
  },
};
