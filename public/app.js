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

function showFatal(message) {
  root.replaceChildren(el('p', message, 'error'));
}

function buildUi() {
  ui.title = el('h1');
  ui.sub = el('div', '', 'muted');
  ui.stats = el('div', '', 'muted small');
  ui.status = el('p', 'Подключаемся…', 'status');
  ui.list = el('ul', undefined, 'players');
  ui.button = el('button', 'Готов');
  ui.button.disabled = true;
  ui.button.addEventListener('click', onReadyClick);
  ui.boardTitle = el('h2', 'Рейтинг группы');
  ui.boardTitle.hidden = true;
  ui.leaders = el('ol', undefined, 'leaders');
  ui.lobby = el('div');
  ui.lobby.append(ui.sub, ui.stats, ui.status, ui.list, ui.button, ui.boardTitle, ui.leaders);

  ui.turn = el('div', '', 'turn');
  ui.timer = el('div', '', 'timer muted');
  ui.board = el('div', undefined, 'board');
  ui.toast = el('div', '', 'toast');
  ui.result = el('div', '', 'result');
  ui.ratingChange = el('div', '', 'muted center');
  ui.resign = el('button', 'Сдаться', 'secondary');
  ui.resign.addEventListener('click', onResignClick);
  ui.back = el('button', 'В лобби');
  ui.back.addEventListener('click', onBackClick);
  ui.game = el('div');
  ui.game.hidden = true;
  ui.game.append(ui.turn, ui.timer, ui.board, ui.toast, ui.result, ui.ratingChange, ui.resign, ui.back);

  root.replaceChildren(ui.title, ui.lobby, ui.game);
}

function renderProfile() {
  const { user, group, member } = profile;
  ui.title.textContent = group.title;
  ui.sub.textContent = [user.firstName, user.lastName].filter(Boolean).join(' ');
  ui.stats.textContent = `Рейтинг ${member.rating}`;
}

function render() {
  const inGame = match !== null && match.id !== dismissedMatchId;
  ui.lobby.hidden = inGame;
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
  } else {
    ui.status.textContent = `Нажмите «Готов». Для старта нужно минимум ${lobby.limits.min}.`;
  }

  ui.list.replaceChildren(
    ...lobby.players.map((p) => {
      const name = [p.firstName, p.lastName].filter(Boolean).join(' ');
      const row = el('li', undefined, p.online ? '' : 'offline');
      row.append(el('span', p.userId === me ? `${name} (вы)` : name));
      const tag = lobby.phase === 'playing' ? (p.inMatch ? 'играет' : '') : p.ready ? 'готов' : '';
      if (tag) row.append(el('span', tag, 'tag'));
      if (!p.online) row.append(el('span', 'не в сети', 'tag muted'));
      return row;
    }),
  );

  ui.button.textContent = mine?.ready ? 'Не готов' : 'Готов';
  ui.button.disabled = !(socket?.readyState === WebSocket.OPEN) || lobby.phase !== 'lobby';
}

function displayName(p) {
  return [p.firstName, p.lastName].filter(Boolean).join(' ') || `#${p.userId}`;
}

function nameOf(userId) {
  return names.get(userId) ?? `#${userId}`;
}

async function loadLeaderboard() {
  if (!session) return;
  try {
    const res = await fetch('/api/leaderboard', { headers: { authorization: `Bearer ${session.token}` } });
    if (!res.ok) return;
    renderLeaderboard((await res.json()).players);
  } catch {
    // Not critical: the list simply stays as it was.
  }
}

function renderLeaderboard(players) {
  ui.boardTitle.hidden = players.length === 0;
  ui.leaders.replaceChildren(
    ...players.map((p) => {
      const row = el('li');
      const name = displayName(p);
      row.append(el('span', p.userId === me ? `${name} (вы)` : name));
      row.append(el('span', `${p.wins} поб. из ${p.gamesPlayed}`, 'muted small'));
      row.append(el('span', String(p.rating), 'tag'));
      return row;
    }),
  );
}

// Apply the rating change from a finished match to the header and refresh the table.
function applyRatingChange(next) {
  const mine = next.outcome?.ratings?.find((r) => r.userId === me);
  if (!mine || !profile) return;
  profile.member.rating = mine.after;
  renderProfile();
}

function onMatch(next) {
  // Ignore stale or reordered messages for the same match.
  if (match && match.id === next.id && next.version < match.version) return;
  if (!match || match.id !== next.id) confirmResign = false;
  const justFinished = next.status === 'finished' && match?.status !== 'finished';
  match = next;
  if (justFinished) {
    applyRatingChange(next);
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
  renderProfile();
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

    if (ev.code === WS.notAMember) return showFatal(AUTH_ERRORS.not_a_member);
    if (ev.code === WS.rateLimited) return showFatal('Слишком много подключений. Закройте лишние окна.');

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
  if (!tg || !tg.initData) {
    showFatal('Откройте приложение из Telegram по кнопке в группе.');
    return;
  }
  tg.ready();
  tg.expand();
  buildUi();

  const res = await login();
  if (res.error) {
    showFatal(res.error === 'network' ? 'Нет связи с сервером.' : AUTH_ERRORS[res.error] ?? 'Что-то пошло не так.');
    return;
  }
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
