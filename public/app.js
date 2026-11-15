// Mini App client: authenticate via Telegram initData, then lobby and matches over WebSocket.
// All dynamic text goes through textContent; names and titles are user-controlled.

// Client renderers per game id. Each exports render(host, ctx), see games/tictactoe.js.
import * as tictactoe from './games/tictactoe.js';
import * as blackjack from './games/blackjack.js';

const GAMES = { tictactoe, blackjack };

// Game-specific error codes shown to the player; unknown codes are ignored.
const ACTION_ERRORS = {
  not_your_turn: 'Сейчас не ваш ход.',
  cell_taken: 'Клетка занята.',
  match_finished: 'Матч уже закончен.',
  match_aborted: 'Матч отменён.',
  no_match: 'Матч не идёт.',
};

const tg = window.Telegram?.WebApp;
const root = document.getElementById('app');

const AUTH_ERRORS = {
  invalid_init_data: 'Не удалось проверить данные Telegram. Откройте приложение заново.',
  init_data_expired: 'Сессия устарела. Закройте приложение и откройте заново.',
  no_room: 'Откройте приложение по кнопке в группе.',
  unknown_room: 'Комната не найдена. Напишите /start в группе.',
  not_a_member: 'Вы не участник этой группы.',
  room_unavailable: 'Не удалось проверить группу. Попробуйте позже.',
};

// WebSocket close codes, see src/server/ws.ts.
const WS = { invalidSession: 4401, notAMember: 4403, rateLimited: 4429 };

let session = null;
let profile = null;
let me = null;
let lobby = null;
let match = null;
// Match id whose result screen the player already closed.
let dismissedMatchId = null;
// Server clock minus local clock, from the last `match` message.
let clockSkew = 0;
let confirmResign = false;
let toastTimer = null;
const names = new Map();
let socket = null;
let retry = 0;
let reconnectTimer = null;
let relogins = 0;

const ui = {};

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

/** Russian plural form for `n`: forms = [one, few, many]. */
function plural(n, forms) {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return forms[0];
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return forms[1];
  return forms[2];
}

function showFatal(message, title = 'Не получилось войти', canRetry = false) {
  const box = el('div', undefined, 'state');
  box.append(el('h1', title), el('p', message));
  if (canRetry) {
    const again = el('button', 'Повторить');
    again.addEventListener('click', () => location.reload());
    box.append(again);
  }
  root.replaceChildren(box);
}

// Light or dark follows Telegram; the CSS also reacts to the system setting outside Telegram.
function applyScheme() {
  const dark = tg?.colorScheme ? tg.colorScheme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  document.documentElement.dataset.scheme = dark ? 'dark' : 'light';
}

// --- Avatars and rows --------------------------------------------------

function initial(name) {
  return (Array.from(name.trim())[0] ?? '?').toUpperCase();
}

/** Stable hue for a user or group, so the same name always gets the same color. */
function hueOf(key) {
  // FNV-1a, so that neighbouring ids (1, 2, 3) still get clearly different hues.
  let h = 2166136261;
  for (const ch of String(key)) h = Math.imul(h ^ ch.codePointAt(0), 16777619) >>> 0;
  return h % 360;
}

// Only https photos are used; a broken photo falls back to the initial underneath.
function avatar({ key, name, photoUrl }, size = '') {
  const node = el('span', initial(name), `av ${size}`.trim());
  node.setAttribute('aria-hidden', 'true');
  node.style.setProperty('--h', String(hueOf(key)));
  if (typeof photoUrl === 'string' && photoUrl.startsWith('https://')) {
    const img = el('img');
    img.alt = '';
    img.loading = 'lazy';
    img.referrerPolicy = 'no-referrer';
    img.src = photoUrl;
    img.addEventListener('error', () => img.remove());
    node.append(img);
  }
  return node;
}

function row({ lead, title, titleNote, sub, end, endClass, className }) {
  const li = el('li', undefined, className);
  const main = el('div', undefined, 'row-main');
  const titleNode = el('div', title, 'row-title');
  if (titleNote) titleNode.append(el('span', titleNote, 'muted'));
  main.append(titleNode);
  if (sub) main.append(el('div', sub, 'row-sub'));
  li.append(...lead, main);
  if (end !== undefined) li.append(el('div', end, `row-end ${endClass ?? ''}`.trim()));
  return li;
}

// --- Layout --------------------------------------------------------------

function buildUi() {
  ui.head = el('header', undefined, 'head');
  ui.groupTitle = el('h1');
  ui.groupSub = el('p', '', 'muted');
  ui.me = el('section', undefined, 'group profile');

  ui.roomTitle = el('h2', 'Комната', 'sect');
  ui.list = el('ul', undefined, 'list players');
  ui.status = el('p', 'Подключаемся…', 'foot status');

  ui.boardTitle = el('h2', 'Рейтинг группы', 'sect');
  ui.boardTitle.hidden = true;
  ui.leaders = el('ol', undefined, 'list leaders');

  ui.lobby = el('div', undefined, 'screen');
  ui.lobby.append(ui.head, ui.me, ui.roomTitle, ui.list, ui.status, ui.boardTitle, ui.leaders);

  ui.button = el('button', 'Готов');
  ui.button.disabled = true;
  ui.button.addEventListener('click', onReadyClick);
  ui.bar = el('div', undefined, 'bar');
  ui.bar.append(ui.button);

  ui.turn = el('div', '', 'turn');
  ui.timer = el('div', '', 'timer muted');
  ui.board = el('div', undefined, 'board');
  ui.toast = el('div', '', 'toast');
  ui.result = el('div', '', 'result');
  ui.ratingChange = el('div', '', 'rating-change');
  ui.resign = el('button', 'Сдаться', 'secondary');
  ui.resign.addEventListener('click', onResignClick);
  ui.back = el('button', 'В лобби');
  ui.back.addEventListener('click', onBackClick);
  ui.game = el('div', undefined, 'screen');
  ui.game.hidden = true;
  ui.game.append(ui.turn, ui.timer, ui.board, ui.toast, ui.result, ui.ratingChange, ui.resign, ui.back);

  root.replaceChildren(ui.lobby, ui.game, ui.bar);
}

function fullName(user) {
  return [user.firstName, user.lastName].filter(Boolean).join(' ') || `#${user.id ?? user.userId}`;
}

function renderHeader() {
  const { group } = profile;
  const members = `${group.memberCount} ${plural(group.memberCount, ['участник', 'участника', 'участников'])}`;
  const online = lobby ? lobby.players.filter((p) => p.online).length : 0;
  ui.groupTitle.textContent = group.title;
  ui.groupSub.textContent = online > 0 ? `${members}, ${online} в сети` : members;
  const text = el('div');
  text.append(ui.groupTitle, ui.groupSub);
  ui.head.replaceChildren(avatar({ key: group.title, name: group.title }, 'tile'), text);
}

function placeText(p) {
  if (p.group.memberCount < 2) return 'Пока в рейтинге один';
  return `${p.member.rank}-е место из ${p.group.memberCount}`;
}

function recordText(m) {
  if (m.gamesPlayed === 0) return 'Ещё не играли';
  const wins = `${m.wins} ${plural(m.wins, ['победа', 'победы', 'побед'])}`;
  const games = m.gamesPlayed % 10 === 1 && m.gamesPlayed % 100 !== 11 ? 'игре' : 'играх';
  return `${wins} в ${m.gamesPlayed} ${games}`;
}

// The rating figure counts to its new value when the lobby is on screen after a match.
let ratingShown = null;
let ratingAnimation = 0;

function syncRatingFigure() {
  const target = profile.member.rating;
  if (ratingShown === null || ratingShown === target || !ui.ratingFigure) {
    ratingShown = target;
    if (ui.ratingFigure) ui.ratingFigure.textContent = String(target);
    return;
  }
  const from = ratingShown;
  ratingShown = target;
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
    ui.ratingFigure.textContent = String(target);
    return;
  }
  const started = performance.now();
  const frame = (now) => {
    const t = Math.min(1, (now - started) / 700);
    const eased = 1 - (1 - t) ** 3;
    ui.ratingFigure.textContent = String(Math.round(from + (target - from) * eased));
    if (t < 1) ratingAnimation = requestAnimationFrame(frame);
  };
  cancelAnimationFrame(ratingAnimation);
  ratingAnimation = requestAnimationFrame(frame);
}

function renderProfile() {
  const { user, member } = profile;
  const name = fullName(user);

  const who = el('div');
  who.append(el('div', name, 'profile-name'));
  if (user.username) who.append(el('div', `@${user.username}`, 'muted'));
  const top = el('div', undefined, 'profile-top');
  top.append(avatar({ key: user.id, name, photoUrl: user.photoUrl }, 'lg'), who);

  ui.ratingFigure = el('span', String(ratingShown ?? member.rating), 'figure');
  const rating = el('div');
  rating.append(ui.ratingFigure, el('span', 'рейтинг в группе', 'muted'));
  const standing = el('div', undefined, 'standing');
  standing.append(el('strong', placeText(profile)), el('span', recordText(member)));
  const stats = el('div', undefined, 'profile-stats');
  stats.append(rating, standing);

  ui.me.replaceChildren(top, stats);
  renderHeader();
  if (ratingShown === null) ratingShown = member.rating;
}

function render() {
  const inGame = match !== null && match.id !== dismissedMatchId;
  ui.lobby.hidden = inGame;
  ui.bar.hidden = inGame;
  ui.game.hidden = !inGame;
  if (inGame) return renderGame();
  renderLobby();
}

function renderLobby() {
  if (!lobby) return;
  const online = lobby.players.filter((p) => p.online);
  const ready = online.filter((p) => p.ready);
  const mine = lobby.players.find((p) => p.userId === me);

  if (lobby.phase === 'playing') {
    const playing = lobby.match.players.includes(me);
    ui.status.textContent = playing ? 'Матч идёт.' : 'Матч идёт, вы наблюдаете.';
  } else if (mine?.ready) {
    ui.status.textContent = `Готовы ${ready.length} из ${online.length}. Ждём остальных…`;
  } else if (online.length < 2) {
    ui.status.textContent = `Нажмите «Готов» и позовите друзей: игра начнётся от ${lobby.limits.min} игроков.`;
  } else {
    ui.status.textContent = `Нажмите «Готов». Игра начнётся от ${lobby.limits.min} игроков.`;
  }

  ui.list.replaceChildren(
    ...lobby.players.map((p) => {
      const name = displayName(p);
      let end = '';
      let endClass = '';
      if (!p.online) end = 'не в сети';
      else if (lobby.phase === 'playing') end = p.inMatch ? 'играет' : '';
      else if (p.ready) {
        end = 'готов';
        endClass = 'ready';
      }
      return row({
        lead: [avatar({ key: p.userId, name, photoUrl: p.photoUrl })],
        title: name,
        titleNote: p.userId === me ? 'вы' : '',
        end,
        endClass,
        className: p.online ? '' : 'offline',
      });
    }),
  );

  ui.button.textContent = mine?.ready ? 'Не готов' : 'Готов';
  ui.button.classList.toggle('tint', Boolean(mine?.ready));
  ui.button.disabled = !(socket?.readyState === WebSocket.OPEN) || lobby.phase !== 'lobby';
  renderHeader();
  syncRatingFigure();
}

function displayName(p) {
  return [p.firstName, p.lastName].filter(Boolean).join(' ') || `#${p.userId}`;
}

function nameOf(userId) {
  return names.get(userId) ?? `#${userId}`;
}

async function api(path) {
  if (!session) return null;
  try {
    const res = await fetch(path, { headers: { authorization: `Bearer ${session.token}` } });
    return res.ok ? await res.json() : null;
  } catch {
    // Not critical: what is on screen simply stays.
    return null;
  }
}

async function loadLeaderboard() {
  const body = await api('/api/leaderboard');
  if (body) renderLeaderboard(body.players);
}

async function refreshProfile() {
  const body = await api('/api/me');
  if (!body) return;
  profile = body;
  renderProfile();
  if (!ui.lobby.hidden) syncRatingFigure();
}

function renderLeaderboard(players) {
  ui.boardTitle.hidden = players.length === 0;
  ui.leaders.replaceChildren(
    ...players.map((p, i) => {
      const name = displayName(p);
      const sub =
        p.gamesPlayed === 0
          ? 'Пока без игр'
          : `${p.wins} ${plural(p.wins, ['победа', 'победы', 'побед'])}, ${p.gamesPlayed} ${plural(p.gamesPlayed, ['игра', 'игры', 'игр'])}`;
      const mine = p.userId === profile.user.id;
      return row({
        lead: [el('span', String(i + 1), 'rank'), avatar({ key: p.userId, name, photoUrl: p.photoUrl }, 'sm')],
        title: name,
        titleNote: mine ? 'вы' : '',
        sub,
        end: String(p.rating),
        endClass: 'score',
        className: mine ? 'me' : '',
      });
    }),
  );
}

// Show the rating change of a finished match at once; the full profile is refreshed after it.
function applyRatingChange(next) {
  const mine = next.outcome?.ratings?.find((r) => r.userId === me);
  if (!mine || !profile) return;
  profile.member.rating = mine.after;
}

function onMatch(next) {
  // Ignore stale or reordered messages for the same match.
  if (match && match.id === next.id && next.version < match.version) return;
  if (!match || match.id !== next.id) confirmResign = false;
  const justFinished = next.status === 'finished' && match?.status !== 'finished';
  match = next;
  if (justFinished) {
    applyRatingChange(next);
    refreshProfile();
    loadLeaderboard();
  }
  clockSkew = next.serverTime - Date.now();
  showToast('');
  render();
}

function showToast(text) {
  ui.toast.textContent = text ?? '';
  clearTimeout(toastTimer);
  if (text) toastTimer = setTimeout(() => (ui.toast.textContent = ''), 2500);
}

function remainingMs() {
  const deadline = match?.turn.deadline;
  return deadline == null ? null : deadline - (Date.now() + clockSkew);
}

function renderTimer() {
  const left = remainingMs();
  if (match?.status !== 'active' || left === null) {
    ui.timer.textContent = '';
    return;
  }
  const sec = Math.max(0, Math.ceil(left / 1000));
  ui.timer.textContent = `Осталось ${sec} с`;
}

function resultText() {
  if (match.status === 'aborted') return 'Матч отменён. Рейтинг не изменился.';
  const places = match.outcome?.placements ?? [];
  if (places.length > 0 && places.every((p) => p.place === places[0].place)) return 'Ничья';
  const mine = places.find((p) => p.userId === me);
  // With three or more players a loss is a lower place, not a defeat.
  if (mine && places.length > 2) return mine.place === 1 ? 'Вы победили!' : `Ваше место: ${mine.place} из ${places.length}`;
  if (mine) return mine.place === 1 ? 'Вы победили!' : 'Вы проиграли';
  const first = places.find((p) => p.place === 1);
  return first ? `Победил ${nameOf(first.userId)}` : 'Матч закончен';
}

function ratingText() {
  const mine = match.outcome?.ratings?.find((r) => r.userId === me);
  if (!mine) return '';
  const delta = mine.after - mine.before;
  return `Рейтинг ${mine.after} (${delta > 0 ? '+' : ''}${delta})`;
}

function renderGame() {
  const isPlayer = match.seat !== null;
  const active = match.status === 'active';
  const myTurn = active && match.turn.active.includes(me);

  if (!active) {
    ui.turn.textContent = '';
  } else if (!isPlayer) {
    ui.turn.textContent = `Вы наблюдаете. Ходит ${match.turn.active.map(nameOf).join(', ')}`;
  } else {
    ui.turn.textContent = myTurn ? 'Ваш ход' : `Ходит ${match.turn.active.map(nameOf).join(', ')}`;
  }
  ui.turn.classList.toggle('mine', myTurn);
  renderTimer();

  const game = GAMES[match.gameId];
  if (game) {
    game.render(ui.board, {
      view: match.view,
      canAct: myTurn && socket?.readyState === WebSocket.OPEN,
      send: (action) => socket?.send(JSON.stringify({ type: 'action', action })),
      // Ids inside a game view are user ids as strings.
      name: (id) => nameOf(Number(id)),
    });
  } else {
    ui.board.replaceChildren(el('p', 'Эта игра пока не поддерживается в приложении.', 'muted'));
  }

  ui.result.textContent = active ? '' : resultText();
  ui.ratingChange.textContent = active ? '' : ratingText();
  ui.back.hidden = active;
  ui.resign.hidden = !(active && isPlayer);
  ui.resign.textContent = confirmResign ? 'Точно сдаться?' : 'Сдаться';
  ui.resign.classList.toggle('danger', confirmResign);
}

function onResignClick() {
  if (!confirmResign) {
    confirmResign = true;
    renderGame();
    // Drop the confirmation if the player does not follow up.
    setTimeout(() => {
      if (confirmResign) {
        confirmResign = false;
        if (match) renderGame();
      }
    }, 4000);
    return;
  }
  confirmResign = false;
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'leave_match' }));
  renderGame();
}

function onBackClick() {
  dismissedMatchId = match?.id ?? null;
  render();
}

setInterval(() => {
  if (match?.status === 'active' && !ui.game?.hidden) renderTimer();
}, 250);

function onReadyClick() {
  const mine = lobby?.players.find((p) => p.userId === me);
  if (!mine || socket?.readyState !== WebSocket.OPEN) return;
  socket.send(JSON.stringify({ type: 'ready', ready: !mine.ready }));
}

async function login() {
  let res;
  try {
    res = await fetch('/api/auth', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ initData: tg.initData }),
    });
  } catch {
    return { error: 'network' };
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) return { error: body.error ?? 'unknown' };
  session = { token: body.token, expiresAt: body.expiresAt };
  profile = body.profile;
  if (ui.me) renderProfile();
  return { ok: true };
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = Math.min(10_000, 1000 * 2 ** retry++) * (0.5 + Math.random() / 2);
  ui.status.textContent = 'Переподключение…';
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delay);
}

function connect() {
  if (socket && socket.readyState <= WebSocket.OPEN) return;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/ws`);
  socket = ws;

  ws.addEventListener('open', () => {
    ws.send(JSON.stringify({ type: 'hello', token: session.token }));
  });

  ws.addEventListener('message', (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (msg.type === 'welcome') {
      me = msg.you;
      loadLeaderboard();
      retry = 0;
      relogins = 0;
    } else if (msg.type === 'state') {
      lobby = msg.state;
      for (const p of lobby.players) names.set(p.userId, displayName(p));
      render();
    } else if (msg.type === 'match') {
      onMatch(msg.match);
    } else if (msg.type === 'error') {
      showToast(ACTION_ERRORS[msg.code]);
    }
  });

  ws.addEventListener('close', async (ev) => {
    if (socket !== ws) return;
    ui.button.disabled = true;

    if (ev.code === WS.notAMember) return showFatal(AUTH_ERRORS.not_a_member, 'Нет доступа');
    if (ev.code === WS.rateLimited) return showFatal('Закройте лишние окна приложения и откройте заново.', 'Слишком много подключений');

    if (ev.code === WS.invalidSession) {
      // Session expired: get a fresh token from initData, but do not loop forever.
      if (++relogins > 2) return showFatal(AUTH_ERRORS.invalid_init_data);
      const res = await login();
      if (res.error && res.error !== 'network') return showFatal(AUTH_ERRORS[res.error] ?? 'Ошибка входа.');
      if (res.error) return scheduleReconnect();
      return connect();
    }
    scheduleReconnect();
  });
}

async function main() {
  applyScheme();
  if (!tg || !tg.initData) {
    showFatal('Откройте приложение из Telegram по кнопке в группе.', 'Откройте из Telegram');
    return;
  }
  tg.ready();
  tg.expand();
  tg.onEvent?.('themeChanged', applyScheme);
  // Match the native grouped-list look: system bars take the page background.
  try {
    tg.setHeaderColor?.('secondary_bg_color');
    tg.setBackgroundColor?.('secondary_bg_color');
  } catch {
    // Older clients do not support these calls.
  }

  const res = await login();
  if (res.error) {
    if (res.error === 'network') return showFatal('Нет связи с сервером.', 'Нет соединения', true);
    if (res.error === 'room_unavailable') return showFatal(AUTH_ERRORS.room_unavailable, 'Не получилось войти', true);
    return showFatal(AUTH_ERRORS[res.error] ?? 'Что-то пошло не так.');
  }
  buildUi();
  renderProfile();
  connect();

  // Telegram suspends the page in the background; reconnect as soon as it comes back.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (socket && socket.readyState <= WebSocket.OPEN) return;
    retry = 0;
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    connect();
  });
}

main();
