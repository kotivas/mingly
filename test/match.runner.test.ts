import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { abortMatch, insertMatch } from '../src/db/matches.js';
import { upsertGroup, upsertUser } from '../src/db/repo.js';
import { createDefaultRegistry } from '../src/games/index.js';
import { GameRegistry, type AnyGameModule } from '../src/games/plugin.js';
import { LobbyHub } from '../src/lobby/hub.js';
import type { LobbyUser } from '../src/lobby/room.js';
import { MatchRunner, type FinishedMatch } from '../src/match/runner.js';
import { TEST_DATABASE_URL, createTestDb, type TestDb } from './helpers/db.js';
import { brokenGame, numberDuel } from './helpers/games.js';
import { FakeConn, ManualScheduler, tick, until } from './helpers/runtime.js';

const T0 = 1_000_000;

interface Base {
  pool: TestDb['pool'];
  groupId: number;
  users: LobbyUser[];
  clock: { now: number };
}

interface Runtime extends Base {
  hub: LobbyHub;
  runner: MatchRunner;
  sched: ManualScheduler;
  finished: FinishedMatch[];
  errors: unknown[][];
  conns: Map<number, FakeConn>;
}

function registryOf(...games: AnyGameModule[]): GameRegistry {
  const r = new GameRegistry();
  for (const g of games) r.register(g);
  return r;
}

function makeRuntime(
  base: Base,
  over: { games?: GameRegistry; gameId?: string; limits?: { min: number; max: number }; startDelayMs?: number } = {},
): Runtime {
  const sched = new ManualScheduler();
  const finished: FinishedMatch[] = [];
  const errors: unknown[][] = [];
  const games = over.games ?? createDefaultRegistry();
  const gameId = over.gameId ?? 'tictactoe';
  const m = games.require(gameId).manifest;

  const hub = new LobbyHub({
    limits: over.limits ?? { min: m.minPlayers, max: m.maxPlayers },
    now: () => base.clock.now,
  });
  const runner = new MatchRunner({
    pool: base.pool,
    hub,
    games,
    gameId,
    startDelayMs: over.startDelayMs,
    now: () => base.clock.now,
    scheduler: sched,
    onMatchFinished: (match) => {
      finished.push(match);
    },
    log: { error: (...a: unknown[]) => errors.push(a), warn: () => undefined },
  });
  return { ...base, hub, runner, sched, finished, errors, conns: new Map() };
}

function join(rt: Runtime, i: number): FakeConn {
  const conn = new FakeConn();
  rt.hub.connect(rt.groupId, rt.users[i]!, conn);
  rt.conns.set(rt.users[i]!.userId, conn);
  return conn;
}

/** Connect the given users, press Ready for each, and wait until the match is live for all. */
async function startMatch(rt: Runtime, indices: number[] = [0, 1]): Promise<FakeConn[]> {
  const conns = indices.map((i) => join(rt, i));
  for (const c of conns) rt.hub.setReady(c, true);
  await until(
    () => rt.runner.activeCount() === 1 && conns.every((c) => c.match),
    'match to start',
  );
  return conns;
}

const id = (rt: Runtime, i: number) => rt.users[i]!.userId;
const move = (rt: Runtime, userId: number, cell: number) =>
  rt.runner.handleAction(rt.groupId, userId, { type: 'place', cell });
const pick = (rt: Runtime, userId: number, n: number) =>
  rt.runner.handleAction(rt.groupId, userId, { type: 'pick', n });

/** In a tic-tac-toe match: who moves first (X) and who moves second (O). */
function xo(rt: Runtime, conn: FakeConn): { x: number; o: number } {
  const x = conn.match.turn.active[0] as number;
  const o = (conn.match.players as number[]).find((p) => p !== x)!;
  return { x, o };
}

describe.skipIf(!TEST_DATABASE_URL)('MatchRunner (postgres)', () => {
  let db: TestDb;
  let base: Base;
  let rt: Runtime;

  const matchRow = async () => (await db.pool.query('SELECT * FROM matches ORDER BY id DESC LIMIT 1')).rows[0];
  const reason = (r: any) => r?.outcome?.reason;

  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(async () => {
    await db.drop();
  });

  beforeEach(async () => {
    await db.pool.query('TRUNCATE users, groups, group_members, matches, match_players RESTART IDENTITY CASCADE');
    const { group } = await upsertGroup(db.pool, { telegramChatId: -100123, title: 'G', createdByTelegramId: 1 });
    const users: LobbyUser[] = [];
    for (let i = 1; i <= 4; i++) {
      const u = await upsertUser(db.pool, {
        id: i,
        firstName: `P${i}`,
        lastName: null,
        username: null,
        languageCode: null,
        photoUrl: null,
        allowsWriteToPm: false,
      });
      users.push({ userId: u.id, firstName: u.firstName, lastName: null, username: null, photoUrl: null, tag: null, isAdmin: false });
    }
    base = { pool: db.pool, groupId: group.id, users, clock: { now: T0 } };
    rt = makeRuntime(base);
  });

  // -------------------------------------------------------------------------
  describe('starting a match', () => {
    it('waits after a vote, so that the clients can show the chosen game, and not otherwise', async () => {
      rt = makeRuntime(base, { startDelayMs: 1000 });
      const conns = [join(rt, 0), join(rt, 1)];
      const players = [id(rt, 0), id(rt, 1)];

      const voted = rt.runner.start(rt.groupId, players, 'tictactoe', true);
      await tick();
      expect(rt.runner.activeCount()).toBe(0);
      expect(rt.sched.delays).toEqual([1000]);
      rt.sched.fireAll();
      await voted;
      expect(rt.runner.activeCount()).toBe(1);
      expect(conns[0]!.match.gameId).toBe('tictactoe');
    });

    it('starts at once when the game was not voted for', async () => {
      rt = makeRuntime(base, { startDelayMs: 1000 });
      join(rt, 0);
      join(rt, 1);
      await rt.runner.start(rt.groupId, [id(rt, 0), id(rt, 1)], 'tictactoe', false);
      expect(rt.runner.activeCount()).toBe(1);
      expect(rt.sched.delays).not.toContain(1000);
    });

    it('persists the match, seats players in Ready order and sends each viewer their view', async () => {
      const spectator = join(rt, 2);
      const [a, b] = await startMatch(rt, [1, 0]); // user 1 pressed Ready first

      const row = await matchRow();
      expect(row).toMatchObject({ group_id: rt.groupId, game_id: 'tictactoe', status: 'active', version: 0 });
      expect(Number.isInteger(row.seed)).toBe(true);
      expect(row.state.status).toBe('playing');

      const seats = await db.pool.query('SELECT user_id, seat, place FROM match_players ORDER BY seat');
      expect(seats.rows).toEqual([
        { user_id: id(rt, 1), seat: 0, place: null },
        { user_id: id(rt, 0), seat: 1, place: null },
      ]);

      expect(a!.match).toMatchObject({
        gameId: 'tictactoe',
        status: 'active',
        version: 0,
        players: [id(rt, 1), id(rt, 0)],
        seat: 0,
        serverTime: T0,
      });
      expect(b!.match.seat).toBe(1);
      expect(['X', 'O']).toContain(a!.match.view.yourMark);
      expect(a!.match.view.yourMark).not.toBe(b!.match.view.yourMark);
      expect(a!.match.turn.deadline).toBe(T0 + 60_000);
      expect(a!.match.turn.timeoutMs).toBe(60_000);
      expect(a!.match.turn.active).toHaveLength(1);

      expect(spectator.match.seat).toBeNull();
      expect(spectator.match.view.yourMark).toBeNull();
      expect(rt.sched.delays).toEqual([60_000]);
    });

    it('seeds the first-mover choice from the stored match seed', async () => {
      const [a] = await startMatch(rt);
      const row = await matchRow();
      const stored = row.state.players[0];
      expect(String(a!.match.turn.active[0])).toBe(stored);
    });

    it('returns the room to the lobby and tells players when the game cannot start', async () => {
      const games = registryOf(brokenGame('explodes', { init: () => { throw new Error('boom'); } }));
      rt = makeRuntime(base, { games, gameId: 'explodes' });
      const conns = [join(rt, 0), join(rt, 1)];
      for (const c of conns) rt.hub.setReady(c, true);
      await until(() => conns.every((c) => c.errors.includes('match_failed')), 'match_failed');

      expect(conns[0]!.lobby.phase).toBe('lobby');
      expect((await db.pool.query('SELECT 1 FROM matches')).rowCount).toBe(0);
      expect(rt.errors.length).toBeGreaterThan(0);
      expect(rt.runner.activeCount()).toBe(0);
    });

    it('refuses a player count the game does not support', async () => {
      // Hub allows 2-3 players, tic-tac-toe only 2: three ready players must not start.
      rt = makeRuntime(base, { limits: { min: 2, max: 3 } });
      const conns = [join(rt, 0), join(rt, 1), join(rt, 2)];
      for (const c of conns) rt.hub.setReady(c, true);
      await until(() => conns.every((c) => c.errors.includes('match_failed')), 'match_failed');
      expect(conns[0]!.lobby.phase).toBe('lobby');
    });

    it('survives a database failure on start and works again afterwards', async () => {
      await db.pool.query('ALTER TABLE matches RENAME TO matches_off');
      const conns = [join(rt, 0), join(rt, 1)];
      for (const c of conns) rt.hub.setReady(c, true);
      await until(() => conns.every((c) => c.errors.includes('match_failed')), 'match_failed');
      expect(conns[0]!.lobby.phase).toBe('lobby');
      await db.pool.query('ALTER TABLE matches_off RENAME TO matches');

      for (const c of conns) rt.hub.setReady(c, true);
      await until(() => rt.runner.activeCount() === 1, 'second attempt to start');
    });

    it('allows only one active match per group at the database level', async () => {
      const args = { groupId: rt.groupId, gameId: 'tictactoe', seed: 1, state: {}, deadlineMs: null, playerIds: [id(rt, 0), id(rt, 1)] };
      await insertMatch(db.pool, args);
      await expect(insertMatch(db.pool, args)).rejects.toMatchObject({ code: '23505' });
    });
  });

  // -------------------------------------------------------------------------
  describe('actions', () => {
    it('applies a move, persists it, bumps the version and shows both players the new board', async () => {
      const [a, b] = await startMatch(rt);
      const { x, o } = xo(rt, a!);
      rt.clock.now += 5_000;

      expect(await move(rt, x, 4)).toEqual({ ok: true });

      const row = await matchRow();
      expect(row.version).toBe(1);
      expect(row.state.board[4]).toBe(0);
      for (const c of [a!, b!]) {
        expect(c.match.version).toBe(1);
        expect(c.match.view.board[4]).toBe('X');
        expect(c.match.turn.active).toEqual([o]);
        expect(c.match.turn.deadline).toBe(T0 + 5_000 + 60_000);
      }
    });

    it('re-arms the deadline timer after every move and drops the old one', async () => {
      const [a] = await startMatch(rt);
      const { x, o } = xo(rt, a!);
      expect(rt.sched.pending).toBe(1);
      rt.clock.now += 10_000;
      await move(rt, x, 0);
      await move(rt, o, 1);
      expect(rt.sched.pending).toBe(1);
      expect(rt.sched.delays).toEqual([60_000]);
    });

    it('rejects bad input without touching state', async () => {
      const [a] = await startMatch(rt);
      const { x, o } = xo(rt, a!);
      await move(rt, x, 4);

      expect(await move(rt, x, 0)).toEqual({ ok: false, error: 'not_your_turn' });
      expect(await move(rt, o, 4)).toEqual({ ok: false, error: 'cell_taken' });
      expect(await rt.runner.handleAction(rt.groupId, o, { type: 'place', cell: 99 })).toEqual({ ok: false, error: 'bad_action' });
      expect(await rt.runner.handleAction(rt.groupId, o, undefined)).toEqual({ ok: false, error: 'bad_action' });
      expect(await rt.runner.handleAction(rt.groupId, id(rt, 2), { type: 'place', cell: 0 })).toEqual({ ok: false, error: 'not_a_player' });
      expect(await rt.runner.handleAction(9999, o, { type: 'place', cell: 0 })).toEqual({ ok: false, error: 'no_match' });

      expect((await matchRow()).version).toBe(1);
    });

    it('serializes simultaneous actions: only the first of two racing moves wins', async () => {
      const [a] = await startMatch(rt);
      const { x, o } = xo(rt, a!);

      const results = await Promise.all([move(rt, x, 0), move(rt, x, 1), move(rt, o, 0)]);
      expect(results).toEqual([
        { ok: true },
        { ok: false, error: 'not_your_turn' },
        { ok: false, error: 'cell_taken' },
      ]);
      const row = await matchRow();
      expect(row.version).toBe(1);
      expect(row.state.board.filter((c: unknown) => c !== null)).toHaveLength(1);
    });

    it('keeps in-memory state unchanged when persisting fails, and recovers afterwards', async () => {
      const [a, b] = await startMatch(rt);
      const { x, o } = xo(rt, a!);
      await move(rt, x, 0);

      await db.pool.query('ALTER TABLE matches RENAME TO matches_off');
      expect(await move(rt, o, 1)).toEqual({ ok: false, error: 'internal' });
      await db.pool.query('ALTER TABLE matches_off RENAME TO matches');

      // Nothing leaked to clients or memory: it is still O's turn and cell 1 is free.
      expect(a!.match.view.board[1]).toBeNull();
      expect(b!.match.version).toBe(1);
      expect(await move(rt, o, 1)).toEqual({ ok: true });
      expect((await matchRow()).version).toBe(2);
    });

    it('sends updates to every open connection of a player', async () => {
      const [a] = await startMatch(rt);
      const second = join(rt, 0); // same user, second device
      const { x } = xo(rt, a!);
      await move(rt, x, 4);
      expect(second.match.version).toBe(1);
    });

    it('turns a throwing game into an error reply and keeps the match alive', async () => {
      const games = registryOf(brokenGame('thrower', { applyAction: () => { throw new Error('boom'); } }));
      rt = makeRuntime(base, { games, gameId: 'thrower' });
      await startMatch(rt);
      expect(await pick(rt, id(rt, 0), 5)).toEqual({ ok: false, error: 'internal' });
      expect(rt.errors.length).toBeGreaterThan(0);
      expect(rt.runner.activeCount()).toBe(1);
      expect((await matchRow()).version).toBe(0);
    });
  });

  // -------------------------------------------------------------------------
  describe('finishing', () => {
    async function playToWin(a: FakeConn) {
      const { x, o } = xo(rt, a);
      for (const [who, cell] of [[x, 0], [o, 3], [x, 1], [o, 4], [x, 2]] as const) {
        expect(await move(rt, who, cell)).toEqual({ ok: true });
      }
      return { x, o };
    }

    it('records the result, tells everyone, calls the hook and returns the room to the lobby', async () => {
      const spectator = join(rt, 2);
      const [a, b] = await startMatch(rt);
      const { x, o } = await playToWin(a!);

      const row = await matchRow();
      expect(row.status).toBe('finished');
      expect(row.finished_at).not.toBeNull();
      expect(row.outcome.placements).toEqual(
        expect.arrayContaining([{ userId: x, place: 1 }, { userId: o, place: 2 }]),
      );
      const places = await db.pool.query('SELECT user_id, place FROM match_players ORDER BY place');
      expect(places.rows).toEqual([{ user_id: x, place: 1 }, { user_id: o, place: 2 }]);

      for (const c of [a!, b!, spectator]) {
        expect(c.match.status).toBe('finished');
        expect(c.match.outcome.placements).toEqual(
          expect.arrayContaining([{ userId: x, place: 1 }, { userId: o, place: 2 }]),
        );
        expect(c.match.turn).toEqual({ active: [], deadline: null, timeoutMs: 60_000 });
        await until(() => c.lobby?.phase === 'lobby', 'lobby phase');
      }

      expect(rt.finished).toEqual([
        {
          matchId: row.id,
          groupId: rt.groupId,
          gameId: 'tictactoe',
          ratingWeight: 0.5,
          placements: expect.arrayContaining([{ userId: x, place: 1 }, { userId: o, place: 2 }]),
        },
      ]);
      expect(rt.runner.activeCount()).toBe(0);
      expect(rt.sched.pending).toBe(0);
    });

    it('rejects actions after the match ended', async () => {
      const [a] = await startMatch(rt);
      const { o } = await playToWin(a!);
      expect(await move(rt, o, 8)).toEqual({ ok: false, error: 'no_match' });
    });

    it('lets the same players start the next match right away', async () => {
      const [a, b] = await startMatch(rt);
      await playToWin(a!);
      await until(() => a!.lobby.phase === 'lobby', 'lobby');
      rt.hub.setReady(a!, true);
      rt.hub.setReady(b!, true);
      await until(() => rt.runner.activeCount() === 1, 'second match');
      expect((await db.pool.query('SELECT 1 FROM matches')).rowCount).toBe(2);
      expect((await db.pool.query("SELECT 1 FROM matches WHERE status = 'active'")).rowCount).toBe(1);
    });

    it('records a draw with both players in first place', async () => {
      const [a] = await startMatch(rt);
      const { x, o } = xo(rt, a!);
      // X: 0 2 3 7 8 and O: 1 4 5 6 give a full board without a line.
      const seq = [[x, 0], [o, 1], [x, 2], [o, 4], [x, 3], [o, 5], [x, 7], [o, 6], [x, 8]] as const;
      for (const [who, cell] of seq) expect(await move(rt, who, cell)).toEqual({ ok: true });
      const places = await db.pool.query('SELECT place FROM match_players');
      expect(places.rows.map((r) => r.place)).toEqual([1, 1]);
    });

    it('a failing onMatchFinished hook does not block returning to the lobby', async () => {
      rt = makeRuntime(base);
      (rt.runner as any).onMatchFinished = async () => {
        throw new Error('rating service down');
      };
      const [a] = await startMatch(rt);
      await playToWin(a!);
      await until(() => a!.lobby.phase === 'lobby', 'lobby');
      expect(rt.errors.some((e) => String(e[0]).includes('onMatchFinished'))).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  describe('turn deadlines', () => {
    it('forfeits the player whose time ran out', async () => {
      const [a, b] = await startMatch(rt);
      const { x, o } = xo(rt, a!);

      rt.clock.now += 60_000;
      rt.sched.fireAll();
      await until(() => rt.finished.length === 1, 'timeout to finish the match');

      expect(rt.finished[0]!.placements).toEqual(
        expect.arrayContaining([{ userId: o, place: 1 }, { userId: x, place: 2 }]),
      );
      expect((await matchRow()).status).toBe('finished');
      expect(b!.match.status).toBe('finished');
      await until(() => a!.lobby.phase === 'lobby', 'lobby');
    });

    it('ignores a stale timer whose move already happened', async () => {
      const [a] = await startMatch(rt);
      const { x } = xo(rt, a!);
      const stale = rt.sched.history[0]!.fn;

      await move(rt, x, 4);
      stale();
      await tick();

      expect(rt.runner.activeCount()).toBe(1);
      expect((await matchRow()).status).toBe('active');
      expect((await matchRow()).version).toBe(1);
    });

    it('a move that arrives just before the deadline callback wins the race', async () => {
      const [a] = await startMatch(rt);
      const { x } = xo(rt, a!);
      rt.clock.now += 60_000;

      const timeout = rt.sched.history[0]!.fn;
      const moving = move(rt, x, 4); // queued first
      timeout(); // fires while the move is still being committed
      await moving;
      await tick();

      expect(rt.finished).toHaveLength(0);
      expect((await matchRow()).status).toBe('active');
    });

    it('retries after a transient database failure instead of freezing the match', async () => {
      await startMatch(rt);
      await db.pool.query('ALTER TABLE matches RENAME TO matches_off');
      rt.clock.now += 60_000;
      rt.sched.fireAll();
      await until(() => rt.sched.pending === 1, 'retry timer');
      expect(rt.sched.delays[0]).toBeGreaterThanOrEqual(5_000);
      expect(rt.finished).toHaveLength(0);

      await db.pool.query('ALTER TABLE matches_off RENAME TO matches');
      rt.sched.fireAll();
      await until(() => rt.finished.length === 1, 'forfeit after retry');
    });

    it('splits waits longer than the timer maximum instead of forfeiting instantly', async () => {
      const DAY = 86_400_000;
      const MAX = 2 ** 31 - 1; // setTimeout turns anything larger into 1 ms
      const games = registryOf(
        brokenGame('slow', {
          init: (players: string[], ctx: { now: number }) => ({
            ...numberDuel.init(players, ctx as never),
            deadline: ctx.now + 60 * DAY,
          }),
        }),
      );
      rt = makeRuntime(base, { games, gameId: 'slow' });
      const [a] = await startMatch(rt);
      expect(rt.sched.delays).toEqual([MAX]);

      // Two timers fire with the real deadline still ahead: nothing may happen except re-arming.
      rt.clock.now += MAX;
      rt.sched.fireAll();
      await until(() => rt.sched.pending === 1, 're-armed timer');
      expect(rt.sched.delays).toEqual([MAX]);

      rt.clock.now += MAX;
      rt.sched.fireAll();
      await until(() => rt.sched.pending === 1, 're-armed timer');
      expect(rt.sched.delays).toEqual([60 * DAY - 2 * MAX]);
      expect(rt.runner.activeCount()).toBe(1);
      expect(rt.finished).toHaveLength(0);

      rt.clock.now += 60 * DAY - 2 * MAX;
      rt.sched.fireAll();
      await until(() => rt.finished.length === 1, 'timeout at the real deadline');
      expect(a!.match.status).toBe('finished');
    });

    it('re-arms instead of forfeiting when a timer fires before the real deadline', async () => {
      await startMatch(rt);
      rt.clock.now += 59_999;
      rt.sched.fireAll();
      await until(() => rt.sched.pending === 1, 're-armed timer');
      expect(rt.finished).toHaveLength(0);
      expect(rt.runner.activeCount()).toBe(1);
      expect(rt.sched.delays).toEqual([250]);

      rt.clock.now += 1;
      rt.sched.fireAll();
      await until(() => rt.finished.length === 1, 'forfeit at the deadline');
    });

    it('aborts the match when a game ignores the timeout', async () => {
      const games = registryOf(brokenGame('noop', { onTimeout: (s: unknown) => s }));
      rt = makeRuntime(base, { games, gameId: 'noop' });
      const [a] = await startMatch(rt);
      rt.clock.now += 30_000;
      rt.sched.fireAll();
      await until(() => a!.match.status === 'aborted', 'abort');

      expect(reason(await matchRow())).toBe('timeout_no_progress');
      expect((await matchRow()).status).toBe('aborted');
      expect(rt.finished).toHaveLength(0);
      await until(() => a!.lobby.phase === 'lobby', 'lobby');
    });

    it('aborts the match when a game throws in onTimeout', async () => {
      const games = registryOf(brokenGame('thrower2', { onTimeout: () => { throw new Error('boom'); } }));
      rt = makeRuntime(base, { games, gameId: 'thrower2' });
      const [a] = await startMatch(rt);
      rt.clock.now += 30_000;
      rt.sched.fireAll();
      await until(() => a!.match.status === 'aborted', 'abort');
      expect(reason(await matchRow())).toBe('timeout_error');
    });

    it('aborts instead of recording a result when a game returns an invalid outcome', async () => {
      const games = registryOf(
        brokenGame('badoutcome', {
          getOutcome: (s: any) => (s.done ? { placements: [{ playerId: Object.keys(s.picks)[0]!, place: 1 }] } : null),
        }),
      );
      rt = makeRuntime(base, { games, gameId: 'badoutcome' });
      const [a] = await startMatch(rt);
      await pick(rt, id(rt, 0), 5);
      expect(await pick(rt, id(rt, 1), 6)).toEqual({ ok: false, error: 'match_aborted' });

      expect(reason(await matchRow())).toBe('invalid_outcome');
      expect(rt.finished).toHaveLength(0);
      await until(() => a!.lobby.phase === 'lobby', 'lobby');
      expect((await db.pool.query('SELECT place FROM match_players WHERE place IS NOT NULL')).rowCount).toBe(0);
    });
  });

  // -------------------------------------------------------------------------
  describe('resigning', () => {
    it('counts leaving as a loss', async () => {
      const [a, b] = await startMatch(rt);
      const { x, o } = xo(rt, a!);

      expect(await rt.runner.handleLeave(rt.groupId, o)).toEqual({ ok: true });
      expect(rt.finished[0]!.placements).toEqual(
        expect.arrayContaining([{ userId: x, place: 1 }, { userId: o, place: 2 }]),
      );
      expect(b!.match.status).toBe('finished');
    });

    it('rejects leaving for non-players and when there is no match', async () => {
      await startMatch(rt);
      expect(await rt.runner.handleLeave(rt.groupId, id(rt, 3))).toEqual({ ok: false, error: 'not_a_player' });
      expect(await rt.runner.handleLeave(4242, id(rt, 0))).toEqual({ ok: false, error: 'no_match' });
    });

    it('turns a player who has left into a real spectator: no seat, the public view, no actions', async () => {
      rt = makeRuntime(base, { gameId: 'blackjack' });
      const [a, b] = await startMatch(rt, [0, 1, 2]);
      const leaver = id(rt, 0);
      expect(typeof a!.match.seat).toBe('number');
      expect(a!.match.view.you).toBe(String(leaver));

      expect(await rt.runner.handleLeave(rt.groupId, leaver)).toEqual({ ok: true });
      await until(() => a!.match.seat === null, 'the leaver to become a spectator');
      expect(a!.match.view.you).toBeNull();
      expect(a!.match.players).toContain(leaver); // still in the match for the result
      expect(await rt.runner.handleAction(rt.groupId, leaver, { type: 'stand' })).toEqual({ ok: false, error: 'not_a_player' });

      // The others are still players.
      expect(typeof b!.match.seat).toBe('number');
      expect(b!.match.view.you).toBe(String(id(rt, 1)));
    });

    it('leaving twice is harmless', async () => {
      const [a] = await startMatch(rt);
      const { o } = xo(rt, a!);
      await rt.runner.handleLeave(rt.groupId, o);
      expect(await rt.runner.handleLeave(rt.groupId, o)).toEqual({ ok: false, error: 'no_match' });
      expect(rt.finished).toHaveLength(1);
    });
  });

  // -------------------------------------------------------------------------
  describe('reconnecting', () => {
    it('sends the current match view to a player who comes back', async () => {
      const [a] = await startMatch(rt);
      const { x, o } = xo(rt, a!);
      await move(rt, x, 4);
      await move(rt, o, 0);

      rt.hub.disconnect(a!);
      const fresh = new FakeConn();
      rt.hub.connect(rt.groupId, rt.users[0]!, fresh);

      expect(fresh.messages.map((m) => m.type)).toEqual(['welcome', 'state', 'match']);
      expect(fresh.match.version).toBe(2);
      expect(fresh.match.view.board.filter((c: unknown) => c !== null)).toHaveLength(2);
      expect(fresh.match.seat).not.toBeNull();
    });

    it('keeps a disconnected player in the match well past the lobby grace period', async () => {
      const [a, b] = await startMatch(rt);
      rt.hub.disconnect(a!);
      rt.clock.now += 10 * 60_000;
      rt.hub.sweep();
      expect(b!.lobby.players.map((p: any) => p.userId)).toContain(id(rt, 0));
      expect(rt.runner.activeCount()).toBe(1);
    });

    it('a late spectator sees the board without a seat', async () => {
      const [a] = await startMatch(rt);
      await move(rt, xo(rt, a!).x, 4);
      const late = join(rt, 3);
      expect(late.match.seat).toBeNull();
      expect(late.match.view.board[4]).toBe('X');
      expect(late.match.view.yourMark).toBeNull();
    });
  });

  // -------------------------------------------------------------------------
  describe('surviving a restart', () => {
    it('restores the match, the room phase and the turn timer', async () => {
      const [a] = await startMatch(rt);
      const { x, o } = xo(rt, a!);
      await move(rt, x, 4);
      await move(rt, o, 0);
      rt.runner.stop(); // the old process is gone

      const after = makeRuntime(base);
      expect(await after.runner.recover()).toBe(1);
      expect(after.sched.delays).toEqual([60_000]);

      const back = join(after, 0);
      expect(back.lobby.phase).toBe('playing');
      expect(back.lobby.match.players).toEqual([id(rt, 0), id(rt, 1)]);
      expect(back.match.version).toBe(2);
      expect(back.match.view.board.filter((c: unknown) => c !== null)).toHaveLength(2);

      // Play continues, and the room cannot start a second match meanwhile.
      expect(await after.runner.handleAction(after.groupId, x, { type: 'place', cell: 8 })).toEqual({ ok: true });
      const third = join(after, 2);
      expect(after.hub.setReady(third, true)).toBe('match_in_progress');
    });

    it('gives players a grace window when the deadline passed during downtime', async () => {
      const [a] = await startMatch(rt);
      const { x } = xo(rt, a!);
      rt.runner.stop();
      base.clock.now += 10 * 60_000; // server was down for ten minutes

      const after = makeRuntime(base);
      await after.runner.recover();
      expect(after.sched.delays).toEqual([30_000]); // not 0: nobody is forfeited instantly

      join(after, 0);
      join(after, 1);
      expect(await after.runner.handleAction(after.groupId, x, { type: 'place', cell: 4 })).toEqual({ ok: true });
      expect(after.finished).toHaveLength(0);
    });

    it('forfeits the player who does not return within the grace window', async () => {
      await startMatch(rt);
      rt.runner.stop();
      base.clock.now += 10 * 60_000;

      const after = makeRuntime(base);
      await after.runner.recover();
      after.sched.fireAll();
      await until(() => after.finished.length === 1, 'forfeit after grace');
    });

    it('aborts matches of games that no longer exist', async () => {
      await insertMatch(db.pool, {
        groupId: rt.groupId, gameId: 'retired', seed: 1, state: {}, deadlineMs: null,
        playerIds: [id(rt, 0), id(rt, 1)],
      });
      const after = makeRuntime(base);
      expect(await after.runner.recover()).toBe(0);
      expect(reason(await matchRow())).toBe('unknown_game');
      expect(after.runner.activeCount()).toBe(0);
    });

    it('aborts matches whose stored state the game cannot read', async () => {
      await insertMatch(db.pool, {
        groupId: rt.groupId, gameId: 'numberduel', seed: 1, state: null, deadlineMs: null,
        playerIds: [id(rt, 0), id(rt, 1)],
      });
      const after = makeRuntime(base, { games: registryOf(numberDuel), gameId: 'numberduel' });
      expect(await after.runner.recover()).toBe(0);
      expect(reason(await matchRow())).toBe('unreadable_state');
    });

    it('does nothing when no matches are running', async () => {
      expect(await makeRuntime(base).runner.recover()).toBe(0);
    });

    it('ignores finished and aborted matches', async () => {
      const matchId = await insertMatch(db.pool, {
        groupId: rt.groupId, gameId: 'tictactoe', seed: 1, state: {}, deadlineMs: null,
        playerIds: [id(rt, 0), id(rt, 1)],
      });
      await abortMatch(db.pool, matchId, 'test');
      expect(await makeRuntime(base).runner.recover()).toBe(0);
    });
  });

  // -------------------------------------------------------------------------
  describe('simultaneous turns and hidden information', () => {
    let duel: Runtime;
    beforeEach(() => {
      duel = makeRuntime(base, { games: registryOf(numberDuel), gameId: 'numberduel' });
    });

    it('lets every player act at once and hides picks until the reveal', async () => {
      const spectator = join(duel, 3);
      const [a, b, c] = await startMatch(duel, [0, 1, 2]);
      const [p0, p1, p2] = [id(duel, 0), id(duel, 1), id(duel, 2)];
      expect(a!.match.turn.active.sort()).toEqual([p0, p1, p2].sort());

      expect(await pick(duel, p0, 7)).toEqual({ ok: true });
      expect(a!.match.view.picks[p0]).toBe(7);
      expect(b!.match.view.picks[p0]).toBe('hidden');
      expect(spectator.match.view.picks[p0]).toBe('hidden');
      expect(b!.match.view.picks[p1]).toBeNull();
      expect(b!.match.turn.active.sort()).toEqual([p1, p2].sort());

      expect(await pick(duel, p0, 9)).toEqual({ ok: false, error: 'already_picked' });
      await pick(duel, p1, 7);
      await pick(duel, p2, 3);

      for (const conn of [a!, b!, c!, spectator]) {
        expect(conn.match.status).toBe('finished');
        expect(conn.match.view.picks).toEqual({ [p0]: 7, [p1]: 7, [p2]: 3 });
      }
      // Ties share a place and the next place follows directly.
      expect(duel.finished[0]!.placements).toEqual(
        expect.arrayContaining([
          { userId: p0, place: 1 }, { userId: p1, place: 1 }, { userId: p2, place: 2 },
        ]),
      );
      expect(duel.finished[0]!.stats).toEqual({
        [p0]: { pick: 7 }, [p1]: { pick: 7 }, [p2]: { pick: 3 },
      });
      expect((await matchRow()).outcome.stats[String(p2)]).toEqual({ pick: 3 });
    });

    it('stores the full state server-side even though clients only see their own view', async () => {
      await startMatch(duel, [0, 1]);
      await pick(duel, id(duel, 0), 8);
      expect((await matchRow()).state.picks[String(id(duel, 0))]).toBe(8);
    });

    it('times out every player who has not acted, in one step', async () => {
      const [a] = await startMatch(duel, [0, 1, 2]);
      const [p0, p1, p2] = [id(duel, 0), id(duel, 1), id(duel, 2)];
      await pick(duel, p0, 5);

      duel.clock.now += 30_000;
      duel.sched.fireAll();
      await until(() => duel.finished.length === 1, 'timeout');

      expect(a!.match.view.picks).toEqual({ [p0]: 5, [p1]: 0, [p2]: 0 });
      expect(duel.finished[0]!.placements).toEqual(
        expect.arrayContaining([
          { userId: p0, place: 1 }, { userId: p1, place: 2 }, { userId: p2, place: 2 },
        ]),
      );
    });

    it('lets one player resign while the others are still choosing', async () => {
      const [a] = await startMatch(duel, [0, 1, 2]);
      const [p0, p1, p2] = [id(duel, 0), id(duel, 1), id(duel, 2)];
      expect(await duel.runner.handleLeave(duel.groupId, p2)).toEqual({ ok: true });
      expect(a!.match.view.picks[p2]).toBe('hidden');
      expect(a!.match.turn.active.sort()).toEqual([p0, p1].sort());
      await pick(duel, p0, 2);
      await pick(duel, p1, 1);
      expect(duel.finished[0]!.placements).toEqual(
        expect.arrayContaining([
          { userId: p0, place: 1 }, { userId: p1, place: 2 }, { userId: p2, place: 3 },
        ]),
      );
    });
  });

  // -------------------------------------------------------------------------
  describe('shutdown', () => {
    it('stop() clears timers and refuses new matches', async () => {
      await startMatch(rt);
      expect(rt.sched.pending).toBe(1);
      rt.runner.stop();
      expect(rt.sched.pending).toBe(0);

      await rt.runner.start(rt.groupId, [id(rt, 0), id(rt, 1)]);
      expect((await db.pool.query('SELECT 1 FROM matches')).rowCount).toBe(1);
    });
  });
  // -------------------------------------------------------------------------
  describe('watchers', () => {
    const watching = (c: FakeConn) => c.ofType('state').at(-1).watching;

    it('are nobody while only the players are connected', async () => {
      const [a, b] = await startMatch(rt);
      expect(a!.match.watchers).toBe(0);
      expect(b!.match.watchers).toBe(0);
      expect(watching(a!)).toBe(0);
    });

    it('count everybody connected who does not play, each user once, and follow them leaving', async () => {
      const [a] = await startMatch(rt);
      const first = join(rt, 2);
      expect(first.match.watchers).toBe(1); // the newcomer's own match message already has the count
      expect(watching(a!)).toBe(1); // and the players hear of it through the lobby update

      // The same user in a second tab is still one watcher; another user makes two.
      const secondTab = new FakeConn();
      rt.hub.connect(rt.groupId, rt.users[2]!, secondTab);
      expect(watching(a!)).toBe(1);
      join(rt, 3);
      expect(watching(a!)).toBe(2);

      rt.hub.disconnect(secondTab);
      expect(watching(a!)).toBe(2); // the first tab of that user is still open
      rt.hub.disconnect(first);
      expect(watching(a!)).toBe(1);
    });

    it('include a player who left the match, and not one who merely lost the connection', async () => {
      rt = makeRuntime(base, { gameId: 'blackjack' });
      const [a, b] = await startMatch(rt, [0, 1, 2]);
      expect(b!.match.watchers).toBe(0);

      await rt.runner.handleLeave(rt.groupId, id(rt, 0));
      await until(() => b!.match.watchers === 1, 'the leaver to count as a watcher');
      expect(a!.match.watchers).toBe(1); // the leaver sees themselves among the spectators

      rt.hub.disconnect(b!);
      expect(watching(a!)).toBe(1); // only the leaver is left online, and they are watching
    });

    it('are zero outside a match', async () => {
      const a = join(rt, 0);
      expect(watching(a)).toBe(0);
    });
  });
});
