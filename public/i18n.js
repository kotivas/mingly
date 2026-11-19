// Translations and language state. Plural entries are objects keyed by Intl.PluralRules categories.

const STRINGS = {
  ru: {
    'tab.profile': 'Профиль',
    'tab.group': 'Комната',
    'tab.settings': 'Настройки',

    'profile.average': 'Средний рейтинг',
    'profile.average.empty': 'Рейтинг появится после первой игры',
    'profile.groups': 'Группы',
    'profile.groupCount': { one: '{n} группа', few: '{n} группы', many: '{n} групп', other: '{n} группы' },
    'profile.empty': 'Здесь появятся группы, в которых вы открыли Mingly.',

    'settings.appearance': 'Оформление',
    'settings.theme': 'Тема',
    'settings.language': 'Язык',
    'theme.light': 'Светлая',
    'theme.dark': 'Тёмная',
    'theme.system': 'Как на устройстве',

    'group.members': { one: '{n} участник', few: '{n} участника', many: '{n} участников', other: '{n} участника' },
    'group.online': '{n} в сети',
    'group.room': 'Комната',
    'group.leaderboard': 'Рейтинг группы',
    'group.place': '{rank}-е место из {total}',
    'group.alone': 'Пока в рейтинге один',
    'group.you': 'вы',
    'group.admin': 'админ',
    'group.offline': 'не в сети',
    'group.playing': 'играет',
    'group.ready': 'готов',

    'record.none': 'Ещё не играли',
    'record.games': { one: '{n} игра', few: '{n} игры', many: '{n} игр', other: '{n} игры' },
    'record.winRate': '{n}% побед',
    'record.summary': '{games} • {rate}',
    'record.noGames': 'Пока без игр',

    'lobby.connecting': 'Подключаемся…',
    'lobby.reconnecting': 'Переподключение…',
    'lobby.matchOn': 'Матч идёт.',
    'lobby.spectating': 'Матч идёт, вы наблюдаете.',
    'lobby.waiting': 'Готовы {ready} из {online}. Ждём остальных…',
    'lobby.callFriends': 'Нажмите «Готов» и позовите друзей: игра начнётся от {min} игроков.',
    'lobby.pressReady': 'Нажмите «Готов». Игра начнётся от {min} игроков.',
    'vote.title': 'Выберите игру',
    'vote.chosen': 'Игра выбрана',
    'vote.starting': 'Начинаем…',
    'vote.progress': 'Проголосовали {done} из {total}',
    'vote.watching': 'Игроки выбирают игру, вы наблюдаете',
    'vote.needs': 'Нужно: {range}',
    'err.voting_in_progress': 'Идёт голосование за игру',
    'lobby.ready': 'Готов',
    'lobby.notReady': 'Не готов',

    'game.yourTurn': 'Ваш ход',
    'game.turnOf': 'Ходит {names}',
    'game.watching': 'Вы наблюдаете. Ходит {names}',
    'game.timeLeft': 'Осталось {sec} с',
    'game.spectating': 'Вы наблюдаете за игрой',
    'game.resign': 'Сдаться',
    'game.resignConfirm': 'Точно сдаться?',
    'game.back': 'В лобби',
    'game.name.tictactoe': 'Крестики-нолики',
    'game.name.blackjack': 'Блэкджек',
    'game.players': { one: '{n} игрок', few: '{n} игрока', many: '{n} игроков', other: '{n} игрока' },
    'game.playersRange': '{min}–{max} игроков',
    'game.unsupported': 'Эта игра пока не поддерживается в приложении.',
    'result.aborted': 'Матч отменён. Рейтинг не изменился.',
    'result.draw': 'Ничья',
    'result.win': 'Вы победили!',
    'result.lose': 'Вы проиграли',
    'result.place': 'Ваше место: {place} из {total}',
    'result.winner': 'Победил {name}',
    'result.over': 'Матч закончен',
    'result.rating': 'Рейтинг {rating} ({delta})',

    'ttt.cell': 'Клетка {n}',
    'ttt.youPlay': 'Вы играете за {mark}',

    'bj.stood': 'Хватит',
    'bj.bust': 'Перебор',
    'bj.blackjack': 'Блэкджек!',
    'bj.out': 'Без фишек',
    'bj.left': 'Вышел',
    'bj.win': 'выигрыш',
    'bj.lose': 'проигрыш',
    'bj.push': 'ничья',
    'bj.resultBlackjack': 'блэкджек',
    'bj.dealer': 'Дилер',
    'bj.turn': 'Ходит',
    'bj.chips': 'Фишки {n}',
    'bj.chipsBet': 'Фишки {n}, ставка {bet}',
    'bj.round': 'Раздача {n} из {total}',
    'bj.previous': 'Прошлая раздача: {parts}',
    'bj.last': 'Последняя раздача: {parts}',
    'bj.hit': 'Взять',
    'bj.stand': 'Хватит',
    'bj.double': 'Удвоить',
    
    'ul.kind.skip': 'Пропуск',
    'ul.kind.reverse': 'Смена направления',
    'ul.kind.draw2': 'Возьми 2 карты',
    'ul.kind.wild4': 'Смена цвета +4',
    'ul.kind.wild': 'Смена цвета',

    'ul.card.wild': '{value}',
    'ul.card.colored': '{value}, цвет {color}',

    'ul.color.0': 'Красный',
    'ul.color.1': 'Жёлтый',
    'ul.color.2': 'Зелёный',
    'ul.color.3': 'Синий',

    'ul.cards': '{n} карт',
    'ul.player': '{name}, {cards}',
    'ul.left': 'Вышел из игры',

    'ul.pts': '{n} очков',

    'ul.draw': 'Взять карту',
    'ul.currentColor': 'Текущий цвет: {color}',

    'ul.dir.fwd': 'По часовой стрелке',
    'ul.dir.back': 'Против часовой стрелки',

    'ul.won': '{name} победил!',
    'ul.place': '{n} место',
    'ul.youPlaced': 'Вы закончили: {n} место. Остальные играют дальше',
    'ul.youLeft': 'Вы вышли из игры',

    'ul.pass': 'Пас',
    'ul.hintDrawn': 'Вы уже взяли карту',
    'ul.hintPass': 'Вы можете пропустить ход',
    'ul.hintPlay': 'Выберите карту',
    'ul.hintDraw': 'Возьмите карту',

    'ul.pickColor': 'Выберите цвет',
    'ul.cancel': 'Отмена',

    'game.name.durak': 'Дурак',

    // Status line
    'dk.line.lead': 'Ваш ход — одна карта или несколько одного достоинства',
    'dk.line.add': 'Подкиньте карты или нажмите «Бито»',
    'dk.line.defend': 'Отбейте карты или возьмите',
    'dk.line.pick': 'Нажмите на карту, которую бьёте',
    'dk.line.throw': '{name} берёт — подкидывайте',
    'dk.line.durak': '{name} остаётся в дураках',
    'dk.line.draw': 'Ничья',
    'dk.line.over': 'Матч окончен',

    // How a bout ended (shown for a moment before the next one)
    'dk.result.beaten': 'Бито',
    'dk.result.taken': '{name} берёт карты',
    'dk.result.cancelled': 'Ход отменён',

    // Buttons
    'dk.take': 'Беру',
    'dk.play': 'Выложить',
    'dk.playCount': 'Выложить ({n})',
    'dk.pass': 'Бито',
    'dk.passTake': 'Хватит',

    // Table
    'dk.role.attack': 'Атака',
    'dk.role.defend': 'Защита',
    'dk.status.out': 'вышел',
    'dk.status.left': 'сдался',
    'dk.durak': 'Дурак',
    'dk.trump': 'Козырь',
    'dk.discard': 'Бито: {n}',
    'dk.deck': { one: 'В колоде {n} карта', few: 'В колоде {n} карты', many: 'В колоде {n} карт', other: 'В колоде {n} карты' },
    'dk.cards': { one: '{n} карта', few: '{n} карты', many: '{n} карт', other: '{n} карты' },

    // Server error codes (err.<code>)
    'err.not_your_turn': 'Сейчас не ваш ход',
    'err.match_finished': 'Матч уже окончен',
    'err.not_in_hand': 'У вас нет такой карты',
    'err.cannot_beat': 'Эта карта не бьёт',
    'err.rank_not_on_table': 'Подкидывать можно только то достоинство, что уже на столе',
    'err.table_full': 'На столе уже максимум карт',
    'err.must_attack': 'Сначала нужно сходить',
    'err.wrong_phase': 'Сейчас так ходить нельзя',
    'err.mixed_ranks': 'Первым ходом — карты одного достоинства',
    'err.bad_target': 'Эту карту уже отбили',

    'game.watching': 'Вы наблюдаете. Ход: {names}',
    'game.yourTurn': 'Ваш ход',
    'game.turnOf': 'Ход игрока: {names}',
    
    'err.not_your_turn': 'Сейчас не ваш ход.',
    'err.cell_taken': 'Клетка занята.',
    'err.match_finished': 'Матч уже закончен.',
    'err.match_aborted': 'Матч отменён.',
    'err.no_match': 'Матч не идёт.',
    'err.match_in_progress': 'Матч уже идёт.',
    'err.match_failed': 'Не удалось начать матч.',
    'err.not_a_player': 'Вы не участвуете в этом матче.',
    'err.bad_action': 'Не удалось выполнить действие.',
    'err.cannot_double': 'Удвоить сейчас нельзя.',
    'err.internal': 'Ошибка на сервере. Попробуйте ещё раз.',

    'auth.invalid_init_data': 'Не удалось проверить данные Telegram. Откройте приложение заново.',
    'auth.init_data_expired': 'Сессия устарела. Закройте приложение и откройте заново.',
    'auth.no_room': 'Откройте приложение по кнопке в группе.',
    'auth.unknown_room': 'Комната не найдена. Напишите /room в группе.',
    'auth.not_a_member': 'Вы не участник этой группы.',
    'auth.room_unavailable': 'Не удалось проверить группу. Попробуйте позже.',
    'auth.unknown': 'Что-то пошло не так.',
    'auth.title': 'Не получилось войти',
    'ws.denied': 'Нет доступа',
    'ws.tooMany': 'Слишком много подключений',
    'ws.tooManyText': 'Закройте лишние окна приложения и откройте заново.',
    'net.offline': 'Нет связи с сервером.',
    'net.offlineTitle': 'Нет соединения',
    'net.retry': 'Повторить',
    'open.title': 'Откройте из Telegram',
    'open.text': 'Откройте приложение из Telegram.',
  },

  en: {
    'tab.profile': 'Profile',
    'tab.group': 'Room',
    'tab.settings': 'Settings',

    'profile.average': 'Average rating',
    'profile.average.empty': 'Your rating appears after the first game',
    'profile.groups': 'Groups',
    'profile.groupCount': { one: '{n} group', other: '{n} groups' },
    'profile.empty': 'Groups where you open Mingly will show up here.',

    'settings.appearance': 'Appearance',
    'settings.theme': 'Theme',
    'settings.language': 'Language',
    'theme.light': 'Light',
    'theme.dark': 'Dark',
    'theme.system': 'Same as device',

    'group.members': { one: '{n} member', other: '{n} members' },
    'group.online': '{n} online',
    'group.room': 'Room',
    'group.leaderboard': 'Group ranking',
    'group.place': '#{rank} of {total}',
    'group.alone': 'Only one in the ranking',
    'group.you': 'you',
    'group.admin': 'admin',
    'group.offline': 'offline',
    'group.playing': 'playing',
    'group.ready': 'ready',

    'record.none': 'No games yet',
    'record.games': { one: '{n} game', other: '{n} games' },
    'record.winRate': '{n}% win rate',
    'record.summary': '{games} • {rate}',
    'record.noGames': 'No games yet',

    'lobby.connecting': 'Connecting…',
    'lobby.reconnecting': 'Reconnecting…',
    'lobby.matchOn': 'A match is on.',
    'lobby.spectating': 'A match is on, you are watching.',
    'lobby.waiting': '{ready} of {online} ready. Waiting for the others…',
    'lobby.callFriends': 'Tap Ready and invite friends: a game starts with {min} players.',
    'lobby.pressReady': 'Tap Ready. A game starts with {min} players.',
    'vote.title': 'Pick a game',
    'vote.chosen': 'Game picked',
    'vote.starting': 'Starting…',
    'vote.progress': '{done} of {total} voted',
    'vote.watching': 'The players are choosing a game, you are watching',
    'vote.needs': 'Needs: {range}',
    'err.voting_in_progress': 'A game vote is on',
    'lobby.ready': 'Ready',
    'lobby.notReady': 'Not ready',

    'game.yourTurn': 'Your turn',
    'game.turnOf': '{names} to move',
    'game.watching': 'You are watching. {names} to move',
    'game.timeLeft': '{sec} s left',
    'game.spectating': 'You are watching',
    'game.resign': 'Resign',
    'game.resignConfirm': 'Really resign?',
    'game.back': 'Back to lobby',
    'game.name.tictactoe': 'Tic-tac-toe',
    'game.name.blackjack': 'Blackjack',
    'game.players': { one: '{n} player', other: '{n} players' },
    'game.playersRange': '{min}–{max} players',
    'game.unsupported': 'This game is not supported in the app yet.',
    'result.aborted': 'The match was cancelled. Rating is unchanged.',
    'result.draw': 'Draw',
    'result.win': 'You won!',
    'result.lose': 'You lost',
    'result.place': 'Your place: {place} of {total}',
    'result.winner': '{name} won',
    'result.over': 'Match over',
    'result.rating': 'Rating {rating} ({delta})',

    'ttt.cell': 'Cell {n}',
    'ttt.youPlay': 'You play {mark}',

    'bj.stood': 'Stand',
    'bj.bust': 'Bust',
    'bj.blackjack': 'Blackjack!',
    'bj.out': 'Out of chips',
    'bj.left': 'Left',
    'bj.win': 'win',
    'bj.lose': 'loss',
    'bj.push': 'push',
    'bj.resultBlackjack': 'blackjack',
    'bj.dealer': 'Dealer',
    'bj.turn': 'Playing',
    'bj.chips': 'Chips {n}',
    'bj.chipsBet': 'Chips {n}, bet {bet}',
    'bj.round': 'Round {n} of {total}',
    'bj.previous': 'Previous round: {parts}',
    'bj.last': 'Last round: {parts}',
    'bj.hit': 'Hit',
    'bj.stand': 'Stand',
    'bj.double': 'Double',

    'ul.kind.skip': 'Skip',
    'ul.kind.reverse': 'Reverse',
    'ul.kind.draw2': 'Draw 2',
    'ul.kind.wild4': 'Wild Draw 4',
    'ul.kind.wild': 'Wild',

    'ul.card.wild': '{value}',
    'ul.card.colored': '{color} {value}',

    'ul.color.0': 'Red',
    'ul.color.1': 'Yellow',
    'ul.color.2': 'Green',
    'ul.color.3': 'Blue',

    'ul.cards': '{n} cards',
    'ul.player': '{name}, {cards}',
    'ul.left': 'Out of the game',

    'ul.pts': '{n} points',

    'ul.draw': 'Draw a card',
    'ul.currentColor': 'Current color: {color}',

    'ul.dir.fwd': 'Clockwise',
    'ul.dir.back': 'Counterclockwise',

    'ul.won': '{name} won!',
    'ul.place': 'Place {n}',
    'ul.youPlaced': 'You are out of cards: place {n}. The others play on',
    'ul.youLeft': 'You are out of the game',

    'ul.pass': 'Pass',
    'ul.hintDrawn': 'You have already drawn a card',
    'ul.hintPass': 'You can pass your turn',
    'ul.hintPlay': 'Choose a card to play',
    'ul.hintDraw': 'Draw a card',

    'ul.pickColor': 'Choose a color',
    'ul.cancel': 'Cancel',

    'game.name.durak': 'Durak',

    // Status line
    'dk.line.lead': 'Your move — one card or several of the same rank',
    'dk.line.add': 'Add cards or tap “Done”',
    'dk.line.defend': 'Beat the cards or take them',
    'dk.line.pick': 'Tap the card you are beating',
    'dk.line.throw': '{name} is taking — throw in cards',
    'dk.line.durak': '{name} is the durak',
    'dk.line.draw': 'Draw',
    'dk.line.over': 'Match over',

    // How a bout ended (shown for a moment before the next one)
    'dk.result.beaten': 'Beaten',
    'dk.result.taken': '{name} takes the cards',
    'dk.result.cancelled': 'Bout cancelled',

    // Buttons
    'dk.take': 'Take',
    'dk.play': 'Play',
    'dk.playCount': 'Play ({n})',
    'dk.pass': 'Done',
    'dk.passTake': 'Enough',

    // Table
    'dk.role.attack': 'Attack',
    'dk.role.defend': 'Defend',
    'dk.status.out': 'out',
    'dk.status.left': 'left',
    'dk.durak': 'Durak',
    'dk.trump': 'Trump',
    'dk.discard': 'Discard: {n}',
    'dk.deck': { one: '{n} card in the deck', other: '{n} cards in the deck' },
    'dk.cards': { one: '{n} card', other: '{n} cards' },

    // Server error codes (err.<code>)
    'err.not_your_turn': 'It is not your turn',
    'err.match_finished': 'The match is already over',
    'err.not_in_hand': 'You do not have that card',
    'err.cannot_beat': 'That card does not beat it',
    'err.rank_not_on_table': 'You can only add a rank that is already on the table',
    'err.table_full': 'The table is full',
    'err.must_attack': 'You have to lead a card first',
    'err.wrong_phase': 'You cannot do that right now',
    'err.mixed_ranks': 'A lead must be cards of one rank',
    'err.bad_target': 'That card is already beaten',

    'game.watching': 'You are spectating. Turn: {names}',
    'game.yourTurn': 'Your turn',
    'game.turnOf': "{names}'s turn",

    'err.not_your_turn': 'It is not your turn.',
    'err.cell_taken': 'That cell is taken.',
    'err.match_finished': 'The match is already over.',
    'err.match_aborted': 'The match was cancelled.',
    'err.no_match': 'No match is running.',
    'err.match_in_progress': 'A match is already on.',
    'err.match_failed': 'The match could not be started.',
    'err.not_a_player': 'You are not in this match.',
    'err.bad_action': 'That action could not be done.',
    'err.cannot_double': 'You cannot double now.',
    'err.internal': 'Server error. Try again.',

    'auth.invalid_init_data': 'Telegram data could not be verified. Reopen the app.',
    'auth.init_data_expired': 'The session expired. Close the app and open it again.',
    'auth.no_room': 'Open the app with the button in a group.',
    'auth.unknown_room': 'Room not found. Send /room in the group.',
    'auth.not_a_member': 'You are not a member of this group.',
    'auth.room_unavailable': 'Could not check the group. Try again later.',
    'auth.unknown': 'Something went wrong.',
    'auth.title': 'Could not sign in',
    'ws.denied': 'No access',
    'ws.tooMany': 'Too many connections',
    'ws.tooManyText': 'Close the extra app windows and open it again.',
    'net.offline': 'No connection to the server.',
    'net.offlineTitle': 'No connection',
    'net.retry': 'Try again',
    'open.title': 'Open from Telegram',
    'open.text': 'Open the app from Telegram.',
  },
};

export const LANGUAGES = ['ru', 'en'];
const STORE_KEY = 'mingly.lang';

let lang = 'ru';
let rules = new Intl.PluralRules(lang);

function readStored() {
  try {
    const v = localStorage.getItem(STORE_KEY);
    return LANGUAGES.includes(v) ? v : null;
  } catch {
    return null;
  }
}

/** Initial language: the saved choice, else Telegram's language, else the browser's. */
export function initLang(telegramCode) {
  const guess = (telegramCode || navigator.language || 'ru').slice(0, 2).toLowerCase();
  setLang(readStored() ?? (guess === 'ru' ? 'ru' : 'en'), false);
}

export function setLang(next, save = true) {
  if (!LANGUAGES.includes(next)) return;
  lang = next;
  rules = new Intl.PluralRules(next);
  document.documentElement.lang = next;
  if (save) {
    try {
      localStorage.setItem(STORE_KEY, next);
    } catch {
      // Storage can be blocked; the choice then lasts until the app closes.
    }
  }
}

export function getLang() {
  return lang;
}

/** Translate `key`; `params.n` selects the plural form when the entry has forms. */
export function t(key, params = {}) {
  let value = STRINGS[lang][key] ?? STRINGS.ru[key] ?? key;
  if (typeof value === 'object') value = value[rules.select(params.n)] ?? value.other;
  return value.replace(/\{(\w+)\}/g, (m, name) => (name in params ? String(params[name]) : m));
}
