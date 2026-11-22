import type pg from 'pg';
import { AuthError } from '../auth/service.js';
import { withTx } from '../db/pool.js';
import { listInviteCandidates, loadProfile, setCanDm, type InviteCandidate } from '../db/repo.js';
import type { SessionClaims } from '../auth/session.js';
import type { ChatMemberLookup } from '../telegram/members.js';

export type InviteErrorCode =
  /** The person is not an active member of this group, or the bot cannot write to them. */
  | 'bad_target'
  /** Invited a moment ago; `waitSec` says for how long it stays so. */
  | 'already_invited'
  /** The sender has used up their invitations for this period. */
  | 'invite_limit'
  /** Telegram refused the message: the person blocked the bot. They are no longer offered. */
  | 'cannot_message'
  | 'send_failed';

const HTTP_STATUS: Record<InviteErrorCode, number> = {
  bad_target: 404,
  already_invited: 429,
  invite_limit: 429,
  cannot_message: 409,
  send_failed: 502,
};

export class InviteError extends Error {
  readonly status: number;
  constructor(
    readonly code: InviteErrorCode,
    readonly waitSec?: number,
  ) {
    super(code);
    this.name = 'InviteError';
    this.status = HTTP_STATUS[code];
  }
}

export interface InviteMessage {
  toTelegramId: number;
  /** The invitee's Telegram language code, if known; picks the language of the text. */
  language: string | null;
  inviterName: string;
  groupTitle: string;
  groupPublicId: string;
}

/** Delivers an invitation as a private message. `blocked` means Telegram says the user cannot be written to. */
export interface InviteSender {
  send(message: InviteMessage): Promise<'sent' | 'blocked'>;
}

export interface InviteDeps {
  pool: pg.Pool;
  members: ChatMemberLookup;
  sender: InviteSender;
  cooldownSec: number;
  /** Invitations one player may send per cooldown period. */
  maxPerPeriod: number;
  onError?: (err: unknown) => void;
}

export interface Candidates {
  cooldownSec: number;
  candidates: InviteCandidate[];
}

export class InviteService {
  constructor(private readonly deps: InviteDeps) {}

  /** The people of the caller's group who can be invited: members the bot can write to. */
  async candidates(claims: SessionClaims): Promise<Candidates> {
    const d = this.deps;
    const rows = await loadProfile(d.pool, claims.gid, claims.uid);
    if (!rows) throw new AuthError('invalid_session');
    const candidates = await listInviteCandidates(d.pool, claims.gid, claims.uid, d.cooldownSec);
    return { cooldownSec: d.cooldownSec, candidates };
  }

  /** Send one invitation. Resolves with the cooldown that now applies to the invitee. */
  async invite(claims: SessionClaims, toUserId: number): Promise<{ waitSec: number }> {
    const d = this.deps;
    const rows = await loadProfile(d.pool, claims.gid, claims.uid);
    if (!rows) throw new AuthError('invalid_session');

    // Sessions outlive membership: somebody who has left the group must not keep inviting.
    let info;
    try {
      info = await d.members.get(rows.group.telegramChatId, rows.user.telegramId);
    } catch (err) {
      d.onError?.(err);
      throw new AuthError('room_unavailable');
    }
    if (!info.isMember) throw new AuthError('not_a_member');
    if (toUserId === claims.uid) throw new InviteError('bad_target');

    // Checks and the new row happen under one lock per (group, invitee), so two taps cannot both pass.
    const target = await withTx(d.pool, async (db) => {
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`invite:${claims.gid}:${toUserId}`]);

      const { rows: found } = await db.query(
        `SELECT u.telegram_id, u.language_code
           FROM group_members gm JOIN users u ON u.id = gm.user_id
          WHERE gm.group_id = $1 AND gm.user_id = $2 AND gm.is_active AND u.can_dm`,
        [claims.gid, toUserId],
      );
      if (!found[0]) throw new InviteError('bad_target');

      const { rows: recent } = await db.query(
        `SELECT CEIL(EXTRACT(EPOCH FROM (max(created_at) + make_interval(secs => $3) - now())))::int AS wait_sec
           FROM invites
          WHERE group_id = $1 AND to_user_id = $2 AND created_at > now() - make_interval(secs => $3)`,
        [claims.gid, toUserId, d.cooldownSec],
      );
      if (recent[0]?.wait_sec != null) throw new InviteError('already_invited', Math.max(1, recent[0].wait_sec));

      const { rows: sent } = await db.query(
        `SELECT count(*)::int AS n FROM invites
          WHERE from_user_id = $1 AND created_at > now() - make_interval(secs => $2)`,
        [claims.uid, d.cooldownSec],
      );
      if (sent[0].n >= d.maxPerPeriod) throw new InviteError('invite_limit');

      const { rows: inserted } = await db.query(
        'INSERT INTO invites (group_id, from_user_id, to_user_id) VALUES ($1, $2, $3) RETURNING id',
        [claims.gid, claims.uid, toUserId],
      );
      return {
        inviteId: inserted[0].id as number,
        telegramId: Number(found[0].telegram_id),
        language: (found[0].language_code as string | null) ?? null,
      };
    });

    // A failed delivery must not use up the invitee's cooldown or the sender's allowance.
    const undo = () => d.pool.query('DELETE FROM invites WHERE id = $1', [target.inviteId]).catch(() => undefined);
    let result: 'sent' | 'blocked';
    try {
      result = await d.sender.send({
        toTelegramId: target.telegramId,
        language: target.language,
        inviterName: [rows.user.firstName, rows.user.lastName].filter(Boolean).join(' '),
        groupTitle: rows.group.title,
        groupPublicId: rows.group.publicId,
      });
    } catch (err) {
      d.onError?.(err);
      await undo();
      throw new InviteError('send_failed');
    }
    if (result === 'blocked') {
      await undo();
      await setCanDm(
        d.pool,
        { id: target.telegramId, firstName: '', lastName: null, username: null, languageCode: null },
        false,
      );
      throw new InviteError('cannot_message');
    }
    return { waitSec: d.cooldownSec };
  }
}
