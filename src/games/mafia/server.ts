// Mafia, 5-12 players. Town (civilians, a sheriff, from 7 players a doctor) against the mafia.
//
// Rules implemented
// - Roles are dealt by ctx.rng; the number of mafia, sheriff and doctor is public (`composition`),
//   who holds a role is not. Roles of players who die are NOT revealed until the match ends.
// - The match opens with a short intro, then repeats: night -> day (talk, then open voting) -> night.
// - Night has fixed steps: mafia, doctor (only if the composition has one), sheriff. Mafia pick a
//   victim (the most picked one; a tie is settled by ctx.rng), the doctor heals one player (never
//   the same player two nights running, himself included), the sheriff learns whether one player
//   is mafia. A victim who was healed survives; the morning only announces who died, if anybody.
// - Day: 10 seconds of talk, then voting opens; the day lasts at most 60 seconds in total and
//   ends as soon as every living player has voted. Voting is open (everybody sees every vote).
//   The player with the most votes is executed; a tie or no votes executes nobody.
// - Town wins when no mafia is left, mafia wins when it is at least as numerous as the rest.
//   Three full cycles in a row with no death or exit end the match in a draw.
// - A player who does not vote on two consecutive days leaves the match; leaving is like dying.
//
// Hidden information
// - `getTurn.active` is every living player in every phase and never depends on roles, and so do
//   the steps and their lengths. A night step runs for its full length even if nobody holds the
//   role any more, and also when the holder acted at once, so that neither the lists nor the
//   timing tell who is still alive or what they did. Night actions are never punished for
//   idling, for the same reason.
// - A viewer sees only his own role (mafia also see their partners); spectators and dead players
//   see the public part. All roles are revealed in the final view.
//
// Known limitation: the platform broadcasts an update after every action, so a modified client
// could notice that somebody acted during a night step.

import type { GameContext, GameModule, PlayerId } from '../plugin.js';

export const INTRO_MS = 10_000;
export const MAFIA_STEP_MS = 20_000;
export const DOCTOR_STEP_MS = 12_000;
export const SHERIFF_STEP_MS = 12_000;
export const DAY_TOTAL_MS = 60_000;
export const VOTE_OPENS_MS = 10_000;
/** The vote always stays open at least this long, even if the server was late. */
export const MIN_VOTE_MS = 15_000;
export const MAX_IDLE_DAYS = 2;
export const QUIET_LIMIT = 3;
export const MIN_PLAYERS = 5;
export const MAX_PLAYERS = 12;
/** `onTimeout` ignores calls that arrive more than this long before the deadline. */
const TIMEOUT_SLACK_MS = 1_000;
const LOG_LIMIT = 40;

const NOT_VOTED = -2;
const ABSTAIN = -1;

export type Role = 'mafia' | 'sheriff' | 'doctor' | 'civilian';
export type Phase = 'intro' | 'night' | 'day' | 'vote' | 'finished';
export type Step = 'mafia' | 'doctor' | 'sheriff';
export type SeatStatus = 'alive' | 'dead' | 'left';
export type Winner = 'town' | 'mafia' | 'draw';

/** The public journal: codes only, the client writes the sentences. */
export interface LogEntry {
  day: number;
  kind: 'night' | 'exec' | 'left';
  /** night: who died; exec: who was executed (null = nobody); left: who left. */
  seat: number | null;
}

export interface Check { day: number; target: number; mafia: boolean }

/** What happened at the last dawn or the last vote, for the client to show before the next phase. */
export interface Previous {
  kind: 'night' | 'day';
  day: number;
  seat: number | null;
  /** day only: what everybody voted (a seat, -1 abstained, -2 did not vote). */
  votes: number[];
}

export interface State {
  players: PlayerId[]; // seating order
  roles: Role[];
  status: SeatStatus[];
  leaveOrder: number[];
  steps: Step[];
  phase: Phase;
  step: Step | null;
  day: number;
  choices: (number | null)[]; // night picks of this night
  votes: number[];
  idle: number[]; // consecutive days without a vote
  lastHeal: number | null;
  checks: Check[]; // the sheriff's notebook
  log: LogEntry[];
  cycleDeaths: number; // deaths and exits since this night began
  quiet: number; // full cycles in a row without any
  winner: Winner | null;
  dayEnd: number;
  phaseMs: number;
  deadline: number | null;
  previous: Previous | null;
}

export type Action = { type: 'night'; target: number | null } | { type: 'vote'; target: number | null };

export interface Moves {
  night: { step: Step; targets: number[] } | null;
  vote: { targets: number[] } | null;
}

export interface SeatView {
  id: PlayerId;
  status: SeatStatus;
  /** Own role, the mafia partners for a mafia viewer, everybody's once the match is over. */
  role: Role | null;
  /** Open voting: what this player voted (a seat, -1 abstained), null = not (yet) voted. */
  vote: number | null;
}

export interface View {
  phase: Phase;
  step: Step | null;
  day: number;
  you: number | null;
  role: Role | null;
  seats: SeatView[];
  composition: Record<Role, number>;
  moves: Moves | null;
  /** The viewer's own pick tonight. */
  myPick: number | null;
  /** For mafia: the partners and what each has picked tonight. */
  matePicks: { seat: number; pick: number | null }[];
  checks: Check[];
  /** For the doctor: who may not be healed tonight. */
  lastHeal: number | null;
  log: LogEntry[];
  previous: Previous | null;
  winner: Winner | null;
  active: PlayerId[];
  phaseMs: number;
  votesOpen: boolean;
}

export function composition(n: number): Record<Role, number> {
  const mafia = n <= 5 ? 1 : n <= 8 ? 2 : n <= 11 ? 3 : 4;
  const doctor = n >= 7 ? 1 : 0;
  return { mafia, sheriff: 1, doctor, civilian: n - mafia - 1 - doctor };
}

// --- Helpers ----------------------------------------------------------------------------------

function at<T>(items: readonly T[], i: number): T {
  const item = items[i];
  if (item === undefined) throw new Error(`mafia: no seat ${i}`);
  return item;
}
const roleOf = (s: State, seat: number): Role => at(s.roles, seat);
const idOf = (s: State, seat: number): PlayerId => at(s.players, seat);

function aliveSeats(s: State): number[] {
  return s.status.map((st, i) => (st === 'alive' ? i : -1)).filter((i) => i >= 0);
}

const isMafia = (s: State, seat: number): boolean => roleOf(s, seat) === 'mafia';

function stepMs(step: Step): number {
  return step === 'mafia' ? MAFIA_STEP_MS : step === 'doctor' ? DOCTOR_STEP_MS : SHERIFF_STEP_MS;
}

function startPhase(s: State, ctx: GameContext, ms: number): void {
  s.phaseMs = ms;
  s.deadline = ctx.now + ms;
}

function addLog(s: State, entry: LogEntry): void {
  s.log.push(entry);
  if (s.log.length > LOG_LIMIT) s.log.splice(0, s.log.length - LOG_LIMIT);
}

function checkWin(s: State): Winner | null {
  const alive = aliveSeats(s);
  if (alive.length === 0) return 'draw';
  const mafia = alive.filter((i) => isMafia(s, i)).length;
  if (mafia === 0) return 'town';
  if (mafia >= alive.length - mafia) return 'mafia';
  return null;
}

function conclude(s: State, winner: Winner): void {
  s.winner = winner;
  s.phase = 'finished';
  s.step = null;
  s.deadline = null;
}

/** Low level: takes a player out of the game without any flow. */
function leave(s: State, seat: number): void {
  if (s.status[seat] !== 'alive') return;
  s.status[seat] = 'left';
  s.leaveOrder.push(seat);
  s.choices[seat] = null;
  s.votes[seat] = NOT_VOTED;
  s.cycleDeaths += 1;
  addLog(s, { day: s.day, kind: 'left', seat });
}

// --- Flow (these mutate the private copy made by the caller) ----------------------------------

function beginNight(s: State, ctx: GameContext): void {
  s.day += 1;
  s.phase = 'night';
  s.choices = s.players.map(() => null);
  s.votes = s.players.map(() => NOT_VOTED);
  s.cycleDeaths = 0;
  s.step = at(s.steps, 0);
  startPhase(s, ctx, stepMs(s.step));
}

function beginDay(s: State, ctx: GameContext): void {
  s.phase = 'day';
  s.step = null;
  s.choices = s.players.map(() => null); // the night is over, its picks are not needed any more
  s.votes = s.players.map(() => NOT_VOTED);
  s.dayEnd = ctx.now + DAY_TOTAL_MS;
  startPhase(s, ctx, VOTE_OPENS_MS);
}

function openVote(s: State, ctx: GameContext): void {
  s.phase = 'vote';
  const deadline = Math.max(s.dayEnd, ctx.now + MIN_VOTE_MS);
  s.phaseMs = deadline - ctx.now;
  s.deadline = deadline;
}

/** A step of the night is over: the next one, or the morning. */
function advanceNight(s: State, ctx: GameContext): void {
  const next = s.steps.indexOf(s.step as Step) + 1;
  if (next < s.steps.length) {
    s.step = at(s.steps, next);
    startPhase(s, ctx, stepMs(s.step));
    return;
  }
  dawn(s, ctx);
}

function dawn(s: State, ctx: GameContext): void {
  const alive = aliveSeats(s);
  // The mafia's victim: the most picked player; a tie is settled by the platform's rng.
  const counts = s.players.map(() => 0);
  for (const i of alive) {
    const pick = s.choices[i];
    // A pick on somebody who has left in the meantime counts for nothing.
    if (isMafia(s, i) && pick !== null && pick !== undefined && s.status[pick] === 'alive') counts[pick] = (counts[pick] ?? 0) + 1;
  }
  const most = Math.max(0, ...counts);
  let victim: number | null = null;
  if (most > 0) {
    const tops = counts.map((c, i) => (c === most ? i : -1)).filter((i) => i >= 0);
    victim = tops.length === 1 ? (tops[0] ?? null) : (ctx.rng.shuffle(tops)[0] ?? null);
  }
  const doctor = s.roles.indexOf('doctor');
  const heal = doctor >= 0 && s.status[doctor] === 'alive' ? (s.choices[doctor] ?? null) : null;
  const sheriff = s.roles.indexOf('sheriff');
  if (sheriff >= 0 && s.status[sheriff] === 'alive') {
    const target = s.choices[sheriff] ?? null;
    if (target !== null) s.checks.push({ day: s.day, target, mafia: isMafia(s, target) });
  }
  s.lastHeal = heal;
  let died: number | null = null;
  if (victim !== null && heal !== victim) {
    died = victim;
    s.status[victim] = 'dead';
    s.cycleDeaths += 1;
  }
  s.previous = { kind: 'night', day: s.day, seat: died, votes: [] };
  addLog(s, { day: s.day, kind: 'night', seat: died });
  const winner = checkWin(s);
  if (winner) conclude(s, winner);
  else beginDay(s, ctx);
}

/** The vote is over (time is up, or everybody has voted): execute, count idlers, go on. */
function resolveDay(s: State, ctx: GameContext): void {
  const alive = aliveSeats(s);
  const counts = s.players.map(() => 0);
  for (const i of alive) {
    const v = at(s.votes, i);
    if (v >= 0 && s.status[v] === 'alive') counts[v] = (counts[v] ?? 0) + 1;
  }
  const most = Math.max(0, ...counts);
  const tops = counts.map((c, i) => (c === most ? i : -1)).filter((i) => i >= 0);
  const executed = most > 0 && tops.length === 1 ? (tops[0] ?? null) : null;
  s.previous = { kind: 'day', day: s.day, seat: executed, votes: s.votes.slice() };
  if (executed !== null) {
    s.status[executed] = 'dead';
    s.cycleDeaths += 1;
  }
  addLog(s, { day: s.day, kind: 'exec', seat: executed });

  for (const i of alive) {
    if (s.status[i] !== 'alive') continue;
    s.idle[i] = at(s.votes, i) === NOT_VOTED ? at(s.idle, i) + 1 : 0;
    if (at(s.idle, i) >= MAX_IDLE_DAYS) leave(s, i);
  }

  const winner = checkWin(s);
  if (winner) return conclude(s, winner);
  s.quiet = s.cycleDeaths === 0 ? s.quiet + 1 : 0;
  if (s.quiet >= QUIET_LIMIT) return conclude(s, 'draw');
  beginNight(s, ctx);
}

/** After somebody left in the middle of the match. */
function afterLeave(s: State, ctx: GameContext): void {
  const winner = checkWin(s);
  if (winner) return conclude(s, winner);
  if (s.phase === 'vote' && aliveSeats(s).every((i) => at(s.votes, i) !== NOT_VOTED)) resolveDay(s, ctx);
}

// --- Module -----------------------------------------------------------------------------------

function nightTargets(s: State, seat: number, step: Step): number[] {
  const alive = aliveSeats(s);
  if (step === 'mafia') return alive.filter((i) => !isMafia(s, i));
  if (step === 'doctor') return alive.filter((i) => i !== s.lastHeal);
  return alive.filter((i) => i !== seat);
}

const roleActsIn = (role: Role, step: Step): boolean => role === step;

export const mafia: GameModule<State, Action, View> = {
  manifest: {
    id: 'mafia',
    title: 'Mafia',
    minPlayers: MIN_PLAYERS,
    maxPlayers: MAX_PLAYERS,
    ratingWeight: 0.75,
    turnTimeoutMs: DAY_TOTAL_MS,
    hasHiddenInfo: true,
    availability: 'public',
  },

  init(players, ctx) {
    const n = players.length;
    const comp = composition(n);
    const deck: Role[] = [];
    for (const role of ['mafia', 'sheriff', 'doctor', 'civilian'] as const) for (let k = 0; k < comp[role]; k++) deck.push(role);
    const seating = ctx.rng.shuffle(players);
    const roles = ctx.rng.shuffle(deck);
    const s: State = {
      players: seating,
      roles,
      status: seating.map(() => 'alive'),
      leaveOrder: [],
      steps: comp.doctor > 0 ? ['mafia', 'doctor', 'sheriff'] : ['mafia', 'sheriff'],
      phase: 'intro',
      step: null,
      day: 0,
      choices: seating.map(() => null),
      votes: seating.map(() => NOT_VOTED),
      idle: seating.map(() => 0),
      lastHeal: null,
      checks: [],
      log: [],
      cycleDeaths: 0,
      quiet: 0,
      winner: null,
      dayEnd: 0,
      phaseMs: 0,
      deadline: null,
      previous: null,
    };
    startPhase(s, ctx, INTRO_MS);
    return s;
  },

  parseAction(raw) {
    if (typeof raw !== 'object' || raw === null) return null;
    const r = raw as Record<string, unknown>;
    const target = r.target;
    const valid = target === null || (typeof target === 'number' && Number.isInteger(target) && target >= 0 && target < MAX_PLAYERS);
    if (!valid) return null;
    if (r.type === 'night') return { type: 'night', target: target as number | null };
    if (r.type === 'vote') return { type: 'vote', target: target as number | null };
    return null;
  },

  applyAction(state, playerId, action, ctx) {
    if (state.phase === 'finished') return { ok: false, error: 'match_finished' };
    const seat = state.players.indexOf(playerId);
    if (seat < 0 || state.status[seat] !== 'alive') return { ok: false, error: 'not_your_turn' };
    const s = structuredClone(state);
    const target = action.target;

    if (action.type === 'night') {
      if (s.phase !== 'night' || s.step === null) return { ok: false, error: 'wrong_phase' };
      if (!roleActsIn(roleOf(s, seat), s.step)) return { ok: false, error: 'not_your_step' };
      if (target !== null) {
        if (target >= s.players.length || s.status[target] !== 'alive') return { ok: false, error: 'bad_pick' };
        if (s.step === 'doctor' && target === s.lastHeal) return { ok: false, error: 'repeat_heal' };
        if (s.step !== 'doctor' && target === seat) return { ok: false, error: 'bad_pick' };
        if (s.step === 'mafia' && isMafia(s, target)) return { ok: false, error: 'bad_pick' };
      }
      s.choices[seat] = target; // changeable until the step ends; the clock is not touched
      return { ok: true, state: s };
    }

    if (s.phase !== 'vote') return { ok: false, error: 'wrong_phase' };
    if (target !== null && (target >= s.players.length || s.status[target] !== 'alive' || target === seat)) return { ok: false, error: 'bad_pick' };
    s.votes[seat] = target === null ? ABSTAIN : target;
    if (aliveSeats(s).every((i) => at(s.votes, i) !== NOT_VOTED)) resolveDay(s, ctx); // everybody has voted: the day is over
    return { ok: true, state: s };
  },

  onTimeout(state, playerId, ctx) {
    if (state.phase === 'finished') return state;
    // The runner calls this once for every active player on the previous result. The first call
    // moves to the next phase and sets a fresh deadline, so the later calls of the round find it
    // in the future and do nothing. A little slack covers a timer that fires early.
    if (state.deadline !== null && state.deadline - ctx.now > TIMEOUT_SLACK_MS) return state;
    const seat = state.players.indexOf(playerId);
    if (seat < 0 || state.status[seat] !== 'alive') return state;
    const s = structuredClone(state);
    if (s.phase === 'intro') beginNight(s, ctx);
    else if (s.phase === 'night') advanceNight(s, ctx);
    else if (s.phase === 'day') openVote(s, ctx);
    else resolveDay(s, ctx);
    return s;
  },

  onPlayerLeave(state, playerId, ctx) {
    if (state.phase === 'finished') return state;
    const seat = state.players.indexOf(playerId);
    if (seat < 0 || state.status[seat] !== 'alive') return state;
    const s = structuredClone(state);
    leave(s, seat);
    afterLeave(s, ctx);
    return s;
  },

  /** Dead and departed players stay in the match as spectators. */
  isSpectating(state, playerId) {
    const seat = state.players.indexOf(playerId);
    return seat >= 0 && state.status[seat] !== 'alive';
  },

  getTurn(state) {
    if (state.phase === 'finished') return { active: [], deadline: null };
    // Always every living player, whatever the phase and the roles.
    return { active: aliveSeats(state).map((i) => idOf(state, i)), deadline: state.deadline };
  },

  getView(state, viewer) {
    const s = state;
    const seat = viewer === null ? -1 : s.players.indexOf(viewer);
    const live = s.phase !== 'finished';
    const me = seat >= 0 ? roleOf(s, seat) : null;
    const alive = seat >= 0 && s.status[seat] === 'alive';
    const comp = composition(s.players.length);

    let moves: Moves | null = null;
    if (live && alive) {
      moves = { night: null, vote: null };
      if (s.phase === 'night' && s.step !== null && me !== null && roleActsIn(me, s.step)) moves.night = { step: s.step, targets: nightTargets(s, seat, s.step) };
      if (s.phase === 'vote') moves.vote = { targets: aliveSeats(s).filter((i) => i !== seat) };
    }

    const mates = me === 'mafia' ? s.roles.map((r, i) => (r === 'mafia' ? i : -1)).filter((i) => i >= 0) : [];
    const seeRole = (i: number): Role | null => (!live || i === seat || (me === 'mafia' && isMafia(s, i)) ? roleOf(s, i) : null);

    return {
      phase: s.phase,
      step: s.step,
      day: s.day,
      you: seat >= 0 ? seat : null,
      role: me,
      seats: s.players.map((id, i) => ({
        id,
        status: at(s.status, i),
        role: seeRole(i),
        vote: s.phase === 'vote' && at(s.votes, i) !== NOT_VOTED ? at(s.votes, i) : null,
      })),
      composition: comp,
      moves,
      myPick: live && alive && s.phase === 'night' ? (s.choices[seat] ?? null) : null,
      matePicks:
        live && alive && me === 'mafia' && s.phase === 'night'
          ? mates.filter((i) => s.status[i] === 'alive').map((i) => ({ seat: i, pick: s.choices[i] ?? null }))
          : [],
      checks: me === 'sheriff' ? s.checks.map((c) => ({ ...c })) : [],
      lastHeal: me === 'doctor' ? s.lastHeal : null,
      log: s.log.map((e) => ({ ...e })),
      previous: s.previous ? { ...s.previous, votes: s.previous.votes.slice() } : null,
      winner: s.winner,
      active: live ? aliveSeats(s).map((i) => idOf(s, i)) : [],
      phaseMs: s.phaseMs,
      votesOpen: s.phase === 'vote',
    };
  },

  getOutcome(state) {
    if (state.phase !== 'finished') return null;
    const s = state;
    const winner = s.winner ?? 'draw';
    const leavers = new Set(s.leaveOrder);
    const placements: { playerId: PlayerId; place: number }[] = [];
    let worst = 1;
    s.players.forEach((id, i) => {
      if (leavers.has(i)) return;
      const wins = winner === 'draw' || (winner === 'mafia') === isMafia(s, i);
      const place = wins ? 1 : 2;
      worst = Math.max(worst, place);
      placements.push({ playerId: id, place });
    });
    // Those who walked out are behind everybody, the later you leave the better.
    let next = worst;
    for (let k = s.leaveOrder.length - 1; k >= 0; k--) {
      next += 1;
      placements.push({ playerId: idOf(s, at(s.leaveOrder, k)), place: next });
    }
    const stats: Record<PlayerId, Record<string, number>> = {};
    s.players.forEach((id, i) => {
      const role = roleOf(s, i);
      stats[id] = {
        mafia: role === 'mafia' ? 1 : 0,
        sheriff: role === 'sheriff' ? 1 : 0,
        doctor: role === 'doctor' ? 1 : 0,
        won: winner === 'draw' || leavers.has(i) ? 0 : (winner === 'mafia') === (role === 'mafia') ? 1 : 0,
        days: s.day,
      };
    });
    return { placements, stats };
  },
};
