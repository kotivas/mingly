// Durak ("подкидной дурак"), 2-6 players, 36 cards (6..A). Everyone empties their hand; the last
// player holding cards is the durak.
//
// Rules implemented:
// - Deal 6 each; the bottom card of the deck is the trump (public). With 6 players the deck is
//   used up by the deal, so the trump suit is the suit of the last dealt card.
// - The player with the lowest trump leads the first bout (seat 0 if nobody holds a trump).
// - A bout: the attacker leads one card or several of the same rank, the player to his left
//   defends. The defender beats each open card, in any order, with a higher card of the same suit
//   or with any trump (a trump only with a higher trump).
// - Every other player may throw in cards of ranks already on the table at any moment, also
//   while the defender is still answering, one or several at a time. Nobody has to wait for a turn.
// - At most 6 cards per bout (5 in the very first bout) and never more than the defender held
//   when the bout began. Beaten bout: cards are discarded and the defender attacks next. The
//   defender may instead take; then the attackers add more cards, the defender picks up
//   everything and the next player attacks.
// - After a bout hands are refilled to 6 (attackers first, defender last). Once the deck is
//   empty a player with no cards leaves the game; simultaneous exits share a place.
//
// How simultaneous play is organised
// - Only the leader acts while the table is empty. Afterwards every attacker who still holds
//   cards, has not passed and sees room on the table is active, plus the defender while a card
//   is open. `getTurn.active` lists all of them, also those without a matching card, so that it
//   does not tell who holds which ranks.
// - "Pass" means "I add nothing more". It lasts until the set of ranks on the table changes (a
//   new rank appears when the defender beats with it) or the defender takes. The bout closes
//   when everything is beaten (or the defender has taken) and nobody who could still add a card
//   is left, or at once when the table is full or the defender has no cards.
// - One deadline for the whole match, kept in the state: TURN_TIMEOUT_MS for the leader and for a
//   defender with open cards, the shorter THROW_WINDOW_MS while the attackers are adding cards.
//   Passing does not move it.
// - A timeout resolves everybody who is overdue in one go: attackers pass, the defender takes, a
//   leader plays his weakest card. Only the leader and the defender count towards
//   MAX_IDLE_TURNS: an attacker who does not want to throw in is not punished.
// - A player who surrenders or idles MAX_IDLE_TURNS times in a row leaves; his cards are
//   discarded. If he was the attacker or defender, the bout is cancelled (table discarded) and
//   the next player clockwise attacks.
//
// Two games share this module: classic Durak, and Transfer Durak ("переводной дурак"), which adds
// one move for the defender:
// - Transfer: while no card of the bout has been beaten, the defender may play a card of the rank
//   of the cards on the table. It joins the attack and the bout moves on to the next player: he
//   becomes the defender and the one who transferred becomes the attacker (the others may throw in
//   as usual). It is allowed only when the new defender holds enough cards for everything that
//   lies on the table, within the usual limit of 6 (5 in the first bout). A bout can be
//   transferred again and again, also back to the first attacker. Once the defender has beaten a
//   card or has said "take", transfers are over.

import type { GameContext, GameModule, PlayerId } from '../plugin.js';

/** Time for the leader and for a defender who has open cards. */
export const TURN_TIMEOUT_MS = 30_000;
/** Time the attackers get to add cards once everything is beaten or the defender has taken. */
export const THROW_WINDOW_MS = 10_000;
/** `onTimeout` ignores calls that arrive more than this long before the deadline (see there). */
const TIMEOUT_SLACK_MS = 1_000;
export const MAX_IDLE_TURNS = 2;
export const HAND_SIZE = 6;
export const BOUT_LIMIT = 6;
export const FIRST_BOUT_LIMIT = 5;
export const DECK_SIZE = 36;
const RANKS = 9; // 6, 7, 8, 9, 10, J, Q, K, A

/** A card is suit * 9 + rank; suits are ♠ ♥ ♦ ♣ (0..3), ranks 0 (six) .. 8 (ace). */
export const suitOf = (card: number): number => Math.floor(card / RANKS);
export const rankOf = (card: number): number => card % RANKS;

export type Phase = 'lead' | 'fight' | 'finished';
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
  passed: boolean[]; // attackers who have said they add nothing more (see the header)
  taking: boolean; // the defender has given up and the attackers are adding cards
  cap: number; // most cards that may lie on the table in this bout
  table: Pair[];
  phase: Phase; // lead: the table is empty and the leader acts; fight: everybody acts
  previous: PreviousBout | null;
  deadline: number | null;
}

export type Action =
  | { type: 'attack'; cards: number[] } // lead or throw in
  | { type: 'defend'; card: number; target: number } // target = index of the open card in `table`
  | { type: 'take' }
  | { type: 'pass' }
  | { type: 'transfer'; card: number }; // Transfer Durak only: pass the attack on to the next player

/** What the viewer may do right now; computed by the server so that the client holds no rules. */
export interface Moves {
  /** Cards that may be played (together with `max` and `sameRank`), or null when defending. */
  attack: { cards: number[]; max: number; sameRank: boolean } | null;
  /** For every open card on the table the hand cards that beat it (empty unless defending). */
  defend: { target: number; cards: number[] }[];
  /** Hand cards the defender may transfer the attack with (always empty in classic Durak). */
  transfer: number[];
  take: boolean;
  pass: boolean;
}

export interface SeatView {
  id: PlayerId;
  count: number;
  status: SeatStatus;
  place: number | null;
  /** An attacker who has said he adds nothing more. */
  passed: boolean;
}

export interface View {
  phase: Phase;
  you: PlayerId | null;
  seats: SeatView[];
  hand: number[] | null;
  /** What the viewer may do right now (null when he is not among the active players). */
  moves: Moves | null;
  table: Pair[];
  trump: number;
  trumpCard: number | null;
  deckCount: number;
  discardCount: number;
  attacker: PlayerId | null;
  defender: PlayerId | null;
  /** Everybody who may act right now; the same list for every viewer. */
  active: PlayerId[];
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

/**
 * Cards of the defender's hand that may pass the attack on. While nothing is beaten every card on
 * the table has the same rank; the new defender must be able to answer all of them.
 */
function transferCards(s: State, seat: number): number[] {
  if (s.phase !== 'fight' || s.taking || seat !== s.defender) return [];
  const first = s.table[0];
  if (!first || s.table.some((p) => p.d !== null || rankOf(p.a) !== rankOf(first.a))) return [];
  const next = nextIn(s, seat);
  if (next < 0) return [];
  const limit = Math.min(s.bout === 1 ? FIRST_BOUT_LIMIT : BOUT_LIMIT, handOf(s, next).length);
  if (s.table.length + 1 > limit) return [];
  return handOf(s, seat).filter((c) => rankOf(c) === rankOf(first.a));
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

function playingSeats(s: State): number[] {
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

/** Seats that may attack in this bout, clockwise from the leader. */
function attackersFrom(s: State): number[] {
  const n = s.players.length;
  const list: number[] = [];
  for (let k = 0; k < n; k++) {
    const i = (s.attacker + k) % n;
    if (i !== s.defender && s.status[i] === 'in') list.push(i);
  }
  return list;
}

const room = (s: State): number => Math.max(0, s.cap - s.table.length);

/** An attacker who is still in the round of adding cards: he has cards, room and has not passed. */
function mayAdd(s: State, seat: number): boolean {
  return s.phase === 'fight' && !s.passed[seat] && handOf(s, seat).length > 0 && room(s) > 0;
}

/**
 * Everybody who may act now. Deliberately not narrowed to attackers who hold a matching card,
 * which would give away their hands; `settle` closes the bout without waiting for those who
 * cannot add anything. The attackers come first and the defender last, so that a timeout lets
 * the attackers pass before the defender takes.
 */
function actors(s: State): number[] {
  if (s.phase === 'finished') return [];
  if (s.phase === 'lead') return [s.attacker];
  const list = attackersFrom(s).filter((i) => mayAdd(s, i));
  if (!s.taking && openCards(s).length > 0) list.push(s.defender);
  return list;
}

function rankMask(s: State): number {
  let mask = 0;
  for (const r of tableRanks(s)) mask |= 1 << r;
  return mask;
}

/** The attackers are adding cards: everything is beaten or the defender has taken. */
function inWindow(s: State): boolean {
  return s.phase === 'fight' && (s.taking || openCards(s).length === 0);
}

// --- Flow (these mutate the private copy made by the caller) -----------------------------------

function beginBout(s: State, attacker: number): void {
  s.attacker = attacker;
  s.defender = nextIn(s, attacker);
  s.table = [];
  s.passed = s.players.map(() => false);
  s.taking = false;
  s.phase = 'lead';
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
  s.taking = false;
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
  const left = playingSeats(s);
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

/**
 * Called after every change. Closes the bout when nothing more can happen: with open cards the
 * defender is awaited; otherwise the bout closes as soon as nobody who holds a card that fits
 * (and has not passed) is left, the table is full or the defender has no cards.
 */
function settle(s: State): void {
  if (s.phase !== 'fight') return;
  const someoneCanAdd = attackersFrom(s).some((i) => mayAdd(s, i) && legalThrows(s, i).length > 0);
  if (s.taking) {
    if (!someoneCanAdd) endBout(s, 'taken');
    return;
  }
  if (openCards(s).length > 0) return;
  if (handOf(s, s.defender).length === 0 || !someoneCanAdd) endBout(s, 'beaten');
}

function lead(s: State, seat: number, cards: number[]): void {
  const hand = handOf(s, seat);
  for (const c of cards) {
    hand.splice(hand.indexOf(c), 1);
    s.table.push({ a: c, d: null });
  }
  s.phase = 'fight';
}

function startTaking(s: State): void {
  s.taking = true;
  s.passed = s.players.map(() => false);
  settle(s);
}

function removeSeat(s: State, seat: number): void {
  if (s.status[seat] !== 'in') return;
  s.status[seat] = 'left';
  s.leaveOrder.push(seat);
  s.discard += handOf(s, seat).length;
  s.hands[seat] = [];
  if (playingSeats(s).length <= 1) {
    finish(s);
    return;
  }
  if (seat === s.defender || seat === s.attacker) {
    endBout(s, 'cancelled', seat);
    return;
  }
  settle(s); // an attacker who was still expected to add cards is gone
}

/** The weakest card to lead with: lowest non-trump, else lowest trump. */
function weakestCard(hand: number[], trump: number): number {
  const key = (c: number) => (suitOf(c) === trump ? 100 : 0) + rankOf(c);
  return hand.reduce((best, c) => (key(c) < key(best) ? c : best));
}

/**
 * Everybody who is overdue is resolved in one go: attackers pass, the defender takes, a leader
 * plays his weakest card. Only the leader and the defender count towards MAX_IDLE_TURNS.
 */
function resolveTimeouts(s: State): void {
  const bout = s.bout;
  for (const seat of actors(s)) {
    // The bout moved on (it closed, or somebody was removed): the new actors are not overdue.
    if (s.phase === 'finished' || s.bout !== bout) return;
    if (!actors(s).includes(seat)) continue;
    if (s.phase === 'lead' || seat === s.defender) {
      const idle = (s.idle[seat] ?? 0) + 1;
      s.idle[seat] = idle;
      if (idle >= MAX_IDLE_TURNS) {
        removeSeat(s, seat);
        continue;
      }
    }
    if (s.phase === 'lead') lead(s, seat, [weakestCard(handOf(s, seat), s.trump)]);
    else if (seat === s.defender) startTaking(s);
    else {
      s.passed[seat] = true;
      settle(s);
    }
  }
}

/** Sets the match deadline; `keep` leaves it where it is (a pass does not give anybody more time). */
function seal(s: State, ctx: GameContext, keep = false): State {
  if (s.phase === 'finished') s.deadline = null;
  else if (!keep) s.deadline = ctx.now + (inWindow(s) ? THROW_WINDOW_MS : TURN_TIMEOUT_MS);
  return s;
}

// --- Module -------------------------------------------------------------------------------

export interface Variant {
  id: string;
  title: string;
  /** Transfer Durak: the defender may pass the attack on. */
  transfer: boolean;
}

const createDurak = (variant: Variant): GameModule<State, Action, View> => ({
  manifest: {
    id: variant.id,
    title: variant.title,
    minPlayers: 2,
    maxPlayers: 6,
    ratingWeight: 0.7,
    turnTimeoutMs: TURN_TIMEOUT_MS,
    availability: 'public',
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
      passed: seating.map(() => false),
      taking: false,
      cap: 0,
      table: [],
      phase: 'lead',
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
    if (r.type === 'transfer' && variant.transfer && isCard(r.card)) return { type: 'transfer', card: r.card };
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
    if (seat < 0) return { ok: false, error: 'not_your_turn' };
    if (!actors(state).includes(seat)) {
      // Two attackers can fill the table at the same moment: tell the slower one why, not "not your turn".
      const outOfRoom =
        action.type === 'attack' && state.phase === 'fight' && seat !== state.defender && state.status[seat] === 'in' && !state.passed[seat] && room(state) === 0;
      return { ok: false, error: outOfRoom ? 'table_full' : 'not_your_turn' };
    }

    const s = structuredClone(state);
    const defending = seat === s.defender;
    if (action.type === 'take') {
      if (!defending) return { ok: false, error: 'wrong_phase' };
      startTaking(s);
    } else if (action.type === 'transfer') {
      if (!variant.transfer || !defending) return { ok: false, error: 'wrong_phase' };
      const hand = handOf(s, seat);
      if (!hand.includes(action.card)) return { ok: false, error: 'not_in_hand' };
      if (!transferCards(s, seat).includes(action.card)) return { ok: false, error: 'cannot_transfer' };
      hand.splice(hand.indexOf(action.card), 1);
      s.table.push({ a: action.card, d: null });
      // The attack moves on: the one who transferred now attacks, the next player defends.
      s.attacker = seat;
      s.defender = nextIn(s, seat);
      s.cap = Math.min(s.bout === 1 ? FIRST_BOUT_LIMIT : BOUT_LIMIT, handOf(s, s.defender).length);
      s.passed = s.players.map(() => false);
    } else if (action.type === 'defend') {
      if (!defending) return { ok: false, error: 'wrong_phase' };
      const open = s.table[action.target];
      if (!open || open.d !== null) return { ok: false, error: 'bad_target' };
      const hand = handOf(s, seat);
      const held = hand.indexOf(action.card);
      if (held < 0) return { ok: false, error: 'not_in_hand' };
      if (!beats(open.a, action.card, s.trump)) return { ok: false, error: 'cannot_beat' };
      const before = rankMask(s);
      hand.splice(held, 1);
      open.d = action.card;
      // A new rank on the table gives the attackers something new to add: earlier passes lapse.
      if (rankMask(s) !== before) s.passed = s.players.map(() => false);
      settle(s);
    } else if (action.type === 'pass') {
      if (defending) return { ok: false, error: 'wrong_phase' };
      if (s.phase === 'lead') return { ok: false, error: 'must_attack' };
      s.passed[seat] = true;
      settle(s);
    } else {
      if (defending) return { ok: false, error: 'wrong_phase' };
      const hand = handOf(s, seat);
      const cards = action.cards;
      if (cards.some((c) => !hand.includes(c))) return { ok: false, error: 'not_in_hand' };
      if (s.table.length + cards.length > s.cap) return { ok: false, error: 'table_full' };
      if (s.phase === 'lead') {
        // A lead is one card or several of one rank.
        if (cards.some((c) => rankOf(c) !== rankOf(cards[0] ?? 0))) return { ok: false, error: 'mixed_ranks' };
        lead(s, seat, cards);
      } else {
        const ranks = tableRanks(s);
        if (cards.some((c) => !ranks.has(rankOf(c)))) return { ok: false, error: 'rank_not_on_table' };
        for (const c of cards) {
          hand.splice(hand.indexOf(c), 1);
          s.table.push({ a: c, d: null });
        }
        settle(s);
      }
    }
    s.idle[seat] = 0;
    // A pass changes nothing the others are waiting for, so it does not restart the clock.
    const keep = action.type === 'pass' && s.phase === 'fight' && s.bout === state.bout;
    return { ok: true, state: seal(s, ctx, keep) };
  },

  onTimeout(state, playerId, ctx) {
    if (state.phase === 'finished') return state;
    // The runner calls this once for every active player with the result of the previous call.
    // The first call resolves everybody who is overdue and sets a fresh deadline, so the later
    // calls of the same round find the deadline in the future and leave the state alone;
    // otherwise they would hit the players of the next bout. A little slack covers a timer that
    // fires a moment before its deadline.
    if (state.deadline !== null && state.deadline - ctx.now > TIMEOUT_SLACK_MS) return state;
    const seat = state.players.indexOf(playerId);
    if (seat < 0 || !actors(state).includes(seat)) return state;
    const s = structuredClone(state);
    resolveTimeouts(s);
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

  // Went out of cards or left: out of the bouts, watching the others.
  isSpectating(state, playerId) {
    const seat = state.players.indexOf(playerId);
    return seat >= 0 && state.status[seat] !== 'in';
  },

  getTurn(state) {
    if (state.phase === 'finished') return { active: [], deadline: null };
    return { active: actors(state).map((i) => idOf(state, i)), deadline: state.deadline };
  },

  getView(state, viewer) {
    const s = state;
    const seat = viewer === null ? -1 : s.players.indexOf(viewer);
    const live = s.phase !== 'finished';
    const id = (i: number): PlayerId => idOf(s, i);

    let moves: View['moves'] = null;
    if (live && seat >= 0 && actors(s).includes(seat)) {
      if (seat === s.defender) {
        moves = { attack: null, defend: defenseOptions(s, seat), transfer: transferCards(s, seat), take: true, pass: false };
      } else {
        moves = {
          attack: { cards: legalThrows(s, seat), max: room(s), sameRank: s.phase === 'lead' },
          defend: [],
          transfer: [],
          take: false,
          pass: s.phase === 'fight',
        };
      }
    }

    const prev = s.previous;
    return {
      phase: s.phase,
      you: seat >= 0 ? id(seat) : null,
      seats: s.players.map((p, i) => ({
        id: p,
        count: handOf(s, i).length,
        status: at(s.status, i),
        place: at(s.place, i),
        passed: s.phase === 'fight' && at(s.passed, i),
      })),
      hand: seat >= 0 ? handOf(s, seat).slice() : null,
      moves,
      table: s.table.map((p) => ({ a: p.a, d: p.d })),
      trump: s.trump,
      trumpCard: s.deck[0] ?? null,
      deckCount: s.deck.length,
      discardCount: s.discard,
      attacker: live ? id(s.attacker) : null,
      defender: live ? id(s.defender) : null,
      active: actors(s).map(id),
      taking: s.taking,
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
    const remaining = playingSeats(s);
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
});

export const durak = createDurak({ id: 'durak', title: 'Durak', transfer: false });
/** Durak with the "перевод": a defender who has beaten nothing yet may pass the attack on. */
export const durakTransfer = createDurak({ id: 'durak-transfer', title: 'Transfer Durak', transfer: true });
