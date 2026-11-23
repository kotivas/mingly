import type { Db } from '../db/pool.js';

// All days are UTC calendar days. `$1` is the number of days in the window, today included.
const TODAY = "(now() AT TIME ZONE 'UTC')::date";
const DAY = (col: string) => `(${col} AT TIME ZONE 'UTC')::date`;

export interface DailyRow {
  day: string;
  activeUsers: number;
  activeGroups: number;
  newGroups: number;
  matchesStarted: number;
  matchesFinished: number;
}

export interface CohortRow {
  /** The day the users first opened the app. */
  cohort: string;
  users: number;
  /** Share that opened it again the next day; null while that day has not ended yet. */
  d1: number | null;
  /** Share that opened it again within the next 7 days; null until those days have passed. */
  w1: number | null;
}

export interface Funnel {
  groupsCreated: number;
  /** At least two members have opened the room. */
  twoOrMorePlayers: number;
  /** At least one match finished. */
  playedAMatch: number;
  /** Matches finished on at least two different days: the group came back. */
  cameBack: number;
}

export interface InviteStats {
  sent: number;
  uniqueInvitees: number;
  /** The invitee opened the room within 24 hours. */
  openedWithin24h: number;
  /** The invitee played a match in that group within 24 hours. */
  playedWithin24h: number;
  openRate: number | null;
  playRate: number | null;
}

export interface GameRow {
  gameId: string;
  started: number;
  finished: number;
  aborted: number;
  /** Median duration of finished matches, seconds. */
  medianSec: number | null;
  avgPlayers: number;
}

export interface Report {
  days: number;
  generatedAt: string;
  /** The first day with any recorded app opens; retention and activity are only known from then on. */
  eventsSince: string | null;
  totals: { users: number; groups: number; finishedMatches: number; activeGroups7d: number };
  daily: DailyRow[];
  retention: CohortRow[];
  funnel: Funnel;
  invites: InviteStats;
  games: GameRow[];
}

const rate = (part: number, whole: number): number | null => (whole > 0 ? part / whole : null);

export async function buildReport(db: Db, days: number): Promise<Report> {
  if (!Number.isInteger(days) || days < 1 || days > 366) throw new RangeError('days must be 1..366');
  const since = `${TODAY} - ($1::int - 1)`;

  const totals = (
    await db.query(
      `SELECT (SELECT count(*) FROM users)::int AS users,
              (SELECT count(*) FROM groups)::int AS groups,
              (SELECT count(*) FROM matches WHERE status = 'finished')::int AS finished_matches,
              (SELECT count(DISTINCT group_id) FROM events
                WHERE kind = 'app_open' AND at > now() - interval '7 days')::int AS active_groups_7d,
              (SELECT ${DAY('min(at)')} FROM events WHERE kind = 'app_open')::text AS events_since`,
    )
  ).rows[0];

  const daily = await db.query(
    `SELECT d::date::text AS day,
            (SELECT count(DISTINCT user_id) FROM events e
              WHERE e.kind = 'app_open' AND ${DAY('e.at')} = d::date)::int AS active_users,
            (SELECT count(DISTINCT group_id) FROM events e
              WHERE e.kind = 'app_open' AND ${DAY('e.at')} = d::date)::int AS active_groups,
            (SELECT count(*) FROM groups g WHERE ${DAY('g.created_at')} = d::date)::int AS new_groups,
            (SELECT count(*) FROM matches m WHERE ${DAY('m.started_at')} = d::date)::int AS matches_started,
            (SELECT count(*) FROM matches m
              WHERE m.status = 'finished' AND ${DAY('m.finished_at')} = d::date)::int AS matches_finished
       FROM generate_series(${since}, ${TODAY}, interval '1 day') d
      ORDER BY d`,
    [days],
  );

  const cohorts = await db.query(
    `WITH opens AS (
       SELECT DISTINCT user_id, ${DAY('at')} AS day FROM events WHERE kind = 'app_open' AND user_id IS NOT NULL
     ), firsts AS (
       SELECT user_id, min(day) AS first_day FROM opens GROUP BY user_id
     )
     SELECT f.first_day::text AS cohort,
            count(*)::int AS users,
            count(*) FILTER (WHERE EXISTS (
              SELECT 1 FROM opens o WHERE o.user_id = f.user_id AND o.day = f.first_day + 1))::int AS d1,
            count(*) FILTER (WHERE EXISTS (
              SELECT 1 FROM opens o WHERE o.user_id = f.user_id
                AND o.day BETWEEN f.first_day + 1 AND f.first_day + 7))::int AS w1,
            (f.first_day < ${TODAY}) AS d1_ready,
            (f.first_day + 7 <= ${TODAY}) AS w1_ready
       FROM firsts f
      WHERE f.first_day >= ${since}
      GROUP BY f.first_day
      ORDER BY f.first_day`,
    [days],
  );

  const funnel = (
    await db.query(
      `WITH g AS (SELECT id FROM groups WHERE ${DAY('created_at')} >= ${since})
       SELECT (SELECT count(*) FROM g)::int AS created,
              (SELECT count(*) FROM g
                WHERE (SELECT count(*) FROM group_members gm WHERE gm.group_id = g.id) >= 2)::int AS two_players,
              (SELECT count(*) FROM g
                WHERE EXISTS (SELECT 1 FROM matches m WHERE m.group_id = g.id AND m.status = 'finished'))::int AS played,
              (SELECT count(*) FROM g
                WHERE (SELECT count(DISTINCT ${DAY('m.finished_at')}) FROM matches m
                        WHERE m.group_id = g.id AND m.status = 'finished') >= 2)::int AS came_back`,
      [days],
    )
  ).rows[0];

  const inv = (
    await db.query(
      `SELECT count(*)::int AS sent,
              count(DISTINCT (i.group_id, i.to_user_id))::int AS unique_invitees,
              count(*) FILTER (WHERE EXISTS (
                SELECT 1 FROM events e
                 WHERE e.kind = 'app_open' AND e.group_id = i.group_id AND e.user_id = i.to_user_id
                   AND e.at BETWEEN i.created_at AND i.created_at + interval '24 hours'))::int AS opened,
              count(*) FILTER (WHERE EXISTS (
                SELECT 1 FROM match_players mp JOIN matches m ON m.id = mp.match_id
                 WHERE mp.user_id = i.to_user_id AND m.group_id = i.group_id
                   AND m.started_at BETWEEN i.created_at AND i.created_at + interval '24 hours'))::int AS played
         FROM invites i
        WHERE ${DAY('i.created_at')} >= ${since}`,
      [days],
    )
  ).rows[0];

  const games = await db.query(
    `SELECT m.game_id,
            count(*)::int AS started,
            count(*) FILTER (WHERE m.status = 'finished')::int AS finished,
            count(*) FILTER (WHERE m.status = 'aborted')::int AS aborted,
            round((percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM m.finished_at - m.started_at))
                   FILTER (WHERE m.status = 'finished'))::numeric)::int AS median_sec,
            round(avg((SELECT count(*) FROM match_players mp WHERE mp.match_id = m.id)), 1)::float AS avg_players
       FROM matches m
      WHERE ${DAY('m.started_at')} >= ${since}
      GROUP BY m.game_id
      ORDER BY started DESC, m.game_id`,
    [days],
  );

  return {
    days,
    generatedAt: new Date().toISOString(),
    eventsSince: totals.events_since,
    totals: {
      users: totals.users,
      groups: totals.groups,
      finishedMatches: totals.finished_matches,
      activeGroups7d: totals.active_groups_7d,
    },
    daily: daily.rows.map((r) => ({
      day: r.day,
      activeUsers: r.active_users,
      activeGroups: r.active_groups,
      newGroups: r.new_groups,
      matchesStarted: r.matches_started,
      matchesFinished: r.matches_finished,
    })),
    retention: cohorts.rows.map((r) => ({
      cohort: r.cohort,
      users: r.users,
      d1: r.d1_ready ? rate(r.d1, r.users) : null,
      w1: r.w1_ready ? rate(r.w1, r.users) : null,
    })),
    funnel: {
      groupsCreated: funnel.created,
      twoOrMorePlayers: funnel.two_players,
      playedAMatch: funnel.played,
      cameBack: funnel.came_back,
    },
    invites: {
      sent: inv.sent,
      uniqueInvitees: inv.unique_invitees,
      openedWithin24h: inv.opened,
      playedWithin24h: inv.played,
      openRate: rate(inv.opened, inv.sent),
      playRate: rate(inv.played, inv.sent),
    },
    games: games.rows.map((r) => ({
      gameId: r.game_id,
      started: r.started,
      finished: r.finished,
      aborted: r.aborted,
      medianSec: r.median_sec,
      avgPlayers: r.avg_players,
    })),
  };
}

const pct = (v: number | null) => (v === null ? '-' : `${Math.round(v * 100)}%`);
const dur = (s: number | null) => (s === null ? '-' : s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`);

/** The report as plain text for a terminal. */
export function formatReport(r: Report): string {
  const t = (title: string, rows: Record<string, unknown>[]) =>
    `\n${title}\n${rows.length ? table(rows) : '  (no data)'}`;
  const lines = [
    `Mingly metrics, last ${r.days} days (UTC), ${r.generatedAt}`,
    r.eventsSince
      ? `App opens are recorded since ${r.eventsSince}: activity and retention before that are unknown, and everybody seen on that day counts as new.`
      : 'No app opens recorded yet: activity and retention stay empty until players sign in.',
    `\nTotals: ${r.totals.users} users, ${r.totals.groups} groups, ${r.totals.finishedMatches} finished matches, ` +
      `${r.totals.activeGroups7d} groups active in the last 7 days`,
    t('Per day', r.daily.map((d) => ({ day: d.day, users: d.activeUsers, groups: d.activeGroups, 'new groups': d.newGroups, started: d.matchesStarted, finished: d.matchesFinished }))),
    t('Retention by first-open day', r.retention.map((c) => ({ cohort: c.cohort, users: c.users, 'next day': pct(c.d1), 'within 7 days': pct(c.w1) }))),
    t('Groups created in the window', [
      { step: 'created', groups: r.funnel.groupsCreated, share: pct(rate(r.funnel.groupsCreated, r.funnel.groupsCreated)) },
      { step: '2+ players opened the room', groups: r.funnel.twoOrMorePlayers, share: pct(rate(r.funnel.twoOrMorePlayers, r.funnel.groupsCreated)) },
      { step: 'finished a match', groups: r.funnel.playedAMatch, share: pct(rate(r.funnel.playedAMatch, r.funnel.groupsCreated)) },
      { step: 'matches on 2+ days', groups: r.funnel.cameBack, share: pct(rate(r.funnel.cameBack, r.funnel.groupsCreated)) },
    ]),
    t('Invitations', [
      { sent: r.invites.sent, people: r.invites.uniqueInvitees, 'opened in 24h': `${r.invites.openedWithin24h} (${pct(r.invites.openRate)})`, 'played in 24h': `${r.invites.playedWithin24h} (${pct(r.invites.playRate)})` },
    ]),
    t('Games', r.games.map((g) => ({ game: g.gameId, started: g.started, finished: g.finished, aborted: g.aborted, 'median length': dur(g.medianSec), 'avg players': g.avgPlayers }))),
  ];
  return lines.join('\n');
}

function table(rows: Record<string, unknown>[]): string {
  const cols = Object.keys(rows[0]!);
  const cells = rows.map((r) => cols.map((c) => String(r[c] ?? '')));
  const widths = cols.map((c, i) => Math.max(c.length, ...cells.map((r) => r[i]!.length)));
  const line = (parts: string[]) => '  ' + parts.map((p, i) => p.padEnd(widths[i]!)).join('  ').trimEnd();
  return [line(cols), line(widths.map((w) => '-'.repeat(w))), ...cells.map(line)].join('\n');
}
