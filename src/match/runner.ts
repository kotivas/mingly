import { randomInt } from 'node:crypto';
import type pg from 'pg';
import { abortMatch, finishMatch, insertMatch, loadActiveMatches, updateMatchState } from '../db/matches.js';
import { withTx, type Db } from '../db/pool.js';
import type { AnyGameModule, GameContext, GameOutcome, GameRegistry } from '../games/plugin.js';
import type { Connection, LobbyHub } from '../lobby/hub.js';
import type { RatingChange } from '../rating/elo.js';
import { createRng, stepSeed } from './rng.js';

export type ActionOutcome = { ok: true } | { ok: false; error: string };

/** What the WebSocket layer needs from the match runner. */
export interface MatchPort {
  handleAction(groupId: number, userId: number, raw: unknown): Promise<ActionOutcome>;
  handleLeave(groupId: number, userId: number): Promise<ActionOutcome>;
}

export interface Scheduler {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export interface FinishedMatch {
  matchId: number;
  groupId: number;
  gameId: string;
  /** Rating multiplier from the game manifest. */
  ratingWeight: number;
  placements: Array<{ userId: number; place: number }>;
  stats?: Record<string, Record<string, number>>;
  /** Rating changes, when a `rate` function is configured and could rate the match. */
  ratings?: RatingChange[];
}

export interface MatchRunnerDeps {
  pool: pg.Pool;
  hub: LobbyHub;
  games: GameRegistry;
  /**
   * Game for rooms that start without a vote (the hub reports `gameId: null` for those).
   * Rooms with a vote start the game the players picked, so this may be left out.
   */
  gameId?: string;
  /**
   * How long to wait before a match whose game was just voted for begins. The clients use the
   * time to show the chosen game, and the first turn's clock only starts afterwards.
   * Default: none.
   */
  startDelayMs?: number;
  now?: () => number;
  scheduler?: Scheduler;
  /**
   * Rates a finished match inside the transaction that records the result. If it throws, the
   * match is still recorded, only without rating changes.
   */
  rate?: (db: Db, match: FinishedMatch) => Promise<RatingChange[]>;
  /** Called after a match is recorded as finished (rating, rewards...). Errors are logged. */
  onMatchFinished?: (match: FinishedMatch) => void | Promise<void>;
  /** After a restart, overdue turn deadlines fire this long after recovery so players can return. */
  recoveryGraceMs?: number;
  log?: Pick<Console, 'error' | 'warn'>;
}

interface ActiveMatch {
  id: number;
  groupId: number;
  game: AnyGameModule;
  seed: number;
  state: unknown;
  /** Number of committed state changes; mirrors matches.version. */
  version: number;
  /** User ids in seat order. */
  players: number[];
  timer: unknown | null;
  /** Serializes everything that touches this match. */
  queue: Promise<void>;
}

type MatchStatus = 'active' | 'finished';
type MatchResult = {
  placements: Array<{ userId: number; place: number }>;
  stats?: GameOutcome['stats'];
  ratings?: RatingChange[];
};

// setTimeout treats anything above 2^31-1 ms (about 24.8 days) as 1 ms, which would
// forfeit players instantly. Longer waits are split into several timers.
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;
const MIN_TIMER_DELAY_MS = 250;
const RETRY_DELAY_MS = 5_000;
const DEFAULT_RECOVERY_GRACE_MS = 30_000;
const SEED_LIMIT = 2 ** 31; // matches.seed is a 32-bit integer

const realScheduler: Scheduler = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

/**
 * Runs matches: applies player actions through the game module, persists every
 * state change, enforces turn deadlines and tells clients what they may see.
 *
 * All work on one match goes through a per-match queue, so a timeout and a move
 * (or two moves) can never interleave across the awaits of a database write.
 */
export class MatchRunner implements MatchPort {
  private readonly active = new Map<number, ActiveMatch>();
  private readonly pool: pg.Pool;
  private readonly hub: LobbyHub;
  private readonly games: GameRegistry;
  private readonly gameId: string | null;
  private readonly startDelayMs: number;
  private readonly now: () => number;
  private readonly scheduler: Scheduler;
  private readonly onMatchFinished: MatchRunnerDeps['onMatchFinished'];
  private readonly rate: MatchRunnerDeps['rate'];
  private readonly recoveryGraceMs: number;
  private readonly log: Pick<Console, 'error' | 'warn'>;
  private stopped = false;

  constructor(deps: MatchRunnerDeps) {
    this.pool = deps.pool;
    this.hub = deps.hub;
    this.games = deps.games;
    this.gameId = deps.gameId ?? null;
    this.startDelayMs = deps.startDelayMs ?? 0;
    this.now = deps.now ?? Date.now;
    this.scheduler = deps.scheduler ?? realScheduler;
    this.onMatchFinished = deps.onMatchFinished;
    this.rate = deps.rate;
    this.recoveryGraceMs = deps.recoveryGraceMs ?? DEFAULT_RECOVERY_GRACE_MS;
    this.log = deps.log ?? console;

    this.hub.setHandlers({
      onMatchStart: (groupId, playerIds, gameId, voted) => {
        void this.start(groupId, playerIds, gameId, voted);
      },
      onConnected: (groupId, userId, conn) => this.sendCurrent(groupId, userId, conn),
      countWatchers: (groupId, onlineUserIds) => {
        const match = this.active.get(groupId);
        return match ? this.watchers(match, onlineUserIds) : 0;
      },
    });
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  /**
   * Create and begin a match of `gameId` (the voted game; null = the runner's default game).
   * Never throws: on failure the room returns to the lobby.
   */
  async start(groupId: number, playerIds: number[], gameId: string | null = null, voted = false): Promise<void> {
    if (this.stopped) return;
    try {
      // The players have just watched the vote end: the room shows the chosen game for a moment.
      if (voted && this.startDelayMs > 0) {
        await new Promise<void>((resolve) => this.scheduler.set(resolve, this.startDelayMs));
        if (this.stopped) return;
      }
      const chosen = gameId ?? this.gameId;
      if (chosen === null) throw new Error('No game to start: the room gave none and no default is set');
      const game = this.games.require(chosen);
      const { minPlayers, maxPlayers } = game.manifest;
      if (playerIds.length < minPlayers || playerIds.length > maxPlayers) {
        throw new Error(`Game ${game.manifest.id} cannot start with ${playerIds.length} players`);
      }

      const seed = randomInt(0, SEED_LIMIT);
      // Step -1, so that init and the first action (which runs at version 0) do not share a random stream.
      const state = game.init(playerIds.map(String), this.ctx(seed, -1));
      const deadline = game.getTurn(state).deadline;
      const id = await withTx(this.pool, (db) =>
        insertMatch(db, {
          groupId,
          gameId: game.manifest.id,
          seed,
          state,
          deadlineMs: deadline,
          playerIds,
        }),
      );

      const match: ActiveMatch = {
        id,
        groupId,
        game,
        seed,
        state,
        version: 0,
        players: [...playerIds],
        timer: null,
        queue: Promise.resolve(),
      };
      this.active.set(groupId, match);
      this.schedule(match);
      this.broadcast(match, 'active');
    } catch (err) {
      this.log.error('Failed to start match', { groupId, err });
      this.hub.broadcastEach(groupId, () => JSON.stringify({ type: 'error', code: 'match_failed' }));
      this.hub.endMatch(groupId);
    }
  }

  /** Restore running matches after a restart. Call once before accepting connections. */
  async recover(): Promise<number> {
    const rows = await loadActiveMatches(this.pool);
    let restored = 0;

    for (const row of rows) {
      const game = this.games.get(row.gameId);
      if (!game) {
        this.log.error('Aborting match of an unknown game', { matchId: row.id, gameId: row.gameId });
        await abortMatch(this.pool, row.id, 'unknown_game');
        continue;
      }

      const match: ActiveMatch = {
        id: row.id,
        groupId: row.groupId,
        game,
        seed: row.seed,
        state: row.state,
        version: row.version,
        players: row.players.map((p) => p.userId),
        timer: null,
        queue: Promise.resolve(),
      };

      try {
        game.getTurn(match.state); // fail early on a state the game cannot read
      } catch (err) {
        this.log.error('Aborting match with unreadable state', { matchId: row.id, err });
        await abortMatch(this.pool, row.id, 'unreadable_state');
        continue;
      }

      this.active.set(row.groupId, match);
      this.hub.restoreMatch(row.groupId, row.players);
      this.schedule(match, this.recoveryGraceMs);
      restored++;
    }
    return restored;
  }

  /** Stop all timers (server shutdown). State is already persisted after every change. */
  stop(): void {
    this.stopped = true;
    for (const match of this.active.values()) this.clearTimer(match);
  }

  activeCount(): number {
    return this.active.size;
  }

  // -------------------------------------------------------------------------
  // Player input
  // -------------------------------------------------------------------------

  handleAction(groupId: number, userId: number, raw: unknown): Promise<ActionOutcome> {
    const match = this.active.get(groupId);
    if (!match) return Promise.resolve({ ok: false, error: 'no_match' });
    if (!match.players.includes(userId)) return Promise.resolve({ ok: false, error: 'not_a_player' });
    // Somebody who is out of the game only watches and cannot act any more.
    if (!this.isPlaying(match, userId)) return Promise.resolve({ ok: false, error: 'not_a_player' });

    // Note: no await before enqueue, so actions keep the order they arrived in.
    return this.enqueue(match, async () => {
      if (this.active.get(groupId) !== match) return { ok: false, error: 'no_match' };

      let next;
      try {
        const action = match.game.parseAction(raw);
        if (action === null) return { ok: false, error: 'bad_action' };
        const result = match.game.applyAction(match.state, String(userId), action, this.ctxFor(match));
        if (!result.ok) return { ok: false, error: result.error };
        next = result.state;
      } catch (err) {
        this.log.error('Game threw while applying an action', { matchId: match.id, err });
        return { ok: false, error: 'internal' };
      }
      return this.commitForPlayer(match, next);
    });
  }

  /** A player resigns. For the game this is `onPlayerLeave`, normally a loss. */
  handleLeave(groupId: number, userId: number): Promise<ActionOutcome> {
    const match = this.active.get(groupId);
    if (!match) return Promise.resolve({ ok: false, error: 'no_match' });
    if (!match.players.includes(userId)) return Promise.resolve({ ok: false, error: 'not_a_player' });

    return this.enqueue(match, async () => {
      if (this.active.get(groupId) !== match) return { ok: false, error: 'no_match' };

      let next;
      try {
        next = match.game.onPlayerLeave(match.state, String(userId), this.ctxFor(match));
      } catch (err) {
        this.log.error('Game threw in onPlayerLeave', { matchId: match.id, err });
        return { ok: false, error: 'internal' };
      }
      if (next === match.state) return { ok: true };
      return this.commitForPlayer(match, next);
    });
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private enqueue<T>(match: ActiveMatch, fn: () => Promise<T>): Promise<T> {
    const run = match.queue.then(fn, fn);
    match.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private ctx(seed: number, step: number): GameContext {
    return { rng: createRng(stepSeed(seed, step)), now: this.now() };
  }

  private ctxFor(match: ActiveMatch): GameContext {
    return this.ctx(match.seed, match.version);
  }

  private async commitForPlayer(match: ActiveMatch, next: unknown): Promise<ActionOutcome> {
    try {
      const result = await this.commit(match, next);
      return result === 'committed' ? { ok: true } : { ok: false, error: 'match_aborted' };
    } catch (err) {
      this.log.error('Failed to commit match state', { matchId: match.id, err });
      return { ok: false, error: 'internal' };
    }
  }

  /**
   * Persist `next` as the new state, then publish it. Memory is only updated after
   * the write succeeds, so a failed write leaves the match exactly as it was.
   */
  private async commit(match: ActiveMatch, next: unknown): Promise<'committed' | 'aborted'> {
    const outcome = match.game.getOutcome(next);

    if (!outcome) {
      const ok = await updateMatchState(this.pool, {
        matchId: match.id,
        expectedVersion: match.version,
        state: next,
        deadlineMs: match.game.getTurn(next).deadline,
      });
      if (!ok) throw new Error('Match version conflict');

      match.state = next;
      match.version++;
      this.schedule(match);
      this.broadcast(match, 'active');
      return 'committed';
    }

    let result: MatchResult;
    try {
      result = this.normalizeOutcome(match, outcome);
    } catch (err) {
      this.log.error('Game returned an invalid outcome', { matchId: match.id, err });
      await this.abort(match, 'invalid_outcome');
      return 'aborted';
    }

    const finished: FinishedMatch = {
      matchId: match.id,
      groupId: match.groupId,
      gameId: match.game.manifest.id,
      ratingWeight: match.game.manifest.ratingWeight,
      placements: result.placements,
      stats: result.stats,
    };
    let ratings: RatingChange[] = [];
    const ok = await withTx(this.pool, async (db) => {
      const stored = await finishMatch(db, {
        matchId: match.id,
        expectedVersion: match.version,
        state: next,
        outcome: result,
        placements: result.placements,
      });
      if (!stored || !this.rate) return stored;
      // A rating failure must not lose the result: undo only the rating part.
      await db.query('SAVEPOINT rating');
      try {
        ratings = await this.rate(db, finished);
        await db.query('RELEASE SAVEPOINT rating');
      } catch (err) {
        await db.query('ROLLBACK TO SAVEPOINT rating');
        this.log.error('Rating failed, match recorded without it', { matchId: match.id, err });
        ratings = [];
      }
      return true;
    });
    if (!ok) throw new Error('Match version conflict');
    if (ratings.length > 0) {
      result = { ...result, ratings };
      finished.ratings = ratings;
    }

    match.state = next;
    match.version++;
    this.clearTimer(match);
    this.active.delete(match.groupId);
    this.broadcast(match, 'finished', result);

    try {
      await this.onMatchFinished?.(finished);
    } catch (err) {
      this.log.error('onMatchFinished failed', { matchId: match.id, err });
    }

    this.hub.endMatch(match.groupId);
    return 'committed';
  }

  /** Check the game's outcome covers every player exactly once and convert ids. */
  private normalizeOutcome(match: ActiveMatch, outcome: GameOutcome): MatchResult {
    const expected = new Set(match.players.map(String));
    const seen = new Set<string>();
    const placements: MatchResult['placements'] = [];

    for (const p of outcome.placements) {
      const valid =
        expected.has(p.playerId) && !seen.has(p.playerId) && Number.isInteger(p.place) && p.place >= 1;
      if (!valid) throw new Error(`Invalid placement for player ${p.playerId}`);
      seen.add(p.playerId);
      placements.push({ userId: Number(p.playerId), place: p.place });
    }
    if (seen.size !== expected.size) throw new Error('Outcome does not rank every player');
    return { placements, stats: outcome.stats };
  }

  private async abort(match: ActiveMatch, reason: string): Promise<void> {
    this.clearTimer(match);
    this.active.delete(match.groupId);
    try {
      await abortMatch(this.pool, match.id, reason);
    } catch (err) {
      this.log.error('Failed to record aborted match', { matchId: match.id, err });
    }
    this.hub.broadcastEach(match.groupId, () =>
      JSON.stringify({ type: 'match', match: { id: match.id, status: 'aborted', reason } }),
    );
    this.hub.endMatch(match.groupId);
  }

  // -------------------------------------------------------------------------
  // Turn deadlines
  // -------------------------------------------------------------------------

  /** (Re)arm the timer for the game's current deadline. `minDelayMs` floors the wait. */
  private schedule(match: ActiveMatch, minDelayMs = 0): void {
    this.clearTimer(match);
    if (this.stopped) return;

    let deadline: number | null;
    try {
      deadline = match.game.getTurn(match.state).deadline;
    } catch (err) {
      this.log.error('Game threw in getTurn', { matchId: match.id, err });
      return;
    }
    if (deadline === null) return;

    const delay = Math.min(
      Math.max(deadline - this.now(), minDelayMs, MIN_TIMER_DELAY_MS),
      MAX_TIMER_DELAY_MS,
    );
    const version = match.version;
    match.timer = this.scheduler.set(() => {
      match.timer = null;
      void this.onDeadline(match, version);
    }, delay);
  }

  private clearTimer(match: ActiveMatch): void {
    if (match.timer !== null) {
      this.scheduler.clear(match.timer);
      match.timer = null;
    }
  }

  private onDeadline(match: ActiveMatch, scheduledVersion: number): Promise<void> {
    return this.enqueue(match, async () => {
      // A move may have been committed while this callback waited in the queue.
      if (this.active.get(match.groupId) !== match || match.version !== scheduledVersion) return;

      let next: unknown;
      try {
        const turn = match.game.getTurn(match.state);
        // The timer was shortened to the platform maximum (or fired early): wait out the rest.
        if (turn.deadline !== null && turn.deadline > this.now()) {
          this.schedule(match);
          return;
        }

        const ctx = this.ctxFor(match);
        next = match.state;
        for (const playerId of turn.active) {
          next = match.game.onTimeout(next, playerId, ctx);
          if (match.game.getOutcome(next)) break;
        }
      } catch (err) {
        this.log.error('Game threw in onTimeout', { matchId: match.id, err });
        await this.abort(match, 'timeout_error');
        return;
      }

      if (next === match.state) {
        this.log.error('Game did not change state on timeout', { matchId: match.id });
        await this.abort(match, 'timeout_no_progress');
        return;
      }

      try {
        await this.commit(match, next);
      } catch (err) {
        // Most likely a transient database problem: keep the match and try again.
        this.log.error('Failed to commit timeout, will retry', { matchId: match.id, err });
        this.schedule(match, RETRY_DELAY_MS);
      }
    });
  }

  // -------------------------------------------------------------------------
  // Publishing
  // -------------------------------------------------------------------------

  private broadcast(match: ActiveMatch, status: MatchStatus, result?: MatchResult): void {
    this.hub.broadcastEach(match.groupId, (userId) => this.message(match, userId, status, result));
  }

  private sendCurrent(groupId: number, userId: number, conn: Connection): void {
    const match = this.active.get(groupId);
    if (!match) return;
    const payload = this.message(match, userId, 'active');
    if (payload !== null) conn.send(payload);
  }

  /** The `match` message for one viewer; players see their own view, everyone else a spectator view. */
  /** Whether the user still takes part in the match: they sit at the table and are not out of the game. */
  private isPlaying(match: ActiveMatch, userId: number): boolean {
    if (!match.players.includes(userId)) return false;
    try {
      return !(match.game.isSpectating?.(match.state, String(userId)) ?? false);
    } catch (err) {
      this.log.error('Game threw in isSpectating', { matchId: match.id, userId, err });
      return true;
    }
  }

  /** How many of the connected users watch the match: everybody online who is not playing it. */
  private watchers(match: ActiveMatch, onlineUserIds: number[]): number {
    let n = 0;
    for (const id of onlineUserIds) if (!this.isPlaying(match, id)) n++;
    return n;
  }

  private message(
    match: ActiveMatch,
    userId: number,
    status: MatchStatus,
    result?: MatchResult,
  ): string | null {
    try {
      // A player who has left or is out of the game becomes a spectator for real: no seat, and the
      // public view of the table. The result (places, rating) still reaches them by user id.
      const seat = this.isPlaying(match, userId) ? match.players.indexOf(userId) : -1;
      const turn = match.game.getTurn(match.state);
      return JSON.stringify({
        type: 'match',
        match: {
          id: match.id,
          gameId: match.game.manifest.id,
          status,
          version: match.version,
          players: match.players,
          seat: seat === -1 ? null : seat,
          view: match.game.getView(match.state, seat === -1 ? null : String(userId)),
          turn: {
            active: turn.active.map(Number),
            deadline: turn.deadline,
            // Full length of one turn, so a client can draw how much of it has passed.
            timeoutMs: match.game.manifest.turnTimeoutMs,
          },
          // Only a count: who is out of the game is already in the view, nothing new leaks.
          watchers: this.watchers(match, this.hub.onlineUsers(match.groupId)),
          serverTime: this.now(),
          ...(result ? { outcome: result } : {}),
        },
      });
    } catch (err) {
      this.log.error('Failed to build match view', { matchId: match.id, userId, err });
      return null;
    }
  }
}
