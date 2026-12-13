import type pg from 'pg';
import { recordEvent } from '../analytics/events.js';
import { withTx } from '../db/pool.js';
import { getLeaderboard, type LeaderboardEntry } from '../db/rating.js';
import type { LobbyUser } from '../lobby/room.js';
import {
  deactivateMember,
  findGroupByPublicId,
  listGroups,
  loadProfile,
  loadStanding,
  upsertMember,
  upsertUser,
  type GroupRow,
  type GroupStanding,
  type MemberRow,
  type Standing,
  type UserRow,
} from '../db/repo.js';
import type { ChatMemberLookup } from '../telegram/members.js';
import { InitDataError, validateInitData } from './initData.js';
import { equippedNameplateFile } from '../cosmetics/service.js';
import { SessionError, signSession, verifySession, type SessionClaims } from './session.js';

export type AuthErrorCode =
  | 'invalid_init_data'
  | 'init_data_expired'
  | 'no_room'
  | 'unknown_room'
  | 'not_a_member'
  | 'room_unavailable'
  | 'invalid_session'
  | 'forbidden';

const HTTP_STATUS: Record<AuthErrorCode, number> = {
  invalid_init_data: 401,
  init_data_expired: 401,
  no_room: 400,
  unknown_room: 404,
  not_a_member: 403,
  room_unavailable: 503,
  invalid_session: 401,
  forbidden: 403,
};

export class AuthError extends Error {
  readonly status: number;
  constructor(readonly code: AuthErrorCode) {
    super(code);
    this.name = 'AuthError';
    this.status = HTTP_STATUS[code];
  }
}

export interface Profile {
  user: {
    id: number;
    telegramId: number;
    firstName: string;
    lastName: string | null;
    username: string | null;
    photoUrl: string | null;
  };
  group: { publicId: string; title: string; memberCount: number };
  member: { rating: number; rank: number; gamesPlayed: number; wins: number; draws: number };
}

/** What the Mini App shows when it is opened outside a group. */
export interface Hub {
  user: { firstName: string; lastName: string | null; username: string | null; photoUrl: string | null };
  /** Mean rating over the groups where the user has played; null before the first game. */
  averageRating: number | null;
  groups: GroupStanding[];
  /** True for the platform owner (ADMIN_ID): the app shows the Style tab to this user only. */
  owner: boolean;
}

export interface SocketIdentity {
  groupId: number;
  /** True for the test group (TEST_GROUP_ID): it is offered the games that are in testing. */
  testGroup: boolean;
  user: LobbyUser;
}

export interface AuthResult {
  token: string;
  /** Unix seconds. */
  expiresAt: number;
  profile: Profile;
}

export interface AuthDeps {
  pool: pg.Pool;
  members: ChatMemberLookup;
  botToken: string;
  sessionSecret: string;
  sessionTtlSec: number;
  initDataMaxAgeSec: number;
  /** Override the clock (unix seconds), for tests. */
  nowSec?: () => number;
  onError?: (err: unknown) => void;
  /** Telegram chat id of the test group, if any. */
  testGroupChatId?: number | null;
  /** Telegram id of the platform owner (ADMIN_ID), if any. */
  ownerTelegramId?: number | null;
}

const PUBLIC_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function toProfile(user: UserRow, group: GroupRow, member: MemberRow, standing: Standing): Profile {
  return {
    user: {
      id: user.id,
      telegramId: user.telegramId,
      firstName: user.firstName,
      lastName: user.lastName,
      username: user.username,
      photoUrl: user.photoUrl,
    },
    group: { publicId: group.publicId, title: group.title, memberCount: standing.memberCount },
    member: {
      rating: member.rating,
      rank: standing.rank,
      gamesPlayed: standing.gamesPlayed,
      wins: standing.wins,
      draws: standing.draws,
    },
  };
}

export class AuthService {
  constructor(private readonly deps: AuthDeps) {}

  private now(): number {
    return this.deps.nowSec ? this.deps.nowSec() : Math.floor(Date.now() / 1000);
  }

  /**
   * Exchange Mini App initData for a session token.
   * The room comes from the signed start_param, or from `room` when the user picks a group
   * inside the app; membership is checked with Telegram either way.
   */
  async authenticate(rawInitData: string, room?: string): Promise<AuthResult> {
    const d = this.deps;
    const now = this.now();

    let init;
    try {
      init = validateInitData(rawInitData, d.botToken, {
        maxAgeSec: d.initDataMaxAgeSec,
        nowSec: now,
      });
    } catch (err) {
      if (err instanceof InitDataError) {
        throw new AuthError(err.code === 'expired' ? 'init_data_expired' : 'invalid_init_data');
      }
      throw err;
    }

    const publicId = room ?? init.startParam;
    if (!publicId) throw new AuthError('no_room');
    if (!PUBLIC_ID_RE.test(publicId)) throw new AuthError('unknown_room');

    const group = await findGroupByPublicId(d.pool, publicId);
    if (!group) throw new AuthError('unknown_room');

    let info;
    try {
      info = await d.members.get(group.telegramChatId, init.user.id);
    } catch (err) {
      d.onError?.(err);
      throw new AuthError('room_unavailable');
    }
    if (!info.isMember) throw new AuthError('not_a_member');

    const { user, member } = await withTx(d.pool, async (db) => {
      const user = await upsertUser(db, init.user);
      const member = await upsertMember(db, group.id, user.id);
      return { user, member };
    });

    await recordEvent(
      d.pool,
      { kind: 'app_open', groupId: group.id, userId: user.id, props: { via: room ? 'picker' : 'link' } },
      d.onError,
    );

    const exp = now + d.sessionTtlSec;
    const token = signSession({ uid: user.id, gid: group.id, iat: now, exp }, d.sessionSecret);
    const standing = await loadStanding(d.pool, group.id, user.id);
    return { token, expiresAt: exp, profile: toProfile(user, group, member, standing) };
  }

  /**
   * Personal page for a Mini App opened outside a group: the groups the user has played in.
   * Needs only valid initData; it reads, never writes, and exposes only the caller's own data.
   */
  /** Validates Mini App initData; throws AuthError when it is forged or expired. */
  private readInit(rawInitData: string) {
    try {
      return validateInitData(rawInitData, this.deps.botToken, {
        maxAgeSec: this.deps.initDataMaxAgeSec,
        nowSec: this.now(),
      });
    } catch (err) {
      if (err instanceof InitDataError) {
        throw new AuthError(err.code === 'expired' ? 'init_data_expired' : 'invalid_init_data');
      }
      throw err;
    }
  }

  /** The Telegram id of the platform owner behind valid initData; anybody else gets `forbidden`. */
  /** The Telegram id behind valid initData; for calls that need a Telegram user but no group (so no session). */
  requireUser(rawInitData: string): number {
    return this.readInit(rawInitData).user.id;
  }

  requireOwner(rawInitData: string): number {
    const id = this.readInit(rawInitData).user.id;
    if (this.deps.ownerTelegramId == null || id !== this.deps.ownerTelegramId) throw new AuthError('forbidden');
    return id;
  }

  async hub(rawInitData: string): Promise<Hub> {
    const init = this.readInit(rawInitData);
    const { firstName, lastName, username, photoUrl } = init.user;
    const groups = await listGroups(this.deps.pool, init.user.id);
    const played = groups.filter((g) => g.gamesPlayed > 0);
    const averageRating = played.length
      ? Math.round(played.reduce((sum, g) => sum + g.rating, 0) / played.length)
      : null;
    const owner = this.deps.ownerTelegramId != null && init.user.id === this.deps.ownerTelegramId;
    return { user: { firstName, lastName, username, photoUrl }, averageRating, groups, owner };
  }

  /** Validate a bearer token and return its claims. */
  verifyToken(token: string): SessionClaims {
    try {
      return verifySession(token, this.deps.sessionSecret, this.now());
    } catch (err) {
      if (err instanceof SessionError) throw new AuthError('invalid_session');
      throw err;
    }
  }

  /**
   * Authorize a WebSocket connection: valid token, active profile, and the user
   * is still in the Telegram group (re-checked, since sessions outlive membership).
   */
  async authorizeSocket(token: string): Promise<SocketIdentity> {
    const d = this.deps;
    const claims = this.verifyToken(token);

    const rows = await loadProfile(d.pool, claims.gid, claims.uid);
    if (!rows) throw new AuthError('invalid_session');

    let info;
    try {
      info = await d.members.get(rows.group.telegramChatId, rows.user.telegramId);
    } catch (err) {
      d.onError?.(err);
      throw new AuthError('room_unavailable');
    }
    if (!info.isMember) {
      await deactivateMember(d.pool, rows.group.id, rows.user.id);
      throw new AuthError('not_a_member');
    }

    return {
      groupId: rows.group.id,
      testGroup: d.testGroupChatId != null && rows.group.telegramChatId === d.testGroupChatId,
      user: {
        userId: rows.user.id,
        firstName: rows.user.firstName,
        lastName: rows.user.lastName,
        username: rows.user.username,
        photoUrl: rows.user.photoUrl,
        tag: info.tag,
        isAdmin: info.isAdmin,
        nameplate: await equippedNameplateFile(d.pool, rows.user.telegramId),
      },
    };
  }

  async profile(claims: SessionClaims): Promise<Profile> {
    const rows = await loadProfile(this.deps.pool, claims.gid, claims.uid);
    if (!rows) throw new AuthError('invalid_session');
    const standing = await loadStanding(this.deps.pool, claims.gid, claims.uid);
    return toProfile(rows.user, rows.group, rows.member, standing);
  }

  /** Group leaderboard for a logged-in member. */
  async leaderboard(claims: SessionClaims): Promise<LeaderboardEntry[]> {
    // Also confirms the profile is still active.
    await this.profile(claims);
    return getLeaderboard(this.deps.pool, claims.gid);
  }
}
