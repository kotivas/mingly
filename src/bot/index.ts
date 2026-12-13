import { CosmeticsError } from '../cosmetics/service.js';
import { Bot, InlineKeyboard, type Context } from 'grammy';
import type { UserFromGetMe } from 'grammy/types';
import type pg from 'pg';
import {
  countGroups,
  countUsers,
  findGroupByChatId,
  migrateGroupChatId,
  setCanDm,
  updateGroupTitle,
  upsertGroup,
} from '../db/repo.js';
import type { CosmeticsService } from '../cosmetics/service.js';
import type { ChatMemberLookup } from '../telegram/members.js';
import { MSG } from './messages.js';

export interface BotDeps {
  token: string;
  miniAppShortName: string;
  pool: pg.Pool;
  members: ChatMemberLookup;
  /** Telegram user id allowed to use /stats; null disables the command. */
  adminTelegramId?: number | null;
  /** Number of matches running right now. */
  activeGames?: () => number;
  /** Confirms and records Telegram Stars payments for cosmetics; without it every payment is refused. */
  cosmetics?: Pick<CosmeticsService, 'checkout' | 'completePayment' | 'payments' | 'refund'>;
  /** Pre-filled bot info; skips the getMe call on startup (used in tests). */
  botInfo?: UserFromGetMe;
}

/** Direct link that opens the Mini App with the room id as start_param. */
export function roomUrl(botUsername: string, shortName: string, publicId: string): string {
  return `https://t.me/${botUsername}/${shortName}?startapp=${publicId}&mode=fullscreen`;
}

// Telegram's id for messages sent by an admin in anonymous mode.
const ANONYMOUS_ADMIN_ID = 1087968824;

export function createBot(deps: BotDeps): Bot {
  const bot = new Bot(deps.token, deps.botInfo ? { botInfo: deps.botInfo } : undefined);

  async function isAdminSender(ctx: Context): Promise<boolean> {
    const chat = ctx.chat;
    if (!chat) return false;
    // Anonymous admins post as the chat itself.
    if (ctx.msg?.sender_chat?.id === chat.id || ctx.from?.id === ANONYMOUS_ADMIN_ID) return true;
    if (!ctx.from) return false;
    return (await deps.members.get(chat.id, ctx.from.id)).isAdmin;
  }

  async function handleRoom(ctx: Context): Promise<void> {
    const chat = ctx.chat;
    if (!chat) return;

    if (chat.type === 'private') {
      const kb = new InlineKeyboard().url(
        MSG.addToGroupButton,
        `https://t.me/${ctx.me.username}?startgroup=true`,
      );
      await ctx.reply(MSG.privateHint, { reply_markup: kb });
      return;
    }
    if (chat.type !== 'group' && chat.type !== 'supergroup') return;

    let group = await findGroupByChatId(deps.pool, chat.id);
    let created = false;

    if (!group) {
      // Anyone may fetch an existing room's button; only admins create a room.
      if (!(await isAdminSender(ctx))) {
        await ctx.reply(MSG.adminOnly);
        return;
      }
      const res = await upsertGroup(deps.pool, {
        telegramChatId: chat.id,
        title: chat.title,
        createdByTelegramId: ctx.from?.id ?? null,
      });
      group = res.group;
      created = res.created;
    }

    const url = roomUrl(ctx.me.username, deps.miniAppShortName, group.publicId);
    const kb = new InlineKeyboard().url(MSG.playButton, url);
    let text = created ? MSG.roomCreated : MSG.roomExists;
    await ctx.reply(text, { reply_markup: kb });
  }

  // /room is the group command; /start is only the entry point of a private chat.
  bot.command('room', handleRoom);
  bot.command('start', async (ctx) => {
    if (ctx.chat.type !== 'private') return;
    await rememberCanDm(ctx.from, true);
    await handleRoom(ctx);
  });

  // The bot can write to a user in private from Start (or an unblock) until a block. Invitations go
  // only to such users, so this is tracked from every signal Telegram gives.
  async function rememberCanDm(
    from: { id: number; first_name: string; last_name?: string; username?: string; language_code?: string; is_bot?: boolean } | undefined,
    canDm: boolean,
  ): Promise<void> {
    if (!from || from.is_bot) return;
    try {
      await setCanDm(
        deps.pool,
        {
          id: from.id,
          firstName: from.first_name,
          lastName: from.last_name ?? null,
          username: from.username ?? null,
          languageCode: from.language_code ?? null,
        },
        canDm,
      );
    } catch (err) {
      console.error('Could not record private-message access', err);
    }
  }

  // The user allowed the bot to write to them from the Mini App (requestWriteAccess).
  bot.on('message:write_access_allowed', (ctx) => rememberCanDm(ctx.from, true));

  // Admin statistics: private chat only, silently ignored for everyone else.
  bot.command('stats', async (ctx) => {
    if (ctx.chat.type !== 'private') return;
    if (deps.adminTelegramId == null || ctx.from?.id !== deps.adminTelegramId) return;
    const [users, groups] = await Promise.all([countUsers(deps.pool), countGroups(deps.pool)]);
    await ctx.reply(MSG.stats({ users, groups, activeGames: deps.activeGames?.() ?? 0 }));
  });

  // Owner-only payment tools, private chat only. /payments lists a user's payments with their charge ids,
  // /refund returns the Stars of one payment and takes the item away.
  const isOwnerChat = (ctx: { chat: { type: string }; from?: { id: number } }): boolean =>
    ctx.chat.type === 'private' && deps.adminTelegramId != null && ctx.from?.id === deps.adminTelegramId;

  bot.command('payments', async (ctx) => {
    if (!isOwnerChat(ctx) || !deps.cosmetics) return;
    const username = ctx.match.trim().replace(/^@/, '');
    if (!/^[A-Za-z0-9_]{3,32}$/.test(username)) {
      await ctx.reply(MSG.paymentsUsage);
      return;
    }
    await ctx.reply(MSG.payments(username, await deps.cosmetics.payments(username)));
  });

  bot.command('refund', async (ctx) => {
    if (!isOwnerChat(ctx) || !deps.cosmetics) return;
    const chargeId = ctx.match.trim();
    if (!chargeId || /\s/.test(chargeId)) {
      await ctx.reply(MSG.refundUsage);
      return;
    }
    try {
      const done = await deps.cosmetics.refund(chargeId);
      await ctx.reply(MSG.refunded(done.itemId, done.stars));
    } catch (err) {
      if (err instanceof CosmeticsError) await ctx.reply(MSG.refundErrors[err.code as keyof typeof MSG.refundErrors] ?? MSG.refundFailed);
      else {
        console.error('Refund failed', chargeId, err);
        await ctx.reply(MSG.refundFailed);
      }
    }
  });

  // Group upgraded to a supergroup: the chat id changes, keep the room.
  bot.on('message:migrate_to_chat_id', async (ctx) => {
    await migrateGroupChatId(deps.pool, ctx.chat.id, ctx.message.migrate_to_chat_id);
  });

  bot.on('message:new_chat_title', async (ctx) => {
    await updateGroupTitle(deps.pool, ctx.chat.id, ctx.message.new_chat_title);
  });

  // Greet when the bot is added to a group.
  bot.on('my_chat_member', async (ctx) => {
    const { chat, old_chat_member: before, new_chat_member: after } = ctx.myChatMember;
    if (chat.type === 'private') {
      // Start or unblock: 'member'; blocking the bot: 'kicked'.
      if (after.status === 'member') await rememberCanDm(ctx.myChatMember.from, true);
      else if (after.status === 'kicked') await rememberCanDm(ctx.myChatMember.from, false);
      return;
    }
    if (chat.type !== 'group' && chat.type !== 'supergroup') return;
    const wasOut = before.status === 'left' || before.status === 'kicked';
    const isIn = after.status === 'member' || after.status === 'administrator';
    if (wasOut && isIn) await ctx.api.sendMessage(chat.id, MSG.addedToGroup);
  });

  // Stars payments. Telegram waits ten seconds for the answer to a pre-checkout query; a payment is
  // only taken after it is confirmed. The item is granted when the payment is reported as successful.
  bot.on('pre_checkout_query', async (ctx) => {
    const q = ctx.preCheckoutQuery;
    let error: string | null = 'Payments are unavailable right now.';
    try {
      if (deps.cosmetics) error = await deps.cosmetics.checkout(q.from.id, q);
    } catch (err) {
      console.error('Pre-checkout check failed', err);
    }
    await ctx.answerPreCheckoutQuery(error === null, error === null ? undefined : error);
  });

  bot.on('message:successful_payment', async (ctx) => {
    // Not caught here on purpose: grammY logs it through bot.catch, and the charge id in the log
    // is what lets the owner grant the item by hand or refund the Stars.
    await deps.cosmetics?.completePayment(ctx.from.id, ctx.message.successful_payment);
  });

  bot.catch((err) => {
    console.error('Bot error while handling update', err.ctx.update.update_id, err.error);
  });

  return bot;
}
