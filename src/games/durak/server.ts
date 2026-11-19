// Durak ("подкидной дурак"), 2-6 players, 36 cards (6..A). Everyone empties their hand; the last
// player holding cards is the durak.
//
// Rules implemented:
// - Deal 6 each; the bottom card of the deck is the trump (public). With 6 players the deck is
//   used up by the deal, so the trump suit is the suit of the last dealt card.
// - The player with the lowest trump leads the first bout (seat 0 if nobody holds a trump).
// - A bout: the attacker leads one card or several of the same rank, the player to his left
//   defends. The defender beats each open card, in any order, with a higher card of the same suit
//   or with any trump (a trump only with a higher trump). Other players may throw in cards of
//   ranks already on the table, again one or several at a time.
// - At most 6 cards per bout (5 in the very first bout) and never more than the defender held
//   when the bout began. Beaten bout: cards are discarded and the defender attacks next. The
//   defender may instead take; then the attackers throw in more cards, the defender picks up
//   everything and the next player attacks.
// - After a bout hands are refilled to 6 (attackers first, defender last). Once the deck is
//   empty a player with no cards leaves the game; simultaneous exits share a place.
//
// Simplifications (so that exactly one player acts at a time):
// - No "переводной" transfers.
// - Throwing in is turn by turn, not at any moment: after the cards are beaten the right to add
//   cards goes round the attackers starting with the one who led, and each plays or passes.
// - A player who has no legal throw-in is skipped automatically instead of having to pass.
// - A player who surrenders or times out MAX_IDLE_TURNS times in a row leaves; his cards are
//   discarded. If he was the attacker or defender, the bout is cancelled (table discarded) and
//   the next player clockwise attacks.

import type { GameContext, GameModule, PlayerId } from '../plugin.js';

export const TURN_TIMEOUT_MS = 30_000;
export const MAX_IDLE_TURNS = 2;
export const HAND_SIZE = 6;
export const BOUT_LIMIT = 6;
export const FIRST_BOUT_LIMIT = 5;
export const DECK_SIZE = 36;
const RANKS = 9; // 6, 7, 8, 9, 10, J, Q, K, A

/** A card is suit * 9 + rank; suits are ♠ ♥ ♦ ♣ (0..3), ranks 0 (six) .. 8 (ace). */
export const suitOf = (card: number): number => Math.floor(card / RANKS);
export const rankOf = (card: number): number => card % RANKS;

export type Phase = 'attack' | 'defend' | 'throw' | 'finished';
export type SeatStatus = 'in' | 'out' | 'left';
export type BoutEnd = 'beaten' | 'taken' | 'cancelled';

export interface Pair { a: number; d: number | null }

interface PreviousBout {
  bout: number;
  table: Pair[];
  end: BoutEnd;
  attacker: number;
  defender: number;
}

export interface State {
  players: PlayerId[]; // seating order, clockwise = increasing index
  hands: number[][];
  deck: number[]; // drawn from the end; deck[0] is the public trump card
  trump: number; // trump suit
  discard: number; // number of discarded cards (the cards themselves never matter)
  status: SeatStatus[];
  place: (number | null)[]; // place of players who went out
  leaveOrder: number[]; // seats in the order they left
  durak: number | null; // the last player holding cards, set only when the match ended on cards (not on a forfeit)
  idle: number[]; // consecutive timeouts per seat
  bout: number; // 1-based
  attacker: number; // the player who leads this bout
  defender: number;
  thrower: number; // the attacker whose turn it is (attack / throw phases)
  passed: boolean[]; // who is done adding cards in the current round
  cap: number; // most cards that may lie on the table in this bout
  table: Pair[];
  phase: Phase;
  previous: PreviousBout | null;
  deadline: number | null;
}

export type Action =
  | { type: 'attack'; cards: number[] } // lead or throw in
  | { type: 'defend'; card: number; target: number } // target = index of the open card in `table`
  | { type: 'take' }
  | { type: 'pass' };

/** What the viewer may do right now; computed by the server so that the client holds no rules. */
export interface Moves {
  /** Cards that may be played (together with `max` and `sameRank`), or null when defending. */
  attack: { cards: number[]; max: number; sameRank: boolean } | null;
  /** For every open card on the table the hand cards that beat it (empty unless defending). */
  defend: { target: number; cards: number[] }[];
  take: boolean;
  pass: boolean;
}

export interface SeatView {
  id: PlayerId;
  count: number;
  status: SeatStatus;
  place: number | null;
}

export interface View {
  phase: Phase;
  you: PlayerId | null;
  seats: SeatView[];
  hand: number[] | null;
  /** What the viewer may do right now (null when it is not his move). */
  moves: Moves | null;
  table: Pair[];
  trump: number;
  trumpCard: number | null;
  deckCount: number;
  discardCount: number;
  attacker: PlayerId | null;
  defender: PlayerId | null;
  turn: PlayerId | null;
  /** The defender has given up and the attackers are adding cards. */
  taking: boolean;
  bout: number;
  durak: PlayerId | null;
  previous: { bout: number; table: Pair[]; end: BoutEnd; attacker: PlayerId; defender: PlayerId } | null;
}

// --- Rules ------------------------------------------------------------------------------

const isCard = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < DECK_SIZE;

export function beats(attack: number, defense: number, trump: number): boolean {
  if (suitOf(attack) === suitOf(defense)) return rankOf(defense) > rankOf(attack);
  return suitOf(defense) === trump;
}

function tableRanks(s: State): Set<number> {
  const ranks = new Set<number>();
  for (const p of s.table) {
    ranks.add(rankOf(p.a));
    if (p.d !== null) ranks.add(rankOf(p.d));
  }
  return ranks;
}

function legalThrows(s: State, seat: number): number[] {
  if (s.table.length >= s.cap) return [];
  if (s.table.length === 0) return handOf(s, seat).slice();
  const ranks = tableRanks(s);
  return handOf(s, seat).filter((c) => ranks.has(rankOf(c)));
}

function openCards(s: State): number[] {
  const open: number[] = [];
  s.table.forEach((p, i) => {
    if (p.d === null) open.push(i);
  });
  return open;
}

function defenseOptions(s: State, seat: number): { target: number; cards: number[] }[] {
  const hand = handOf(s, seat);
  return openCards(s).map((target) => {
    const attack = at(s.table, target).a;
    return { target, cards: hand.filter((c) => beats(attack, c, s.trump)) };
  });
}

// --- Seats ------------------------------------------------------------------------------

// Seats are always valid indexes. Under noUncheckedIndexedAccess these helpers turn "possibly
// undefined" into one explicit invariant check instead of `!` all over the code.
function at<T>(items: readonly T[], i: number): T {
  const item = items[i];
  if (item === undefined) throw new Error(`durak: no seat ${i}`);
  return item;
}

const handOf = (s: State, seat: number): number[] => at(s.hands, seat);
const idOf = (s: State, seat: number): PlayerId => at(s.players, seat);

function activeSeats(s: State): number[] {
  return s.players.map((_, i) => i).filter((i) => s.status[i] === 'in');
}

/** The next seat clockwise after `from` that is still in the game, or -1. */
function nextIn(s: State, from: number): number {
  const n = s.players.length;
  for (let k = 1; k < n; k++) {
    const i = (from + k) % n;
    if (s.status[i] === 'in') return i;
  }
  return -1;
}

/** Who has to act now (only meaningful while the match is on). */
function actor(s: State): number {
  return s.phase === 'defend' ? s.defender : s.thrower;
}

/** First attacker from `start` (inclusive, clockwise) who can and still wants to add a card. */
function pickThrower(s: State, start: number): number {
  const n = s.players.length;
  for (let k = 0; k < n; k++) {
    const i = (start + k) % n;
    if (i === s.defender || s.status[i] !== 'in' || s.passed[i]) continue;
    if (handOf(s, i).length === 0) continue;
    // With an empty table the attacker must lead; afterwards players without a matching card are skipped.
    if (s.table.length > 0 && legalThrows(s, i).length === 0) continue;
    return i;
  }
  return -1;
}

// --- Flow (these mutate the private copy made by the caller) -----------------------------------

function beginBout(s: State, attacker: number): void {
  s.attacker = attacker;
  s.defender = nextIn(s, attacker);
  s.thrower = attacker;
  s.table = [];
  s.passed = s.players.map(() => false);
  s.phase = 'attack';
  s.cap = Math.min(s.bout === 1 ? FIRST_BOUT_LIMIT : BOUT_LIMIT, handOf(s, s.defender).length);
}

function refill(s: State): void {
  const n = s.players.length;
  const order: number[] = [];
  for (let k = 0; k < n; k++) {
    const i = (s.attacker + k) % n;
    if (i !== s.defender) order.push(i);
  }
  order.push(s.defender);
  for (const i of order) {
    if (s.status[i] !== 'in') continue;
    const hand = handOf(s, i);
    while (hand.length < HAND_SIZE && s.deck.length > 0) hand.push(s.deck.pop() as number);
  }
}

/** Once the deck is gone, players without cards are out; those who go out together share a place. */
function markOuts(s: State): void {
  if (s.deck.length > 0) return;
  const place = s.place.filter((p) => p !== null).length + 1;
  s.players.forEach((_, i) => {
    if (s.status[i] === 'in' && handOf(s, i).length === 0) {
      s.status[i] = 'out';
      s.place[i] = place;
    }
  });
}

function finish(s: State): void {
  for (const p of s.table) s.discard += p.d === null ? 1 : 2; // a forfeit can end the match mid-bout
  s.phase = 'finished';
  s.table = [];
  s.deadline = null;
}

/** Closes the bout: moves the table cards, refills, finds the next attacker or ends the match. */
function endBout(s: State, kind: BoutEnd, from?: number): void {
  const { attacker, defender } = s;
  s.previous = { bout: s.bout, table: s.table.map((p) => ({ a: p.a, d: p.d })), end: kind, attacker, defender };
  if (kind === 'taken') {
    const taker = handOf(s, defender);
    for (const p of s.table) {
      taker.push(p.a);
      if (p.d !== null) taker.push(p.d);
    }
  } else {
    for (const p of s.table) s.discard += p.d === null ? 1 : 2;
  }
  s.table = [];
  refill(s);
  markOuts(s);
  const left = activeSeats(s);
  if (left.length <= 1) {
    s.durak = left[0] ?? null;
    finish(s);
    return;
  }
  let next: number;
  if (kind === 'cancelled') next = nextIn(s, from ?? attacker);
  else if (kind === 'taken') next = nextIn(s, defender);
  else next = s.status[defender] === 'in' ? defender : nextIn(s, defender);
  s.bout += 1;
  beginBout(s, next);
}

function lead(s: State, seat: number, card: number): void {
  const hand = handOf(s, seat);
  hand.splice(hand.indexOf(card), 1);
  s.table.push({ a: card, d: null });
  s.phase = 'defend';
}

function afterDefense(s: State): void {
  s.passed = s.players.map(() => false);
  if (handOf(s, s.defender).length === 0 || s.table.length >= s.cap) {
    endBout(s, 'beaten');
    return;
  }
  const t = pickThrower(s, s.attacker);
  if (t < 0) endBout(s, 'beaten');
  else {
    s.phase = 'attack';
    s.thrower = t;
  }
}

function startTaking(s: State): void {
  s.phase = 'throw';
  s.passed = s.players.map(() => false);
  const t = s.table.length >= s.cap ? -1 : pickThrower(s, s.attacker);
  if (t < 0) endBout(s, 'taken');
  else s.thrower = t;
}

function afterThrowIn(s: State): void {
  const t = s.table.length >= s.cap ? -1 : pickThrower(s, s.thrower);
  if (t < 0) endBout(s, 'taken');
  else s.thrower = t;
}

function passTurn(s: State): void {
  s.passed[s.thrower] = true;
  const t = pickThrower(s, s.thrower);
  if (t >= 0) s.thrower = t;
  else endBout(s, s.phase === 'throw' ? 'taken' : 'beaten');
}

function removeSeat(s: State, seat: number): void {
  if (s.status[seat] !== 'in') return;
  s.status[seat] = 'left';
  s.leaveOrder.push(seat);
  s.discard += handOf(s, seat).length;
  s.hands[seat] = [];
  if (activeSeats(s).length <= 1) {
    finish(s);
    return;
  }
  if (seat === s.defender || seat === s.attacker) {
    endBout(s, 'cancelled', seat);
    return;
  }
  if ((s.phase === 'attack' || s.phase === 'throw') && seat === s.thrower) {
    const t = pickThrower(s, s.thrower);
    if (t >= 0) s.thrower = t;
    else endBout(s, s.phase === 'throw' ? 'taken' : 'beaten');
  }
}

/** The weakest card to lead with: lowest non-trump, else lowest trump. */
function weakestCard(hand: number[], trump: number): number {
  const key = (c: number) => (suitOf(c) === trump ? 100 : 0) + rankOf(c);
  return hand.reduce((best, c) => (key(c) < key(best) ? c : best));
}

function seal(s: State, ctx: GameContext): State {
  s.deadline = s.phase === 'finished' ? null : ctx.now + TURN_TIMEOUT_MS;
  return s;
}

// --- Module -------------------------------------------------------------------------------

export const durak: GameModule<State, Action, View> = {
  manifest: {
    id: 'durak',
    title: 'Durak',
    minPlayers: 2,
    maxPlayers: 6,
    ratingWeight: 0.7,
    turnTimeoutMs: TURN_TIMEOUT_MS,
    hasHiddenInfo: true,
  },

  init(players, ctx) {
    const n = players.length;
    const seating = ctx.rng.shuffle(players);
    const deck = ctx.rng.shuffle(Array.from({ length: DECK_SIZE }, (_, i) => i));
    const hands: number[][] = seating.map(() => []);
    let lastDealt = -1;
    for (let r = 0; r < HAND_SIZE; r++) {
      for (let i = 0; i < n; i++) {
        lastDealt = deck.pop() as number;
        hands[i]?.push(lastDealt);
      }
    }
    // With 6 players nothing is left, so the last dealt card names the trump.
    const trump = suitOf(deck[0] ?? lastDealt);

    let first = 0;
    let lowest = RANKS;
    hands.forEach((hand, i) => {
      for (const c of hand) {
        if (suitOf(c) === trump && rankOf(c) < lowest) {
          lowest = rankOf(c);
          first = i;
        }
      }
    });

    const s: State = {
      players: seating,
      hands,
      deck,
      trump,
      discard: 0,
      status: seating.map(() => 'in'),
      place: seating.map(() => null),
      leaveOrder: [],
      durak: null,
      idle: seating.map(() => 0),
      bout: 1,
      attacker: first,
      defender: 0,
      thrower: first,
      passed: seating.map(() => false),
      cap: 0,
      table: [],
      phase: 'attack',
      previous: null,
      deadline: null,
    };
    beginBout(s, first);
    return seal(s, ctx);
  },

  parseAction(raw) {
    if (typeof raw !== 'object' || raw === null) return null;
    const r = raw as Record<string, unknown>;
    if (r.type === 'take') return { type: 'take' };
    if (r.type === 'pass') return { type: 'pass' };
    if (r.type === 'attack' && Array.isArray(r.cards)) {
      const cards: unknown[] = r.cards;
      const valid = cards.length >= 1 && cards.length <= BOUT_LIMIT && cards.every(isCard) && new Set(cards).size === cards.length;
      return valid ? { type: 'attack', cards: cards as number[] } : null;
    }
    if (r.type === 'defend' && isCard(r.card) && typeof r.target === 'number' && Number.isInteger(r.target) && r.target >= 0 && r.target < BOUT_LIMIT) {
      return { type: 'defend', card: r.card, target: r.target };
    }
    return null;
  },

  applyAction(state, playerId, action, ctx) {
    if (state.phase === 'finished') return { ok: false, error: 'match_finished' };
    const seat = state.players.indexOf(playerId);
    if (seat < 0 || seat !== actor(state)) return { ok: false, error: 'not_your_turn' };

    const s = structuredClone(state);
    if (action.type === 'take') {
      if (s.phase !== 'defend') return { ok: false, error: 'wrong_phase' };
      startTaking(s);
    } else if (action.type === 'pass') {
      if (s.phase === 'defend') return { ok: false, error: 'wrong_phase' };
      if (s.table.length === 0) return { ok: false, error: 'must_attack' };
      passTurn(s);
    } else if (action.type === 'defend') {
      if (s.phase !== 'defend') return { ok: false, error: 'wrong_phase' };
      const open = s.table[action.target];
      if (!open || open.d !== null) return { ok: false, error: 'bad_target' };
      const hand = handOf(s, seat);
      const held = hand.indexOf(action.card);
      if (held < 0) return { ok: false, error: 'not_in_hand' };
      if (!beats(open.a, action.card, s.trump)) return { ok: false, error: 'cannot_beat' };
      hand.splice(held, 1);
      open.d = action.card;
      if (openCards(s).length === 0) afterDefense(s);
    } else {
      if (s.phase === 'defend') return { ok: false, error: 'wrong_phase' };
      const hand = handOf(s, seat);
      const cards = action.cards;
      if (cards.some((c) => !hand.includes(c))) return { ok: false, error: 'not_in_hand' };
      if (s.table.length + cards.length > s.cap) return { ok: false, error: 'table_full' };
      if (s.table.length === 0) {
        // A lead is one card or several of one rank.
        if (cards.some((c) => rankOf(c) !== rankOf(cards[0] ?? 0))) return { ok: false, error: 'mixed_ranks' };
      } else {
        const ranks = tableRanks(s);
        if (cards.some((c) => !ranks.has(rankOf(c)))) return { ok: false, error: 'rank_not_on_table' };
      }
      for (const c of cards) {
        hand.splice(hand.indexOf(c), 1);
        s.table.push({ a: c, d: null });
      }
      if (s.phase === 'attack') s.phase = 'defend';
      else afterThrowIn(s);
    }
    s.idle[seat] = 0;
    return { ok: true, state: seal(s, ctx) };
  },

  onTimeout(state, playerId, ctx) {
    if (state.phase === 'finished') return state;
    const seat = state.players.indexOf(playerId);
    if (seat < 0 || seat !== actor(state)) return state;

    const s = structuredClone(state);
    const idle = (s.idle[seat] ?? 0) + 1;
    s.idle[seat] = idle;
    if (idle >= MAX_IDLE_TURNS) {
      removeSeat(s, seat);
    } else if (s.phase === 'defend') {
      startTaking(s);
    } else if (s.table.length === 0) {
      lead(s, seat, weakestCard(handOf(s, seat), s.trump));
    } else {
      passTurn(s);
    }
    return seal(s, ctx);
  },

  onPlayerLeave(state, playerId, ctx) {
    if (state.phase === 'finished') return state;
    const seat = state.players.indexOf(playerId);
    if (seat < 0 || state.status[seat] !== 'in') return state;
    const s = structuredClone(state);
    removeSeat(s, seat);
    return seal(s, ctx);
  },

  getTurn(state) {
    if (state.phase === 'finished') return { active: [], deadline: null };
    return { active: [idOf(state, actor(state))], deadline: state.deadline };
  },

  getView(state, viewer) {
    const s = state;
    const seat = viewer === null ? -1 : s.players.indexOf(viewer);
    const live = s.phase !== 'finished';
    const id = (i: number): PlayerId => idOf(s, i);

    let moves: View['moves'] = null;
    if (live && seat >= 0 && seat === actor(s)) {
      moves =
        s.phase === 'defend'
          ? { attack: null, defend: defenseOptions(s, seat), take: true, pass: false }
          : {
              attack: { cards: legalThrows(s, seat), max: s.cap - s.table.length, sameRank: s.table.length === 0 },
              defend: [],
              take: false,
              pass: s.table.length > 0,
            };
    }

    const prev = s.previous;
    return {
      phase: s.phase,
      you: seat >= 0 ? id(seat) : null,
      seats: s.players.map((p, i) => ({ id: p, count: handOf(s, i).length, status: at(s.status, i), place: at(s.place, i) })),
      hand: seat >= 0 ? handOf(s, seat).slice() : null,
      moves,
      table: s.table.map((p) => ({ a: p.a, d: p.d })),
      trump: s.trump,
      trumpCard: s.deck[0] ?? null,
      deckCount: s.deck.length,
      discardCount: s.discard,
      attacker: live ? id(s.attacker) : null,
      defender: live ? id(s.defender) : null,
      turn: live ? id(actor(s)) : null,
      taking: s.phase === 'throw',
      bout: s.bout,
      durak: s.durak !== null ? id(s.durak) : null,
      previous: prev
        ? { bout: prev.bout, table: prev.table.map((p) => ({ a: p.a, d: p.d })), end: prev.end, attacker: id(prev.attacker), defender: id(prev.defender) }
        : null,
    };
  },

  getOutcome(state) {
    if (state.phase !== 'finished') return null;
    const s = state;
    const placements: { playerId: PlayerId; place: number }[] = [];

    // Players who emptied their hand, in the order they went out.
    let count = 0;
    s.players.forEach((p, i) => {
      const place = s.place[i];
      if (s.status[i] === 'out' && place !== null && place !== undefined) {
        placements.push({ playerId: p, place });
        count += 1;
      }
    });
    // Whoever is still in the game (the durak, or the winner by forfeit) is behind them...
    const remaining = activeSeats(s);
    for (const i of remaining) {
      placements.push({ playerId: idOf(s, i), place: count + 1 });
    }
    count += remaining.length;
    // ...and the players who walked out are behind everybody, the last one to go ranks highest.
    for (let k = s.leaveOrder.length - 1; k >= 0; k--) {
      const i = s.leaveOrder[k];
      if (i === undefined) continue;
      count += 1;
      placements.push({ playerId: idOf(s, i), place: count });
    }

    const stats: Record<PlayerId, Record<string, number>> = {};
    s.players.forEach((p, i) => {
      stats[p] = { durak: s.durak === i ? 1 : 0, bouts: s.bout };
    });
    return { placements, stats };
  },
};
