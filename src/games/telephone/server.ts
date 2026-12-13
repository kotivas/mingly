/**
 * Telephone: a drawing and describing chain game.
 *
 * Every player starts a chain with a short phrase. The chains then travel around the table: each step
 * a player gets the previous entry of one chain, which is the only thing they see of it, and either
 * draws it (after a phrase) or describes it in words (after a drawing). With N players there are N
 * steps and every chain passes through every player once. Then all chains are shown and everybody
 * may vote for the one entry they liked best; the match ranks players by the votes their entries got.
 *
 * All players act at the same time, one deadline per step. A player who runs out of time leaves a blank
 * entry; two blank entries in a row count as leaving.
 *
 * A drawing is a list of strokes on a 0..255 grid, see `parseStrokes` for the limits.
 */

import type { GameContext, GameModule, GameOutcome, PlayerId } from '../plugin.js';
import { at as seatAt, isIntIn } from '../util.js';

export const MIN_PLAYERS = 3;
export const MAX_PLAYERS = 8;
export const GRID = 255;
export const COLORS = 8;
/** Brush sizes: the client has a slider with this many steps. */
export const WIDTHS = 16;
export const MAX_STROKES = 120;
/** Points over all strokes of one drawing. Keeps a drawing under about 10 KB on the wire. */
export const MAX_POINTS = 1200;
export const MAX_TEXT = 60;
export const WRITE_MS = 45_000;
export const FIRST_WRITE_MS = 60_000;
export const DRAW_MS = 90_000;
export const REVEAL_MS = 240_000;
/** A player who lets this many steps in a row time out is treated as having left. */
export const MAX_IDLE_STEPS = 2;

export interface Stroke {
  /** Colour index. */
  c: number;
  /** Brush size, 0..WIDTHS-1. */
  w: number;
  /** x0, y0, x1, y1, ... */
  p: number[];
}

export type Content = { kind: 'text'; text: string } | { kind: 'draw'; strokes: Stroke[] };

export type Entry = Content & {
  by: PlayerId;
  /** True for the blank entry left by a player who timed out or left. */
  auto: boolean;
};

interface Seat {
  id: PlayerId;
  idle: number;
  left: boolean;
  submitted: boolean;
  /** Reveal phase: the entry voted for, or null. */
  vote: { chain: number; step: number } | null;
  /** Reveal phase: voted or chose not to. */
  done: boolean;
}

export interface State {
  seats: Seat[];
  /** chains[c][s] is the entry of step s in the chain that started with seat c; null until it exists. */
  chains: (Entry | null)[][];
  step: number;
  phase: 'write' | 'reveal' | 'finished';
  deadline: number | null;
}

export type Action = { type: 'text'; text: string } | { type: 'draw'; strokes: Stroke[] } | { type: 'vote'; chain: number; step: number } | { type: 'skip' };

export interface SeatView {
  id: PlayerId;
  left: boolean;
  /** Write phase: has handed in this step. Reveal phase: has voted or skipped. */
  done: boolean;
}

/** An entry as a client sees it: the author is hidden until the match is over, `mine` says whether it is the viewer's. */
export type EntryView = Content & { auto: boolean; mine: boolean; by: PlayerId | null };

export interface View {
  phase: State['phase'];
  step: number;
  steps: number;
  /** What the current step asks for, or null outside the write phase. */
  kind: 'text' | 'draw' | null;
  seats: SeatView[];
  you: PlayerId | null;
  /** The previous entry of the chain the viewer works on now; null at the first step or when there is nothing to do. */
  prompt: EntryView | null;
  /** The viewer has handed in this step (or, in the reveal, has voted). */
  submitted: boolean;
  /** All chains, in the reveal and after it; null before. */
  chains: (EntryView | null)[][] | null;
  /** Votes the viewer cast, in the reveal. */
  myVote: { chain: number; step: number } | null;
  /** Votes received per player, once the match is over. */
  tally: Record<PlayerId, number> | null;
}

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** A phrase: trimmed, whitespace collapsed, 1..MAX_TEXT characters, no control characters. */
export function parseText(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > MAX_TEXT * 4) return null;
  const text = raw.replace(/\s+/g, ' ').trim();
  if (text === '' || CONTROL.test(text) || [...text].length > MAX_TEXT) return null;
  return text;
}

/** Strokes with the limits above; an empty drawing is allowed. */
export function parseStrokes(raw: unknown): Stroke[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_STROKES) return null;
  const strokes: Stroke[] = [];
  let points = 0;
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) return null;
    const { c, w, p } = item as Record<string, unknown>;
    if (!isIntIn(c, 0, COLORS - 1) || !isIntIn(w, 0, WIDTHS - 1) || !Array.isArray(p)) return null;
    if (p.length < 2 || p.length % 2 !== 0) return null;
    points += p.length / 2;
    if (points > MAX_POINTS) return null;
    if (!p.every((v) => isIntIn(v, 0, GRID))) return null;
    strokes.push({ c, w, p: [...(p as number[])] });
  }
  return strokes;
}

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

const at = <T>(items: readonly T[], i: number): T => seatAt(items, i, 'telephone');

/** Step 0 is the phrase, then drawings and descriptions take turns. */
export const stepKind = (step: number): 'text' | 'draw' => (step % 2 === 1 ? 'draw' : 'text');

const stepMs = (step: number): number => (step === 0 ? FIRST_WRITE_MS : stepKind(step) === 'draw' ? DRAW_MS : WRITE_MS);

/** The chain seat `seat` works on at `step`. */
const chainOf = (seat: number, step: number, n: number): number => (((seat - step) % n) + n) % n;

const live = (state: State): number => state.seats.filter((s) => !s.left).length;

const blank = (kind: 'text' | 'draw', by: PlayerId): Entry => (kind === 'text' ? { kind, text: '', by, auto: true } : { kind, strokes: [], by, auto: true });

function setEntry(state: State, seat: number, entry: Entry): void {
  const n = state.seats.length;
  at(state.chains, chainOf(seat, state.step, n))[state.step] = entry;
}

/** Hands in a blank entry for a seat that did not (or will not) play this step. */
function fillBlank(state: State, seat: number): void {
  const s = at(state.seats, seat);
  setEntry(state, seat, blank(stepKind(state.step), s.id));
  s.submitted = true;
}

function finish(state: State): void {
  state.phase = 'finished';
  state.deadline = null;
}

function enterReveal(state: State, ctx: GameContext): void {
  state.phase = 'reveal';
  state.deadline = ctx.now + REVEAL_MS;
  for (const s of state.seats) {
    s.submitted = false;
    s.vote = null;
    s.done = s.left;
  }
}

/** Moves on when everybody still playing has handed in; players who left get blank entries. */
function advance(state: State, ctx: GameContext): void {
  for (;;) {
    if (live(state) < MIN_PLAYERS - 1) return finish(state);
    state.seats.forEach((s, i) => {
      if (s.left && !s.submitted) fillBlank(state, i);
    });
    if (!state.seats.every((s) => s.submitted)) return;
    state.step += 1;
    if (state.step >= state.seats.length) return enterReveal(state, ctx);
    state.deadline = ctx.now + stepMs(state.step);
    for (const s of state.seats) s.submitted = false;
  }
}

function maybeFinishReveal(state: State): void {
  if (state.seats.every((s) => s.done)) finish(state);
}

function leave(state: State, index: number, ctx: GameContext): void {
  const seat = at(state.seats, index);
  seat.left = true;
  if (state.phase === 'write') {
    if (!seat.submitted) fillBlank(state, index);
    advance(state, ctx);
  } else if (state.phase === 'reveal') {
    seat.done = true;
    if (live(state) < 1) finish(state);
    else maybeFinishReveal(state);
  }
}

function votesReceived(state: State): Record<PlayerId, number> {
  const tally: Record<PlayerId, number> = Object.fromEntries(state.seats.map((s) => [s.id, 0]));
  for (const s of state.seats) {
    if (!s.vote) continue;
    const entry = state.chains[s.vote.chain]?.[s.vote.step];
    if (entry && tally[entry.by] !== undefined) tally[entry.by] = (tally[entry.by] ?? 0) + 1;
  }
  return tally;
}

function entryView(entry: Entry | null, viewer: PlayerId | undefined, revealAuthors: boolean): EntryView | null {
  if (!entry) return null;
  const { by, ...content } = entry;
  return { ...content, mine: by === viewer, by: revealAuthors ? by : null };
}

export const telephone: GameModule<State, Action, View> = {
  manifest: {
    id: 'telephone',
    title: 'Telephone',
    minPlayers: MIN_PLAYERS,
    maxPlayers: MAX_PLAYERS,
    ratingWeight: 0.2,
    turnTimeoutMs: DRAW_MS,
    hasHiddenInfo: true,
    availability: 'public',
  },

  init(players, ctx) {
    const order = ctx.rng.shuffle(players);
    return {
      seats: order.map((id) => ({ id, idle: 0, left: false, submitted: false, vote: null, done: false })),
      chains: order.map(() => order.map(() => null)),
      step: 0,
      phase: 'write',
      deadline: ctx.now + stepMs(0),
    };
  },

  parseAction(raw) {
    if (typeof raw !== 'object' || raw === null) return null;
    const a = raw as Record<string, unknown>;
    if (a.type === 'text') {
      const text = parseText(a.text);
      return text === null ? null : { type: 'text', text };
    }
    if (a.type === 'draw') {
      const strokes = parseStrokes(a.strokes);
      return strokes === null ? null : { type: 'draw', strokes };
    }
    if (a.type === 'vote') {
      return isIntIn(a.chain, 0, MAX_PLAYERS - 1) && isIntIn(a.step, 0, MAX_PLAYERS - 1) ? { type: 'vote', chain: a.chain, step: a.step } : null;
    }
    if (a.type === 'skip') return { type: 'skip' };
    return null;
  },

  applyAction(state, playerId, action, ctx) {
    if (state.phase === 'finished') return { ok: false, error: 'match_finished' };
    const index = state.seats.findIndex((s) => s.id === playerId);
    const seat = state.seats[index];
    if (!seat || seat.left) return { ok: false, error: 'not_in_match' };

    if (state.phase === 'write') {
      if (action.type === 'vote' || action.type === 'skip') return { ok: false, error: 'wrong_phase' };
      if (seat.submitted) return { ok: false, error: 'already_done' };
      if (action.type !== stepKind(state.step)) return { ok: false, error: 'wrong_kind' };
      const next = structuredClone(state);
      const mine = at(next.seats, index);
      setEntry(next, index, action.type === 'text' ? { kind: 'text', text: action.text, by: playerId, auto: false } : { kind: 'draw', strokes: action.strokes, by: playerId, auto: false });
      mine.submitted = true;
      mine.idle = 0;
      advance(next, ctx);
      return { ok: true, state: next };
    }

    // Reveal
    if (action.type !== 'vote' && action.type !== 'skip') return { ok: false, error: 'wrong_phase' };
    if (seat.done) return { ok: false, error: 'already_done' };
    const next = structuredClone(state);
    const mine = at(next.seats, index);
    if (action.type === 'vote') {
      const entry = next.chains[action.chain]?.[action.step];
      if (!entry || entry.auto) return { ok: false, error: 'bad_vote' };
      if (entry.by === playerId) return { ok: false, error: 'own_entry' };
      mine.vote = { chain: action.chain, step: action.step };
    }
    mine.done = true;
    maybeFinishReveal(next);
    return { ok: true, state: next };
  },

  onTimeout(state, playerId, ctx) {
    if (state.phase === 'finished') return state;
    const index = state.seats.findIndex((s) => s.id === playerId);
    const seat = state.seats[index];
    if (!seat || seat.left) return state;

    if (state.phase === 'write') {
      if (seat.submitted) return state;
      const next = structuredClone(state);
      const mine = at(next.seats, index);
      fillBlank(next, index);
      mine.idle += 1;
      if (mine.idle >= MAX_IDLE_STEPS) mine.left = true;
      advance(next, ctx);
      return next;
    }

    if (seat.done) return state;
    const next = structuredClone(state);
    at(next.seats, index).done = true;
    maybeFinishReveal(next);
    return next;
  },

  onPlayerLeave(state, playerId, ctx) {
    if (state.phase === 'finished') return state;
    const index = state.seats.findIndex((s) => s.id === playerId);
    const seat = state.seats[index];
    if (!seat || seat.left) return state;
    const next = structuredClone(state);
    leave(next, index, ctx);
    return next;
  },

  isSpectating(state, playerId) {
    return state.seats.find((s) => s.id === playerId)?.left === true;
  },

  getTurn(state) {
    if (state.phase === 'finished') return { active: [], deadline: null };
    const active = state.seats
      .filter((s) => !s.left && (state.phase === 'write' ? !s.submitted : !s.done))
      .map((s) => s.id);
    return { active, deadline: state.deadline };
  },

  getView(state, viewer) {
    const n = state.seats.length;
    const index = viewer === null ? -1 : state.seats.findIndex((s) => s.id === viewer);
    const me = state.seats[index];
    const player = me && !me.left ? me : undefined;
    const writing = state.phase === 'write';
    const open = state.phase !== 'write';
    const prompt = writing && player && state.step > 0 ? entryView(at(state.chains, chainOf(index, state.step, n))[state.step - 1] ?? null, undefined, false) : null;
    return {
      phase: state.phase,
      step: state.step,
      steps: n,
      kind: writing ? stepKind(state.step) : null,
      seats: state.seats.map((s) => ({ id: s.id, left: s.left, done: writing ? s.submitted : s.done })),
      you: player?.id ?? null,
      prompt,
      submitted: player ? (writing ? player.submitted : player.done) : false,
      chains: open ? state.chains.map((chain) => chain.map((e) => entryView(e, player?.id, state.phase === 'finished'))) : null,
      myVote: open && player ? player.vote : null,
      tally: state.phase === 'finished' ? votesReceived(state) : null,
    };
  },

  getOutcome(state): GameOutcome | null {
    if (state.phase !== 'finished') return null;
    const tally = votesReceived(state);
    const score = (id: PlayerId): number => tally[id] ?? 0;
    const ranked = [...state.seats].sort((a, b) => score(b.id) - score(a.id));
    const placements = ranked.map((s) => ({ playerId: s.id, place: 1 + ranked.filter((o) => score(o.id) > score(s.id)).length }));
    return { placements, stats: Object.fromEntries(state.seats.map((s) => [s.id, { votes: score(s.id) }])) };
  },
};
