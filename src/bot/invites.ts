import { GrammyError, InlineKeyboard, type Api } from 'grammy';
import type { InviteSender } from '../invites/service.js';
import { MSG } from './messages.js';
import { roomUrl } from './index.js';

export interface InviteSenderOptions {
  miniAppShortName: string;
  /** The bot's username; looked up once (getMe) when the first invitation goes out. */
  botUsername?: () => Promise<string>;
}

/** Sends an invitation as a private message with a button that opens the inviting group's room. */
export function createInviteSender(api: Api, opts: InviteSenderOptions): InviteSender {
  let username: Promise<string> | null = null;
  const botUsername =
    opts.botUsername ??
    (() => (username ??= api.getMe().then((me) => me.username).catch((err) => {
      username = null; // try again next time
      throw err;
    })));

  return {
    async send(m) {
      const lang = m.language?.toLowerCase().startsWith('ru') ? 'ru' : 'en';
      const text = MSG.invite[lang](m.inviterName, m.groupTitle);
      const url = roomUrl(await botUsername(), opts.miniAppShortName, m.groupPublicId);
      const keyboard = new InlineKeyboard().url(MSG.inviteJoinButton[lang], url);
      try {
        await api.sendMessage(m.toTelegramId, text, { reply_markup: keyboard });
        return 'sent';
      } catch (err) {
        // 403: the user blocked the bot or deactivated the account; 400 "chat not found": never started it.
        if (err instanceof GrammyError && (err.error_code === 403 || (err.error_code === 400 && /chat not found/i.test(err.description)))) {
          return 'blocked';
        }
        throw err;
      }
    },
  };
}
