/**
 * Ultimo: an UNO-style shedding game for 2-6 players (original naming and art).
 *
 * Rules
 * - 108 cards: per colour one 0 and two each of 1-9, skip, reverse, +2; plus four wild and four wild +4.
 * - Everyone gets 7 cards. The starter card is the first number card of the shuffled deck,
 *   so the match never opens with an action.
 * - A card is playable if it has the current colour or the same value as the top card.
 *   Wild and wild +4 are always playable and name the new colour.
 * - Skip: the next player loses the turn. Reverse: flips direction (with 2 active players it acts as skip).
 *   +2 / +4: the next player draws 2 / 4 cards and loses the turn; penalties do not stack.
 * - With no playable card you must draw one card; you may also draw with a playable card in hand.
 *   Either way you may play the drawn card right away or pass.
 * - One match = one deal. A player who empties their hand is done and takes the next free place
 *   (the first one wins); the others play on until only one player still holds cards: that player
 *   is the loser and takes the next place (see PLAY_ON; without it the match ends at the first
 *   finisher and everybody else is ranked by points left in hand: digits = face value,
 *   skip/reverse/+2 = 20, wild/+4 = 50, equal points share a place). A finished player watches.
 * - 30 s per turn. A timeout draws a card (unless one was already drawn this turn) and passes the turn;
 *   MAX_IDLE_TURNS timeouts in a row make the player leave.
 * - A player who leaves puts their hand back into the deck. The last player standing is the loser
 *   (or the winner, if nobody has finished). Leavers rank below everyone else (the later you leave,
 *   the better the place).
 *
 * Simplifications
 * - The "last card" call is NOT implemented: there is no announcement and no penalty.
 * - Wild +4 is always legal (no "no card of the current colour" restriction).
 * - Drawing is allowed even when a card is playable (see ALLOW_VOLUNTARY_DRAW).
 * - The final card's +2 / +4 penalty still applies, so the victim's points include it.
 * - If both the deck and the discard pile are empty, "draw" simply passes the turn.
 *
 * Card encoding (a plain number, duplicates are identical):
 *   0..51  coloured: colour * 13 + kind, colour 0..3, kind 0 = "0", 1..9 digits, 10 skip, 11 reverse, 12 +2
 *   52     wild (choose colour)
 *   53     wild +4
 */
import type { ActionResult, GameContext, GameModule, PlayerId, Placement } from '../plugin.js';
import { isIntIn } from '../util.js';

export const TURN_TIMEOUT_MS = 30_000;
export const MAX_IDLE_TURNS = 2;
export const HAND_SIZE = 7;
/** When false, a player holding a playable card cannot draw. */
export const ALLOW_VOLUNTARY_DRAW = true;
/**
 * When true, a player who empties their hand takes the next place and the others play on until
 * one is left. When false, the match ends as soon as the first player empties their hand.
 */
export const PLAY_ON = true;

export const COLOR_COUNT = 4;
export const KINDS_PER_COLOR = 13;
export const KIND_SKIP = 10;
export const KIND_REVERSE = 11;
export const KIND_DRAW2 = 12;
export const WILD = 52;
export const WILD4 = 53;
export const CARD_CODES = 54;
export const DECK_SIZE = 108;
export const POINTS_ACTION = 20;
export const POINTS_WILD = 50;

export type Card = number;

export interface State {
  /** Seat order (shuffled in init); direction moves along this array. */
  players: PlayerId[];
  hands: Card[][];
  /** Draw pile, the top is the END of the array. */
  deck: Card[];
  /** Discard pile, the top is the END of the array. */
  discard: Card[];
  /** Current colour 0..3 (differs from the top card's colour after a wild). */
  color: number;
  dir: 1 | -1;
  /** Seat index of the player to move. */
  turn: number;
  /** Card drawn this turn; only it may be played, otherwise pass. */
  drawn: Card | null;
  /** Consecutive timeouts per seat. */
  idle: number[];
  /** Seat indices of players who left, in leaving order. */
  left: number[];
  /** Seat indices of players who emptied their hand, in finishing order (the first one wins). */
  done: number[];
  status: 'playing' | 'finished';
  winner: number | null;
  deadline: number | null;
}

export type Action =
  | { type: 'play'; card: Card; color?: number }
  | { type: 'draw' }
  | { type: 'pass' };

export interface View {
  phase: 'playing' | 'finished';
  /** Seat order; every per-seat array below is aligned with it. */
  players: PlayerId[];
  you: PlayerId | null;
  counts: number[];
  /** Who has left the match. */
  out: boolean[];
  /**
   * Places already settled: those who emptied their hand take 1, 2, ...; once the match is over
   * everybody who stayed has one. Null while undecided and for players who left.
   */
  places: Array<number | null>;
  /** The viewer's own hand; empty for spectators and for other players. */
  hand: Card[];
  /** Distinct cards the viewer may play right now (only on their own turn). */
  playable: Card[];
  canDraw: boolean;
  canPass: boolean;
  top: Card;
  color: number;
  dir: 1 | -1;
  deckSize: number;
  discardSize: number;
  turn: PlayerId | null;
  /** Someone has drawn this turn (public); the card itself is only in `drawn` for its owner. */
  hasDrawn: boolean;
  drawn: Card | null;
  winner: PlayerId | null;
  /** Points left in each hand, only after the match ends. */
  scores: number[] | null;
}

// ---------------------------------------------------------------- pure rules

export const cardColor = (card: Card): number => (card < WILD ? Math.floor(card / KINDS_PER_COLOR) : -1);
export const cardKind = (card: Card): number => (card < WILD ? card % KINDS_PER_COLOR : card);

export function cardPoints(card: Card): number {
  const kind = cardKind(card);
  if (kind >= WILD) return POINTS_WILD;
  return kind <= 9 ? kind : POINTS_ACTION;
}

export function buildDeck(): Card[] {
  const deck: Card[] = [];
  for (let color = 0; color < COLOR_COUNT; color++) {
    const base = color * KINDS_PER_COLOR;
    deck.push(base);
    for (let kind = 1; kind < KINDS_PER_COLOR; kind++) deck.push(base + kind, base + kind);
  }
  for (let i = 0; i < 4; i++) deck.push(WILD, WILD4);
  return deck;
}

export function isPlayable(color: number, top: Card, card: Card): boolean {
  if (card >= WILD) return true;
  return cardColor(card) === color || cardKind(card) === cardKind(top);
}

const isInt = (v: unknown): v is number => isIntIn(v, -Infinity, Infinity);

// ------------------------------------------------------------ state helpers

const doneOf = (s: State): number[] => s.done ?? []; // matches saved before `done` existed lack it
const isOut = (s: State, seat: number): boolean => s.left.includes(seat);
/** Out of the turn order: left the match, or emptied their hand. */
const isGone = (s: State, seat: number): boolean => isOut(s, seat) || doneOf(s).includes(seat);
/** Players still in the turn order. */
const activeCount = (s: State): number => s.players.length - s.left.length - doneOf(s).length;
const topCard = (s: State): Card => s.discard[s.discard.length - 1] ?? 0;
const handPoints = (hand: readonly Card[]): number => hand.reduce((sum, c) => sum + cardPoints(c), 0);

/** Move `steps` active seats along the current direction. Needs at least one active seat. */
function stepFrom(s: State, from: number, steps: number): number {
  const n = s.players.length;
  let seat = from;
  for (let k = 0; k < steps; k++) {
    do {
      seat = (seat + s.dir + n) % n;
    } while (isGone(s, seat));
  }
  return seat;
}

function advanceTurn(s: State, ctx: GameContext, steps: number): void {
  s.turn = stepFrom(s, s.turn, steps);
  s.drawn = null;
  s.deadline = ctx.now + TURN_TIMEOUT_MS;
}

function finish(s: State, winner: number): void {
  s.status = 'finished';
  s.winner = winner;
  s.drawn = null;
  s.deadline = null;
}

/** Put everything but the top card back into a freshly shuffled deck. */
function refillDeck(s: State, ctx: GameContext): void {
  if (s.discard.length <= 1) return;
  const top = s.discard[s.discard.length - 1];
  if (top === undefined) return;
  s.deck = ctx.rng.shuffle(s.discard.slice(0, -1));
  s.discard = [top];
}

function takeCards(s: State, ctx: GameContext, n: number): Card[] {
  const taken: Card[] = [];
  for (let k = 0; k < n; k++) {
    if (s.deck.length === 0) refillDeck(s, ctx);
    const card = s.deck.pop();
    if (card === undefined) break;
    taken.push(card);
  }
  return taken;
}

function playableCards(s: State, seat: number): Card[] {
  const top = topCard(s);
  const pool = s.drawn !== null ? [s.drawn] : (s.hands[seat] ?? []);
  return pool
    .filter((c, i) => pool.indexOf(c) === i && isPlayable(s.color, top, c))
    .sort((a, b) => a - b);
}

function playCard(s: State, seat: number, handIndex: number, color: number | undefined, ctx: GameContext): void {
  const hand = s.hands[seat];
  if (!hand) return;
  const card = hand.splice(handIndex, 1)[0];
  if (card === undefined) return;
  s.discard.push(card);
  s.idle[seat] = 0;
  s.color = card >= WILD ? (color ?? s.color) : cardColor(card);

  const kind = cardKind(card);
  let steps = 1;
  if (kind === KIND_SKIP) {
    steps = 2;
  } else if (kind === KIND_REVERSE) {
    s.dir = s.dir === 1 ? -1 : 1;
    // With two players the "next" player is the one we skip, so we move again.
    steps = activeCount(s) === 2 ? 2 : 1;
  } else if (kind === KIND_DRAW2 || kind === WILD4) {
    const victim = stepFrom(s, seat, 1);
    s.hands[victim]?.push(...takeCards(s, ctx, kind === WILD4 ? 4 : 2));
    steps = 2;
  }

  if (hand.length === 0) {
    s.done = [...doneOf(s), seat];
    // The match goes on while at least two players still hold cards.
    if (!PLAY_ON || activeCount(s) <= 1) {
      finish(s, doneOf(s)[0] ?? seat);
      return;
    }
  }
  advanceTurn(s, ctx, steps);
}

/** Leave the match: the hand goes back into the deck; one survivor wins. */
function removePlayer(s: State, seat: number, ctx: GameContext): void {
  if (isOut(s, seat) || s.status !== 'playing') return;
  const wasTurn = s.turn === seat;
  s.deck = ctx.rng.shuffle([...s.deck, ...(s.hands[seat] ?? [])]);
  s.hands[seat] = [];
  s.left.push(seat);
  s.idle[seat] = 0;
  if (activeCount(s) === 1) {
    finish(s, doneOf(s)[0] ?? s.players.findIndex((_, i) => !isGone(s, i)));
    return;
  }
  if (wasTurn) advanceTurn(s, ctx, 1);
}

/**
 * Finishers take 1, 2, ... in the order they emptied their hand. Whoever stayed without finishing
 * comes next (by points left in hand, equal points share a place), and leavers rank below everyone
 * who stayed: the later you leave, the better the place.
 */
function rank(s: State): Placement[] {
  const n = s.players.length;
  const done = doneOf(s);
  const points = s.hands.map(handPoints);
  const rest = s.players.map((_, i) => i).filter((i) => !isGone(s, i));
  const stayed = n - s.left.length;
  return s.players.map((playerId, i) => {
    const finished = done.indexOf(i);
    if (finished >= 0) return { playerId, place: finished + 1 };
    if (!isOut(s, i)) {
      const better = rest.filter((j) => (points[j] ?? 0) < (points[i] ?? 0)).length;
      return { playerId, place: done.length + 1 + better };
    }
    const laterLeavers = s.left.length - 1 - s.left.indexOf(i);
    return { playerId, place: 1 + stayed + laterLeavers };
  });
}

const fail = (error: string): ActionResult<State> => ({ ok: false, error });

// ------------------------------------------------------------------- module

export const ultimo: GameModule<State, Action, View> = {
  manifest: {
    id: 'ultimo',
    title: 'Ultimo',
    minPlayers: 2,
    maxPlayers: 6,
    ratingWeight: 0.7,
    turnTimeoutMs: TURN_TIMEOUT_MS,
    availability: 'public',
    hasHiddenInfo: true,
  },

  init(players, ctx) {
    const seats = ctx.rng.shuffle(players);
    const deck = ctx.rng.shuffle(buildDeck());
    const hands = seats.map(() => deck.splice(deck.length - HAND_SIZE, HAND_SIZE));
    let at = deck.length - 1;
    while (at > 0 && cardKind(deck[at] ?? WILD) > 9) at--;
    const starter = deck.splice(at, 1)[0] ?? 0;
    return {
      players: seats,
      hands,
      deck,
      discard: [starter],
      color: cardColor(starter),
      dir: 1,
      turn: 0,
      drawn: null,
      idle: seats.map(() => 0),
      left: [],
      done: [],
      status: 'playing',
      winner: null,
      deadline: ctx.now + TURN_TIMEOUT_MS,
    };
  },

  parseAction(raw) {
    if (typeof raw !== 'object' || raw === null) return null;
    const r = raw as Record<string, unknown>;
    if (r.type === 'draw') return { type: 'draw' };
    if (r.type === 'pass') return { type: 'pass' };
    if (r.type !== 'play') return null;
    if (!isInt(r.card) || r.card < 0 || r.card >= CARD_CODES) return null;
    if (r.color === undefined || r.color === null) return { type: 'play', card: r.card };
    if (!isInt(r.color) || r.color < 0 || r.color >= COLOR_COUNT) return null;
    return { type: 'play', card: r.card, color: r.color };
  },

  applyAction(state, playerId, action, ctx) {
    if (state.status !== 'playing') return fail('match_finished');
    const seat = state.players.indexOf(playerId);
    if (seat < 0 || seat !== state.turn || isGone(state, seat)) return fail('not_your_turn');

    const s = structuredClone(state);
    const hand = s.hands[seat];
    if (!hand) return fail('not_your_turn');

    switch (action.type) {
      case 'play': {
        const at = hand.indexOf(action.card);
        if (at < 0) return fail('card_not_in_hand');
        if (s.drawn !== null && action.card !== s.drawn) return fail('must_play_drawn');
        if (!isPlayable(s.color, topCard(s), action.card)) return fail('illegal_card');
        const wild = action.card >= WILD;
        if (wild && action.color === undefined) return fail('color_required');
        playCard(s, seat, at, wild ? action.color : undefined, ctx);
        const emptied = doneOf(s).includes(seat);
        return {
          ok: true,
          state: s,
          events: emptied ? [{ type: doneOf(s).length === 1 ? 'win' : 'finish', playerId, data: { place: doneOf(s).length } }] : undefined,
        };
      }
      case 'draw': {
        if (s.drawn !== null) return fail('already_drawn');
        if (!ALLOW_VOLUNTARY_DRAW && playableCards(s, seat).length > 0) return fail('has_playable_card');
        s.idle[seat] = 0;
        const card = takeCards(s, ctx, 1)[0];
        if (card === undefined) {
          advanceTurn(s, ctx, 1); // nothing left to draw: behaves like a pass
        } else {
          hand.push(card);
          s.drawn = card;
          s.deadline = ctx.now + TURN_TIMEOUT_MS;
        }
        return { ok: true, state: s };
      }
      case 'pass': {
        if (s.drawn === null) return fail('must_draw_first');
        s.idle[seat] = 0;
        advanceTurn(s, ctx, 1);
        return { ok: true, state: s };
      }
    }
  },

  onTimeout(state, playerId, ctx) {
    if (state.status !== 'playing') return state;
    const seat = state.players.indexOf(playerId);
    if (seat < 0 || seat !== state.turn) return state;
    const s = structuredClone(state);
    s.idle[seat] = (s.idle[seat] ?? 0) + 1;
    if ((s.idle[seat] ?? 0) >= MAX_IDLE_TURNS) {
      removePlayer(s, seat, ctx);
      return s;
    }
    if (s.drawn === null) {
      const card = takeCards(s, ctx, 1)[0];
      if (card !== undefined) s.hands[seat]?.push(card);
    }
    advanceTurn(s, ctx, 1);
    return s;
  },

  onPlayerLeave(state, playerId, ctx) {
    if (state.status !== 'playing') return state;
    const seat = state.players.indexOf(playerId);
    // A player who has already emptied their hand keeps the place they took.
    if (seat < 0 || isGone(state, seat)) return state;
    const s = structuredClone(state);
    removePlayer(s, seat, ctx);
    return s;
  },

  // Left the match or emptied their hand: out of the turn order, watching the others play.
  isSpectating(state, playerId) {
    const seat = state.players.indexOf(playerId);
    return seat >= 0 && isGone(state, seat);
  },

  getTurn(state) {
    if (state.status !== 'playing') return { active: [], deadline: null };
    const current = state.players[state.turn];
    return { active: current === undefined ? [] : [current], deadline: state.deadline };
  },

  getView(state, viewer) {
    const seat = viewer === null ? -1 : state.players.indexOf(viewer);
    const playing = state.status === 'playing';
    const mine = playing && seat >= 0 && seat === state.turn && !isGone(state, seat);
    const playable = mine ? playableCards(state, seat) : [];
    const finished = state.status === 'finished';
    const placed = finished ? rank(state).map((p) => p.place) : [];
    return {
      phase: state.status,
      players: [...state.players],
      you: seat >= 0 ? state.players[seat] ?? null : null,
      counts: state.hands.map((h) => h.length),
      out: state.players.map((_, i) => isOut(state, i)),
      places: state.players.map((_, i) => {
        const finished = doneOf(state).indexOf(i);
        if (finished >= 0) return finished + 1;
        return state.status === 'finished' && !isOut(state, i) ? (placed[i] ?? null) : null;
      }),
      hand: seat >= 0 ? [...(state.hands[seat] ?? [])] : [],
      playable,
      canDraw: mine && state.drawn === null && (ALLOW_VOLUNTARY_DRAW || playable.length === 0),
      canPass: mine && state.drawn !== null,
      top: topCard(state),
      color: state.color,
      dir: state.dir,
      deckSize: state.deck.length,
      discardSize: state.discard.length,
      turn: playing ? state.players[state.turn] ?? null : null,
      hasDrawn: playing && state.drawn !== null,
      drawn: mine ? state.drawn : null,
      winner: state.winner === null ? null : state.players[state.winner] ?? null,
      scores: finished ? state.hands.map(handPoints) : null,
    };
  },

  getOutcome(state) {
    if (state.status !== 'finished' || state.winner === null) return null;
    const stats: Record<PlayerId, Record<string, number>> = {};
    state.players.forEach((id, i) => {
      stats[id] = { points: handPoints(state.hands[i] ?? []), cards: state.hands[i]?.length ?? 0 };
    });
    return { placements: rank(state), stats };
  },
};
