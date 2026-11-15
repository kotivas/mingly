import type { ChatMemberInfo, ChatMemberLookup, MemberStatus } from '../../src/telegram/members.js';

/** In-memory chat membership. Unknown users are reported as having left. */
export class FakeMembers implements ChatMemberLookup {
  private readonly statuses = new Map<string, MemberStatus>();
  failWith: Error | null = null;
  calls = 0;

  set(chatId: number, userId: number, status: MemberStatus): this {
    this.statuses.set(`${chatId}:${userId}`, status);
    return this;
  }

  async get(chatId: number, userId: number): Promise<ChatMemberInfo> {
    this.calls++;
    if (this.failWith) throw this.failWith;
    const status = this.statuses.get(`${chatId}:${userId}`) ?? 'left';
    const isAdmin = status === 'creator' || status === 'administrator';
    return { status, isAdmin, isMember: isAdmin || status === 'member' };
  }
}
