import type { Api } from 'grammy';

export type MemberStatus = 'creator' | 'administrator' | 'member' | 'restricted' | 'left' | 'kicked';

export interface ChatMemberInfo {
  status: MemberStatus;
  /** Currently in the chat (restricted users count only if still present). */
  isMember: boolean;
  isAdmin: boolean;
}

/** Looks up a user's standing in a chat. Throws if Telegram cannot answer. */
export interface ChatMemberLookup {
  get(chatId: number, userId: number): Promise<ChatMemberInfo>;
}

export function grammyMemberLookup(api: Api): ChatMemberLookup {
  return {
    async get(chatId, userId) {
      const m = await api.getChatMember(chatId, userId);
      const status = m.status as MemberStatus;
      const isAdmin = status === 'creator' || status === 'administrator';
      const isMember =
        isAdmin || status === 'member' || (status === 'restricted' && (m as any).is_member === true);
      return { status, isMember, isAdmin };
    },
  };
}
