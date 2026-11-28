import { randomBytes } from 'node:crypto';
import type { Db } from './pool.js';
import type { TelegramUser } from '../auth/initData.js';

export interface GroupRow {
  id: number;
  publicId: string;
  telegramChatId: number;
  title: string;
  seasonId: number;
}

export interface UserRow {
  id: number;
  telegramId: number;
  firstName: string;
  lastName: string | null;
  username: string | null;
  photoUrl: string | null;
}

export interface MemberRow {
  rating: number;
  xp: number;
}

const GROUP_COLS = 'id, public_id, telegram_chat_id, title, season_id';
const USER_COLS = 'id, telegram_id, first_name, last_name, username, photo_url';

interface GroupDb {
  id: number;
  public_id: string;
  telegram_chat_id: number;
  title: string;
  season_id: number;
}

interface UserDb {
  id: number;
  telegram_id: number;
  first_name: string;
  last_name: string | null;
  username: string | null;
  photo_url: string | null;
}

function toGroup(r: GroupDb): GroupRow {
  return {
    id: r.id,
    publicId: r.public_id,
    telegramChatId: r.telegram_chat_id,
    title: r.title,
    seasonId: r.season_id,
  };
}

function toUser(r: UserDb): UserRow {
  return {
    id: r.id,
    telegramId: r.telegram_id,
    firstName: r.first_name,
    lastName: r.last_name,
    username: r.username,
    photoUrl: r.photo_url,
  };
}

function toMember(r: { rating: number; xp: number }): MemberRow {
  return { rating: r.rating, xp: r.xp };
}

/** 12 url-safe chars, fits Telegram's start_param alphabet. */
export function newPublicId(): string {
  return randomBytes(9).toString('base64url');
}

export async function findGroupByChatId(db: Db, chatId: number): Promise<GroupRow | null> {
  const { rows } = await db.query(`SELECT ${GROUP_COLS} FROM groups WHERE telegram_chat_id = $1`, [
    chatId,
  ]);
  return rows[0] ? toGroup(rows[0]) : null;
}

export async function findGroupByPublicId(db: Db, publicId: string): Promise<GroupRow | null> {
  const { rows } = await db.query(`SELECT ${GROUP_COLS} FROM groups WHERE public_id = $1`, [
    publicId,
  ]);
  return rows[0] ? toGroup(rows[0]) : null;
}

/** Create the room for a chat, or return the existing one (race-safe). */
export async function upsertGroup(
  db: Db,
  input: { telegramChatId: number; title: string; createdByTelegramId: number | null },
): Promise<{ group: GroupRow; created: boolean }> {
  const { rows } = await db.query(
    `INSERT INTO groups (public_id, telegram_chat_id, title, created_by_telegram_id)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (telegram_chat_id)
       DO UPDATE SET title = EXCLUDED.title, updated_at = now()
     RETURNING ${GROUP_COLS}, (xmax = 0) AS created`,
    [newPublicId(), input.telegramChatId, input.title, input.createdByTelegramId],
  );
  return { group: toGroup(rows[0]), created: rows[0].created };
}

/** Telegram converts a group to a supergroup and changes its chat id. */
export async function migrateGroupChatId(db: Db, oldId: number, newId: number): Promise<boolean> {
  const res = await db.query(
    'UPDATE groups SET telegram_chat_id = $2, updated_at = now() WHERE telegram_chat_id = $1',
    [oldId, newId],
  );
  return (res.rowCount ?? 0) > 0;
}

export async function updateGroupTitle(db: Db, chatId: number, title: string): Promise<void> {
  await db.query(
    'UPDATE groups SET title = $2, updated_at = now() WHERE telegram_chat_id = $1',
    [chatId, title],
  );
}

export async function upsertUser(db: Db, tg: TelegramUser): Promise<UserRow> {
  const { rows } = await db.query(
    `INSERT INTO users (telegram_id, first_name, last_name, username, photo_url, language_code, can_dm)
     VALUES ($1, $2, $3, $4, $5, $6, true)
     ON CONFLICT (telegram_id) DO UPDATE SET
       first_name = EXCLUDED.first_name,
       last_name = EXCLUDED.last_name,
       username = EXCLUDED.username,
       photo_url = EXCLUDED.photo_url,
       language_code = EXCLUDED.language_code,
       -- A user is assumed reachable until a delivery fails (setCanDm false); Telegram saying the bot
       -- may write to them ($7) re-enables a user who failed before.
       can_dm = users.can_dm OR $7,
       updated_at = now()
     RETURNING ${USER_COLS}`,
    [tg.id, tg.firstName, tg.lastName, tg.username, tg.photoUrl, tg.languageCode, tg.allowsWriteToPm],
  );
  return toUser(rows[0]);
}

/** Create the player's profile in the group on first visit, touch it afterwards. */
export async function upsertMember(db: Db, groupId: number, userId: number): Promise<MemberRow> {
  const { rows } = await db.query(
    `INSERT INTO group_members (group_id, user_id) VALUES ($1, $2)
     ON CONFLICT (group_id, user_id)
       DO UPDATE SET is_active = true, last_seen_at = now()
     RETURNING rating, xp`,
    [groupId, userId],
  );
  return toMember(rows[0]);
}

/** Player left the group: keep the profile and history, block access until they return. */
export async function deactivateMember(db: Db, groupId: number, userId: number): Promise<void> {
  await db.query('UPDATE group_members SET is_active = false WHERE group_id = $1 AND user_id = $2', [
    groupId,
    userId,
  ]);
}

export interface Standing {
  /** 1-based place in the group, ordered like the leaderboard. */
  rank: number;
  memberCount: number;
  gamesPlayed: number;
  wins: number;
  draws: number;
}

/** Place of a member among the active members of the group, plus the match counters. */
export async function loadStanding(db: Db, groupId: number, userId: number): Promise<Standing> {
  const { rows } = await db.query(
    `SELECT rank, member_count, games_played, wins, draws FROM (
       SELECT user_id, games_played, wins, draws,
              ROW_NUMBER() OVER (ORDER BY rating DESC, wins DESC, joined_at, user_id) AS rank,
              COUNT(*) OVER () AS member_count
         FROM group_members
        WHERE group_id = $1 AND is_active
     ) ranked
     WHERE user_id = $2`,
    [groupId, userId],
  );
  const r = rows[0];
  if (!r) throw new Error('Member is not active in this group');
  return {
    rank: r.rank,
    memberCount: r.member_count,
    gamesPlayed: r.games_played,
    wins: r.wins,
    draws: r.draws,
  };
}

export interface GroupStanding extends Standing {
  publicId: string;
  title: string;
  rating: number;
}

/** Active groups of a user, best rating first. */
export async function listGroups(db: Db, telegramId: number): Promise<GroupStanding[]> {
  const { rows } = await db.query(
    `SELECT public_id, title, rating, rank, member_count, games_played, wins, draws FROM (
       SELECT g.public_id, g.title, u.telegram_id, m.rating, m.games_played, m.wins, m.draws, m.last_seen_at, g.id AS gid,
              ROW_NUMBER() OVER (PARTITION BY m.group_id
                                 ORDER BY m.rating DESC, m.wins DESC, m.joined_at, m.user_id)::int AS rank,
              COUNT(*) OVER (PARTITION BY m.group_id)::int AS member_count
         FROM group_members m
         JOIN groups g ON g.id = m.group_id
         JOIN users u ON u.id = m.user_id
        WHERE m.is_active
     ) ranked
     WHERE telegram_id = $1
     ORDER BY rating DESC, last_seen_at DESC, gid`,
    [telegramId],
  );
  return rows.map((r) => ({
    publicId: r.public_id,
    title: r.title,
    rating: r.rating,
    rank: r.rank,
    memberCount: r.member_count,
    gamesPlayed: r.games_played,
    wins: r.wins,
    draws: r.draws,
  }));
}

export interface ProfileRows {
  user: UserRow;
  group: GroupRow;
  member: MemberRow;
}

export async function loadProfile(
  db: Db,
  groupId: number,
  userId: number,
): Promise<ProfileRows | null> {
  const { rows } = await db.query(
    `SELECT u.id AS u_id, u.telegram_id, u.first_name, u.last_name, u.username, u.photo_url,
            g.id AS g_id, g.public_id, g.telegram_chat_id, g.title, g.season_id,
            m.rating, m.xp
       FROM group_members m
       JOIN users u ON u.id = m.user_id
       JOIN groups g ON g.id = m.group_id
      WHERE m.group_id = $1 AND m.user_id = $2 AND m.is_active`,
    [groupId, userId],
  );
  const r = rows[0];
  if (!r) return null;
  return {
    user: toUser({ ...r, id: r.u_id }),
    group: toGroup({ ...r, id: r.g_id }),
    member: toMember(r),
  };
}

/** Totals for the admin /stats command. */
export async function countUsers(db: Db): Promise<number> {
  const { rows } = await db.query('SELECT count(*)::bigint AS n FROM users');
  return rows[0].n;
}

export async function countGroups(db: Db): Promise<number> {
  const { rows } = await db.query('SELECT count(*)::bigint AS n FROM groups');
  return rows[0].n;
}

/**
 * Record whether the bot can write to a user in private. Everybody is assumed reachable (the column
 * defaults to true); this records the facts Telegram gives: a block or a refused message (false), Start,
 * an unblock or granted access (true). Granting creates the user row if the user has
 * not opened the Mini App yet (the name comes from the bot update); revoking only touches an existing row.
 */
export async function setCanDm(
  db: Db,
  tg: { id: number; firstName: string; lastName: string | null; username: string | null; languageCode: string | null },
  canDm: boolean,
): Promise<void> {
  if (!canDm) {
    await db.query('UPDATE users SET can_dm = false, updated_at = now() WHERE telegram_id = $1', [tg.id]);
    return;
  }
  await db.query(
    `INSERT INTO users (telegram_id, first_name, last_name, username, language_code, can_dm)
     VALUES ($1, $2, $3, $4, $5, true)
     ON CONFLICT (telegram_id) DO UPDATE SET can_dm = true, updated_at = now()`,
    [tg.id, tg.firstName, tg.lastName, tg.username, tg.languageCode],
  );
}

export interface InviteCandidate {
  userId: number;
  firstName: string;
  lastName: string | null;
  username: string | null;
  photoUrl: string | null;
  /** Seconds until this person can be invited again; null when they can be invited now. */
  waitSec: number | null;
}

/**
 * The group's members the bot can write to, except `selfId`. Those invited within the last `cooldownSec`
 * seconds come last and carry the time left.
 */
export async function listInviteCandidates(
  db: Db,
  groupId: number,
  selfId: number,
  cooldownSec: number,
): Promise<InviteCandidate[]> {
  const { rows } = await db.query(
    `SELECT u.id, u.first_name, u.last_name, u.username, u.photo_url,
            CEIL(EXTRACT(EPOCH FROM (last_invite.at + make_interval(secs => $3) - now())))::int AS wait_sec
       FROM group_members gm
       JOIN users u ON u.id = gm.user_id
       LEFT JOIN LATERAL (
         SELECT max(i.created_at) AS at FROM invites i
          WHERE i.group_id = gm.group_id AND i.to_user_id = u.id
            AND i.created_at > now() - make_interval(secs => $3)
       ) last_invite ON true
      WHERE gm.group_id = $1 AND gm.is_active AND u.can_dm AND u.id <> $2
      ORDER BY (last_invite.at IS NOT NULL), gm.last_seen_at DESC, u.id`,
    [groupId, selfId, cooldownSec],
  );
  return rows.map((r) => ({
    userId: r.id,
    firstName: r.first_name,
    lastName: r.last_name,
    username: r.username,
    photoUrl: r.photo_url,
    waitSec: r.wait_sec === null ? null : Math.max(1, r.wait_sec),
  }));
}
