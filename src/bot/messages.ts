// User-facing bot texts, kept in one place for easy editing/localization.
export const MSG = {
  roomCreated: 'Комната создана. Жмите кнопку, заходите и готовьтесь играть.',
  roomExists: 'Комната этой группы уже создана.',
  adminOnly: 'Создать комнату может только администратор группы.',
  privateHint: 'Я работаю в группах. Добавь меня в чат и напиши там /start.',
  addedToGroup: 'Привет! Напишите /start, чтобы создать комнату для игр.',
  makeMeAdmin:
    'Сделайте меня администратором (достаточно без дополнительных прав), иначе я не смогу надёжно проверять участников.',
  playButton: 'Играть',
  addToGroupButton: 'Добавить в группу',
} as const;
