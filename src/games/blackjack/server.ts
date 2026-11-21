/**
 * Multiplayer blackjack against the dealer.
 *
 * A match is a fixed number of rounds. Every player starts with the same chips and bets a fixed
 * amount each round; the final ranking is by chips. Players act one after another in seat order.
 *
 * Simplifications: no splitting, no insurance, no surrender. The dealer stands on every 17.
 * Each round uses a freshly shuffled two-deck shoe, which cannot run out with six players.
 */

import type { GameContext, GameModule, PlayerId } from '../plugin.js';

export const ROUNDS = 5;
export const START_CHIPS = 100;
export const BET = 10;
export const TURN_TIMEOUT_MS = 30_000;
/** A player who lets this many turns in a row time out is treated as having left. */
export const MAX_IDLE_TURNS = 2;

/** A card is a number 0..51: rank = n % 13 + 1 (1 = ace, 11..13 = J, Q, K), suit = floor(n / 13). */
export type Card = number;

export type SeatStatus = 'playing' | 'stood' | 'bust' | 'blackjack' | 'out' | 'left';
export type RoundResult = 'win' | 'lose' | 'push' | 'blackjack';

interface Seat {
  id: PlayerId;
  chips: number;
  /** Chips at stake in the current round; 0 when not dealt in. */
  bet: number;
  hand: Card[];
  status: SeatStatus;
  /** Consecutive turns that timed out. */
  idle: number;
}

interface RoundSummary {
  dealer: Card[];
  seats: Array<{ id: PlayerId; hand: Card[]; result: RoundResult; delta: number }>;
}

export interface State {
  seats: Seat[];
  dealer: Card[];
  /** Cards still to be drawn this round. Never sent to clients. */
  shoe: Card[];
  /** Rounds already played. */
  round: number;
  totalRounds: number;
  phase: 'playing' | 'finished';
  /** Index of the seat that must act, or -1. */
  turn: number;
  deadline: number | null;
  /** True once the dealer's hole card may be shown. */
  revealed: boolean;
  previous: RoundSummary | null;
}

export type Action = { type: 'hit' } | { type: 'stand' } | { type: 'double' };

export interface SeatView {
  id: PlayerId;
  chips: number;
  bet: number;
  hand: Card[];
  total: number | null;
  status: SeatStatus;
}

export interface View {
  phase: State['phase'];
  /** 1-based number of the round being played (or the last one when finished). */
  round: number;
  totalRounds: number;
  seats: SeatView[];
  /** `null` marks the hidden hole card. */
  dealer: Array<Card | null>;
  dealerTotal: number | null;
  turn: PlayerId | null;
  you: PlayerId | null;
  previous: {
    dealer: Card[];
    dealerTotal: number;
    seats: Array<{ id: PlayerId; hand: Card[]; total: number; result: RoundResult; delta: number }>;
  } | null;
}

// ---------------------------------------------------------------------------
// Cards
// ---------------------------------------------------------------------------

function cardValue(card: Card): number {
  const rank = (card % 13) + 1;
  return rank === 1 ? 11 : Math.min(rank, 10);
}

/** Best total of a hand: aces count as 11 while that does not bust. */
export function handTotal(hand: readonly Card[]): number {
  let total = 0;
  let aces = 0;
  for (const card of hand) {
    total += cardValue(card);
    if (card % 13 === 0) aces++;
  }
  while (total > 21 && aces > 0) {
    total -= 10;
    aces--;
  }
  return total;
}

export function isBlackjack(hand: readonly Card[]): boolean {
  return hand.length === 2 && handTotal(hand) === 21;
}

function newShoe(ctx: GameContext): Card[] {
  const cards: Card[] = [];
  for (let deck = 0; deck < 2; deck++) for (let c = 0; c < 52; c++) cards.push(c);
  return ctx.rng.shuffle(cards);
}

function draw(state: State): Card {
  const card = state.shoe.pop();
  if (card === undefined) throw new Error('Shoe is empty');
  return card;
}

// ---------------------------------------------------------------------------
// Round flow. These helpers mutate a private copy of the state.
// ---------------------------------------------------------------------------

function finish(state: State): void {
  state.phase = 'finished';
  state.turn = -1;
  state.deadline = null;
  state.revealed = true;
}

/** Seats that can be dealt into the next round. */
function canPlay(seat: Seat): boolean {
  return seat.status !== 'left' && seat.chips > 0;
}

/** Deal rounds until one needs a player decision or the match is over. */
function beginRound(state: State, ctx: GameContext): void {
  while (state.phase === 'playing') {
    const candidates = state.seats.filter(canPlay);
    if (state.round >= state.totalRounds || candidates.length < 2) {
      finish(state);
      return;
    }

    state.shoe = newShoe(ctx);
    state.dealer = [];
    state.revealed = false;
    for (const seat of state.seats) {
      seat.hand = [];
      seat.bet = 0;
      if (seat.status !== 'left') seat.status = canPlay(seat) ? 'playing' : 'out';
    }
    for (let pass = 0; pass < 2; pass++) {
      for (const seat of state.seats) if (seat.status === 'playing') seat.hand.push(draw(state));
      state.dealer.push(draw(state));
    }
    for (const seat of state.seats) {
      if (seat.status !== 'playing') continue;
      seat.bet = Math.min(BET, seat.chips);
      if (isBlackjack(seat.hand)) seat.status = 'blackjack';
    }

    const first = state.seats.findIndex((s) => s.status === 'playing');
    if (first !== -1 && !isBlackjack(state.dealer)) {
      state.turn = first;
      state.deadline = ctx.now + TURN_TIMEOUT_MS;
      return;
    }
    settle(state);
  }
}

/** Move to the next player who has to act, or finish the round. */
function advance(state: State, ctx: GameContext): void {
  const next = state.seats.findIndex((s, i) => i > state.turn && s.status === 'playing');
  if (next !== -1) {
    state.turn = next;
    state.deadline = ctx.now + TURN_TIMEOUT_MS;
    return;
  }
  settle(state);
  beginRound(state, ctx);
}

/** Play the dealer's hand if needed, pay everybody and record the round. */
function settle(state: State): void {
  const dealerNatural = isBlackjack(state.dealer);
  if (!dealerNatural && state.seats.some((s) => s.status === 'stood')) {
    while (handTotal(state.dealer) < 17) state.dealer.push(draw(state));
  }
  state.revealed = true;
  const dealerTotal = handTotal(state.dealer);

  const summary: RoundSummary = { dealer: [...state.dealer], seats: [] };
  for (const seat of state.seats) {
    if (seat.bet === 0 || seat.status === 'out' || seat.status === 'left') continue;
    // Players who never got to act (dealer blackjack) are done as well.
    if (seat.status === 'playing') seat.status = 'stood';

    let result: RoundResult;
    let delta: number;
    if (seat.status === 'bust') {
      result = 'lose';
      delta = -seat.bet;
    } else if (seat.status === 'blackjack') {
      result = dealerNatural ? 'push' : 'blackjack';
      delta = dealerNatural ? 0 : Math.floor((seat.bet * 3) / 2);
    } else if (dealerNatural) {
      // A player who had not acted yet loses to a dealer blackjack.
      result = 'lose';
      delta = -seat.bet;
    } else {
      const total = handTotal(seat.hand);
      if (dealerTotal > 21 || total > dealerTotal) {
        result = 'win';
        delta = seat.bet;
      } else if (total === dealerTotal) {
        result = 'push';
        delta = 0;
      } else {
        result = 'lose';
        delta = -seat.bet;
      }
    }
    seat.chips += delta;
    summary.seats.push({ id: seat.id, hand: [...seat.hand], result, delta });
  }
  state.previous = summary;
  state.round += 1;
  state.turn = -1;
  state.deadline = null;
}

function seatIndex(state: State, playerId: PlayerId): number {
  return state.seats.findIndex((s) => s.id === playerId);
}

/** Remove a player from the match: the stake of the current round is lost. */
function leave(state: State, index: number, ctx: GameContext): void {
  const seat = state.seats[index]!;
  const wasTurn = state.turn === index;
  seat.chips = Math.max(0, seat.chips - seat.bet);
  seat.bet = 0;
  seat.status = 'left';

  if (state.seats.filter((s) => s.status !== 'left').length < 2) {
    finish(state);
    return;
  }
  if (wasTurn) advance(state, ctx);
}

// ---------------------------------------------------------------------------
// Ranking
// ---------------------------------------------------------------------------

function placements(state: State): Array<{ playerId: PlayerId; place: number }> {
  const better = (a: Seat, b: Seat): boolean => {
    const aLeft = a.status === 'left';
    const bLeft = b.status === 'left';
    if (aLeft !== bLeft) return !aLeft;
    return a.chips > b.chips;
  };
  return state.seats.map((seat) => ({
    playerId: seat.id,
    place: 1 + state.seats.filter((other) => better(other, seat)).length,
  }));
}

// ---------------------------------------------------------------------------
// Module
// ---------------------------------------------------------------------------

export const blackjack: GameModule<State, Action, View> = {
  manifest: {
    id: 'blackjack',
    title: 'Blackjack',
    minPlayers: 2,
    maxPlayers: 6,
    // Short and luck-heavy, so a match moves ratings less than a duel of skill.
    ratingWeight: 0.4,
    turnTimeoutMs: TURN_TIMEOUT_MS,
    availability: 'public',
    hasHiddenInfo: true,
  },

  init(players, ctx) {
    const order = ctx.rng.shuffle(players);
    const state: State = {
      seats: order.map((id) => ({ id, chips: START_CHIPS, bet: 0, hand: [], status: 'out', idle: 0 })),
      dealer: [],
      shoe: [],
      round: 0,
      totalRounds: ROUNDS,
      phase: 'playing',
      turn: -1,
      deadline: null,
      revealed: false,
      previous: null,
    };
    beginRound(state, ctx);
    return state;
  },

  parseAction(raw) {
    if (typeof raw !== 'object' || raw === null) return null;
    const { type } = raw as Record<string, unknown>;
    if (type === 'hit' || type === 'stand' || type === 'double') return { type };
    return null;
  },

  applyAction(state, playerId, action, ctx) {
    if (state.phase !== 'playing') return { ok: false, error: 'match_finished' };
    const index = seatIndex(state, playerId);
    if (index === -1 || index !== state.turn) return { ok: false, error: 'not_your_turn' };

    const next = structuredClone(state);
    const seat = next.seats[index]!;
    seat.idle = 0;

    if (action.type === 'stand') {
      seat.status = 'stood';
      advance(next, ctx);
      return { ok: true, state: next };
    }

    if (action.type === 'double') {
      if (seat.hand.length !== 2 || seat.chips < seat.bet * 2) return { ok: false, error: 'cannot_double' };
      seat.bet *= 2;
      seat.hand.push(draw(next));
      seat.status = handTotal(seat.hand) > 21 ? 'bust' : 'stood';
      advance(next, ctx);
      return { ok: true, state: next };
    }

    seat.hand.push(draw(next));
    const total = handTotal(seat.hand);
    if (total > 21) {
      seat.status = 'bust';
      advance(next, ctx);
    } else if (total === 21) {
      // Nothing useful can follow 21.
      seat.status = 'stood';
      advance(next, ctx);
    } else {
      next.deadline = ctx.now + TURN_TIMEOUT_MS;
    }
    return { ok: true, state: next };
  },

  onTimeout(state, playerId, ctx) {
    if (state.phase !== 'playing') return state;
    const index = seatIndex(state, playerId);
    if (index === -1 || index !== state.turn) return state;

    const next = structuredClone(state);
    const seat = next.seats[index]!;
    seat.idle += 1;
    if (seat.idle >= MAX_IDLE_TURNS) {
      leave(next, index, ctx);
    } else {
      seat.status = 'stood';
      advance(next, ctx);
    }
    return next;
  },

  onPlayerLeave(state, playerId, ctx) {
    if (state.phase !== 'playing') return state;
    const index = seatIndex(state, playerId);
    if (index === -1 || state.seats[index]!.status === 'left') return state;

    const next = structuredClone(state);
    leave(next, index, ctx);
    return next;
  },

  // Left the match or lost all chips: no more rounds for this player, they watch the others.
  isSpectating(state, playerId) {
    const seat = state.seats.find((s) => s.id === playerId);
    return seat !== undefined && (seat.status === 'left' || seat.chips <= 0);
  },

  getTurn(state) {
    if (state.phase !== 'playing' || state.turn === -1) return { active: [], deadline: null };
    return { active: [state.seats[state.turn]!.id], deadline: state.deadline };
  },

  getView(state, viewer) {
    const hideHole = !state.revealed && state.dealer.length > 1;
    const dealer: Array<Card | null> = state.dealer.map((card, i) => (hideHole && i > 0 ? null : card));
    const previous = state.previous;
    return {
      phase: state.phase,
      round: state.phase === 'finished' ? state.round : state.round + 1,
      totalRounds: state.totalRounds,
      seats: state.seats.map((s) => ({
        id: s.id,
        chips: s.chips,
        bet: s.bet,
        hand: s.hand,
        total: s.hand.length > 0 ? handTotal(s.hand) : null,
        status: s.status,
      })),
      dealer,
      dealerTotal: state.dealer.length === 0 ? null : handTotal(dealer.filter((c): c is Card => c !== null)),
      turn: state.phase === 'playing' && state.turn !== -1 ? state.seats[state.turn]!.id : null,
      you: viewer,
      previous: previous && {
        dealer: previous.dealer,
        dealerTotal: handTotal(previous.dealer),
        seats: previous.seats.map((s) => ({ ...s, total: handTotal(s.hand) })),
      },
    };
  },

  getOutcome(state) {
    if (state.phase !== 'finished') return null;
    return {
      placements: placements(state),
      stats: Object.fromEntries(state.seats.map((s) => [s.id, { chips: s.chips }])),
    };
  },
};
