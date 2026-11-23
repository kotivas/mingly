import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { recordEvent } from '../src/analytics/events.js';
import { buildReport, formatReport } from '../src/analytics/report.js';
import { AuthService } from '../src/auth/service.js';
import { upsertGroup, upsertMember, upsertUser } from '../src/db/repo.js';
import { FakeMembers } from './helpers/fakes.js';
import { TEST_BOT_TOKEN, buildInitData } from './helpers/initData.js';
import { TEST_DATABASE_URL, createTestDb, type TestDb } from './helpers/db.js';

describe.skipIf(!TEST_DATABASE_URL)('metrics (postgres)', () => {
  let db: TestDb;
  const ids: Record<string, number> = {};
  let g1: number;
  let g2: number;

  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(async () => {
    await db.drop();
  });

  const q = (text: string, values: unknown[] = []) => db.pool.query(text, values);
  /** `daysAgo` days before now, at noon UTC, so day boundaries never depend on the time of the test. */
  const ago = (daysAgo: number) =>
    `date_trunc('day', now() AT TIME ZONE 'UTC') - interval '${daysAgo} days' + interval '12 hours'`;

  const open = (who: string, group: number, daysAgo: number) =>
    q(`INSERT INTO events (at, kind, group_id, user_id) VALUES ((${ago(daysAgo)}) AT TIME ZONE 'UTC', 'app_open', $1, $2)`, [
      group,
      ids[who],
    ]);

  async function match(group: number, game: string, status: string, startedAgo: number, players: string[], lengthSec = 300) {
    const { rows } = await q(
      `INSERT INTO matches (group_id, game_id, status, seed, state, started_at, finished_at)
       VALUES ($1, $2, $3, 1, '{}', (${ago(startedAgo)}) AT TIME ZONE 'UTC',
               CASE WHEN $3 = 'finished' THEN (${ago(startedAgo)}) AT TIME ZONE 'UTC' + make_interval(secs => $4) END)
       RETURNING id`,
      [group, game, status, lengthSec],
    );
    for (const [seat, p] of players.entries()) {
      await q('INSERT INTO match_players (match_id, user_id, seat) VALUES ($1, $2, $3)', [rows[0].id, ids[p], seat]);
    }
  }

  beforeEach(async () => {
    await q('TRUNCATE users, groups, group_members, matches, match_players, invites, events RESTART IDENTITY CASCADE');
    for (const [i, name] of ['ann', 'ben', 'cat', 'dan'].entries()) {
      ids[name] = (
        await upsertUser(db.pool, { id: 100 + i, firstName: name, lastName: null, username: null, languageCode: 'en', photoUrl: null, allowsWriteToPm: false })
      ).id;
    }
    g1 = (await upsertGroup(db.pool, { telegramChatId: -1001, title: 'One', createdByTelegramId: 100 })).group.id;
    g2 = (await upsertGroup(db.pool, { telegramChatId: -1002, title: 'Two', createdByTelegramId: 100 })).group.id;
    await q(`UPDATE groups SET created_at = (${ago(5)}) AT TIME ZONE 'UTC' WHERE id = $1`, [g1]);
    await q(`UPDATE groups SET created_at = (${ago(5)}) AT TIME ZONE 'UTC' WHERE id = $1`, [g2]);
    for (const [u, g] of [['ann', g1], ['ben', g1], ['cat', g1], ['dan', g2]] as const) await upsertMember(db.pool, g, ids[u]!);
  });

  it('measures retention from the first open, and leaves unfinished periods empty', async () => {
    // Cohort of 3 people who first opened 10 days ago: ann returns next day, ben on day 5, cat never.
    for (const who of ['ann', 'ben', 'cat']) await open(who, g1, 10);
    await open('ann', g1, 9);
    await open('ben', g1, 5);
    // Cohort of 1 person who first opened today: nothing can be known yet.
    await open('dan', g2, 0);

    const r = await buildReport(db.pool, 30);
    const old = r.retention.find((c) => c.users === 3)!;
    expect(old.d1).toBeCloseTo(1 / 3);
    expect(old.w1).toBeCloseTo(2 / 3); // ann on day 1 and ben on day 5 are both within 7 days; cat never
    const fresh = r.retention.find((c) => c.users === 1)!;
    expect(fresh.d1).toBeNull();
    expect(fresh.w1).toBeNull();
  });

  it('records an app_open when somebody signs in, and never fails the sign-in over it', async () => {
    const members = new FakeMembers().set(-1001, 42, 'member');
    const auth = new AuthService({
      pool: db.pool,
      members,
      botToken: TEST_BOT_TOKEN,
      sessionSecret: 'k'.repeat(40),
      sessionTtlSec: 3600,
      initDataMaxAgeSec: 86_400,
    });
    const publicId = (await q('SELECT public_id FROM groups WHERE id = $1', [g1])).rows[0].public_id as string;
    await auth.authenticate(buildInitData({ startParam: publicId }));
    await auth.authenticate(buildInitData({}), publicId);

    const { rows } = await q("SELECT kind, group_id, props->>'via' AS via FROM events ORDER BY id");
    expect(rows).toEqual([
      { kind: 'app_open', group_id: g1, via: 'link' },
      { kind: 'app_open', group_id: g1, via: 'picker' },
    ]);

    // A broken events table must not stop anybody from signing in.
    const errors: unknown[] = [];
    await q('ALTER TABLE events RENAME TO events_off');
    const failing = new AuthService({ ...(auth as any).deps, onError: (e: unknown) => errors.push(e) });
    await expect(failing.authenticate(buildInitData({ startParam: publicId }))).resolves.toBeTruthy();
    expect(errors).toHaveLength(1);
    await q('ALTER TABLE events_off RENAME TO events');
  });

});
