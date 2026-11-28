import { afterAll, beforeAll, beforeEach } from 'vitest';
import { upsertGroup, upsertUser } from '../../src/db/repo.js';
import { createDefaultRegistry } from '../../src/games/index.js';
import { GameRegistry, type AnyGameModule } from '../../src/games/plugin.js';
import { LobbyHub } from '../../src/lobby/hub.js';
import type { LobbyUser } from '../../src/lobby/room.js';
import { MatchRunner, type FinishedMatch } from '../../src/match/runner.js';
import { createTestDb, type TestDb } from './db.js';
import { soloGame } from './games.js';
import { FakeConn, ManualScheduler, until } from './runtime.js';

export const T0 = 1_000_000;

export interface Base {
  pool: TestDb['pool'];
  groupId: number;
  users: LobbyUser[];
  clock: { now: number };
}

export interface Runtime extends Base {
  hub: LobbyHub;
  runner: MatchRunner;
  sched: ManualScheduler;
  finished: FinishedMatch[];
  errors: unknown[][];
  conns: Map<number, FakeConn>;
}

export function registryOf(...games: AnyGameModule[]): GameRegistry {
  const r = new GameRegistry();
  for (const g of games) r.register(g);
  return r;
}

export function makeRuntime(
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
    games: [soloGame(gameId, over.limits?.min ?? m.minPlayers, over.limits?.max ?? m.maxPlayers)],
    now: () => base.clock.now,
  });
  const runner = new MatchRunner({
    pool: base.pool,
    hub,
    games,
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

export function join(rt: Runtime, i: number): FakeConn {
  const conn = new FakeConn();
  rt.hub.connect(rt.groupId, rt.users[i]!, conn);
  rt.conns.set(rt.users[i]!.userId, conn);
  return conn;
}

/** Connect the given users, press Ready for each, and wait until the match is live for all. */
export async function startMatch(rt: Runtime, indices: number[] = [0, 1]): Promise<FakeConn[]> {
  const conns = indices.map((i) => join(rt, i));
  for (const c of conns) rt.hub.setReady(c, true);
  await until(
    () => rt.runner.activeCount() === 1 && conns.every((c) => c.match),
    'match to start',
  );
  return conns;
}

export const id = (rt: Runtime, i: number) => rt.users[i]!.userId;
export const move = (rt: Runtime, userId: number, cell: number) =>
  rt.runner.handleAction(rt.groupId, userId, { type: 'place', cell });
export const pick = (rt: Runtime, userId: number, n: number) =>
  rt.runner.handleAction(rt.groupId, userId, { type: 'pick', n });

/** In a tic-tac-toe match: who moves first (X) and who moves second (O). */
export function xo(rt: Runtime, conn: FakeConn): { x: number; o: number } {
  const x = conn.match.turn.active[0] as number;
  const o = (conn.match.players as number[]).find((p) => p !== x)!;
  return { x, o };
}


/**
 * The database and the runtime every runner test starts from: a fresh runtime of tic-tac-toe with four
 * users before each test. Read and replace the runtime through `s.rt`.
 */
export function useRunnerSuite() {
  const s = {} as { db: TestDb; base: Base; rt: Runtime; matchRow: () => Promise<any>; reason: (r: any) => unknown };
  s.matchRow = async () => (await s.db.pool.query('SELECT * FROM matches ORDER BY id DESC LIMIT 1')).rows[0];
  s.reason = (r) => r?.outcome?.reason;

  beforeAll(async () => {
    s.db = await createTestDb();
  });
  afterAll(async () => {
    await s.db.drop();
  });
  beforeEach(async () => {
    const { pool } = s.db;
    await pool.query('TRUNCATE users, groups, group_members, matches, match_players RESTART IDENTITY CASCADE');
    const { group } = await upsertGroup(pool, { telegramChatId: -100123, title: 'G', createdByTelegramId: 1 });
    const users: LobbyUser[] = [];
    for (let i = 1; i <= 4; i++) {
      const u = await upsertUser(pool, {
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
    s.base = { pool, groupId: group.id, users, clock: { now: T0 } };
    s.rt = makeRuntime(s.base);
  });
  return s;
}
