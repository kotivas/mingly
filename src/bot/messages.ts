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
} as const;