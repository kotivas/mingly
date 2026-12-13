// User-facing bot texts, kept in one place for easy editing/localization.
export const MSG = {
  roomCreated: 'Комната создана. Присоединяйтесь к игре!',
  roomExists: 'Присоединяйтесь к игре!',
  adminOnly: 'Создать игровую комнату может только администратор группы.',
  privateHint: 'Mingly работает в группах. Добавьте бота в чат и отправьте /room.',
  addedToGroup: 'Чтобы создать игровую комнату, отправьте /room.',
  playButton: 'Играть',
  addToGroupButton: 'Добавить в группу',
  // The invitation goes to the invitee's private chat, in their language.
  invite: {
    ru: (name: string, group: string) => `${name} приглашает вас сыграть в «${group}»!`,
    en: (name: string, group: string) => `${name} invites you to play in “${group}”!`,
  },
  inviteJoinButton: { ru: 'Присоединиться', en: 'Join' },
  stats: (s: { users: number; groups: number; activeGames: number }) =>
    `Users: ${s.users}\nGroups: ${s.groups}\nActive Games: ${s.activeGames}`,
  payments: (username: string, rows: { chargeId: string; itemId: string; stars: number; paidAt: Date; refundedAt: Date | null }[]) =>
    rows.length === 0
      ? `No payments from @${username}.`
      : [`Payments from @${username}:`, ...rows.map((r) => `${r.paidAt.toISOString().slice(0, 16).replace('T', ' ')} UTC · ${r.itemId} · ${r.stars} ⭐${r.refundedAt ? ' · refunded' : ''}\n${r.chargeId}`)].join('\n\n'),
  paymentsUsage: 'Usage: /payments @username',
  refundUsage: 'Usage: /refund <charge_id>',
  refunded: (itemId: string, stars: number) => `Refunded ${stars} ⭐ for ${itemId}. The item was taken away.`,
  refundErrors: {
    unknown_payment: 'No payment with this charge id.',
    already_refunded: 'This payment was already refunded.',
    payments_unavailable: 'Refunds are unavailable.',
  },
  refundFailed: 'Telegram refused the refund. See the server log.',
} as const;