// Mini App client. Three tabs: profile (outside any group), the open group's room, and settings.
// All dynamic text goes through textContent; names and titles are user-controlled.

import { t, initLang, setLang, getLang } from './i18n.js';
import { icon } from './icons.js';
import * as haptic from './haptics.js';

// Client renderers per game id. Each exports render(host, ctx), see games/tictactoe.js.
import * as tictactoe from './games/tictactoe.js';
import * as blackjack from './games/blackjack.js';
import * as ultimo from './games/ultimo.js';
import * as durak from './games/durak.js';

const GAMES = { tictactoe, blackjack, ultimo, durak };

const tg = window.Telegram?.WebApp;
const root = document.getElementById('app');

// WebSocket close codes, see src/server/ws.ts.
const WS = { invalidSession: 4401, notAMember: 4403, rateLimited: 4429 };

// Page background per theme, mirrored in app.css; used for the Telegram header and bottom bar.
const THEME_COLORS = { light: '#f2f2f7', dark: '#000000' };
const THEME_KEY = 'mingly.theme';

const reduceMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
// Spring-like ease with a small overshoot, and a plain decelerating ease for fades.
const SPRING = 'cubic-bezier(0.32, 1.28, 0.5, 1)';
const EASE_OUT = 'cubic-bezier(0.2, 0.8, 0.2, 1)';

// --- State ---------------------------------------------------------------

let hub = null; // personal data for the profile tab
let tab = 'profile';
let group = null; // { publicId, title } once a room is opened
let openToken = 0; // invalidates an open that was superseded by another one

let session = null;
let profile = null; // the user's profile in the open group
let leaders = null;
let leaderId = null; // user id of the group's top player, once someone has played
let me = null;
let lobby = null;
let match = null;
let dismissedMatchId = null; // match whose result screen the player closed
let voteView = null; // the last vote seen: it stays on screen while the chosen game is shown
let reveal = null; // { gameId, timer, safety, elapsed, painted } while the chosen game is shown
let clockSkew = 0; // server clock minus local clock
let confirmResign = false;
let wasMyTurn = false;
let toastTimer = null;
const names = new Map();
/** Photo urls by user id, filled together with `names`; the game boards draw avatars from here. */
const photos = new Map();
let socket = null;
let retry = 0;
let reconnectTimer = null;
let relogins = 0;
let ratingShown = null;
let ratingAnimation = 0;
let endTimer = 0;
let endNode = null; // the full-screen result message while it is on screen
let endMatchId = null; // match whose result message was already scheduled or shown

const ui = {}; // shell elements
const g = {}; // elements of the open group's room
const scrolls = { profile: 0, group: 0, settings: 0 };

// --- Helpers -------------------------------------------------------------

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function fullName(user) {
  return [user.firstName, user.lastName].filter(Boolean).join(' ') || `#${user.id ?? user.userId}`;
}

const nameOf = (userId) => names.get(userId) ?? `#${userId}`;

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
function avatar({ key, name, photoUrl, crown = false }, size = '') {
  const node = el('span', initial(name), `av ${size}`.trim());
  node.setAttribute('aria-hidden', 'true');
  node.style.setProperty('--h', String(hueOf(key)));
  if (typeof photoUrl === 'string' && (photoUrl.startsWith('https://') || photoUrl.startsWith('/api/group-photo/'))) {
    const img = el('img');
    img.alt = '';
    img.decoding = 'async';
    img.referrerPolicy = 'no-referrer';
    img.src = photoUrl;
    img.addEventListener('error', () => img.remove());
    node.append(img);
  }
  if (!crown) return node;
  // The group leader gets a small crown pinned to the avatar corner.
  const wrap = el('span', undefined, `av-wrap ${size}`.trim());
  const mark = el('span', undefined, 'crown');
  mark.append(icon('crown-solid', 18));
  wrap.append(node, mark);
  return wrap;
}

/**
 * One list row. `notes` are quiet labels after the title; `onClick` makes the row a button.
 */
function row({ lead = [], title, notes = [], sub, end, endClass, className, onClick, chevron }) {
  const li = el('li', undefined, className);
  const main = el('div', undefined, 'row-main');
  const titleNode = el('div', title, 'row-title');
  for (const n of notes) titleNode.append(el('span', n.text, n.className ?? 'note'));
  main.append(titleNode);
  if (sub) main.append(el('div', sub, 'row-sub'));
  li.append(...lead, main);
  if (end !== undefined) li.append(el('div', end, `row-end ${endClass ?? ''}`.trim()));
  if (chevron) li.append(icon('chevron-right', 18));
  if (onClick) {
    li.classList.add('tappable');
    li.tabIndex = 0;
    li.setAttribute('role', 'button');
    li.addEventListener('click', onClick);
    li.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        onClick();
      }
    });
  }
  return li;
}

/** Fade a freshly shown element in, with a small lift; skipped for reduced motion. */
function enter(node, { from = 'up' } = {}) {
  if (reduceMotion()) return;
  if (from === 'game') {
    // Into a match: the table rises into place and settles with a soft spring.
    node.animate(
      [
        { opacity: 0, transform: 'translateY(32px) scale(0.94)' },
        { opacity: 1, transform: 'none' },
      ],
      { duration: 560, easing: SPRING },
    );
    return;
  }
  const start = from === 'scale' ? 'scale(0.97)' : `translateY(${from === 'up' ? 10 : 0}px)`;
  node.animate([{ opacity: 0, transform: start }, { opacity: 1, transform: 'none' }], {
    duration: 320,
    easing: EASE_OUT,
  });
}

function showFatal(message, title, canRetry = false) {
  const box = stateBox(message, title, canRetry ? () => location.reload() : null);
  root.replaceChildren(box);
}

function stateBox(message, title, onRetry) {
  const box = el('div', undefined, 'state');
  box.append(el('h1', title), el('p', message));
  if (onRetry) {
    const again = el('button', t('net.retry'));
    again.addEventListener('click', onRetry);
    box.append(again);
  }
  return box;
}

// --- Themes and language ---------------------------------------------------

// The theme setting is 'light', 'dark' or 'system', the default, which follows the device. Only a
// choice of light or dark is stored. With 'system' the device is asked again at every launch, every
// time the app comes back to the front, and whenever the device switches.
const deviceDark = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : null;
let themeMode = 'system';

function storedThemeMode() {
  try {
    const v = localStorage.getItem(THEME_KEY);
    return v === 'light' || v === 'dark' ? v : 'system';
  } catch {
    return 'system';
  }
}

function resolveTheme(mode) {
  if (mode === 'light' || mode === 'dark') return mode;
  return deviceDark?.matches ? 'dark' : 'light';
}

function applyTheme(mode, save = false) {
  themeMode = mode;
  const theme = resolveTheme(mode);
  document.documentElement.dataset.theme = theme;
  if (save) {
    try {
      if (mode === 'system') localStorage.removeItem(THEME_KEY);
      else localStorage.setItem(THEME_KEY, mode);
    } catch {
      // Without storage the choice lasts until the app closes.
    }
  }
  // Fixed colors for the Telegram chrome, so it never shows Telegram's own theme.
  try {
    tg?.setHeaderColor?.(THEME_COLORS[theme]);
    tg?.setBackgroundColor?.(THEME_COLORS[theme]);
    tg?.setBottomBarColor?.(THEME_COLORS[theme]);
  } catch {
    // Older clients do not support these calls.
  }
}

/** Ask the device again; only the 'system' setting follows it. */
function followDevice() {
  if (themeMode === 'system') applyTheme('system');
}

deviceDark?.addEventListener?.('change', followDevice);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) followDevice();
});

// --- Segmented control -----------------------------------------------------

function segmented(options, value, onChange, { iconOnly = false } = {}) {
  const box = el('div', undefined, iconOnly ? 'seg icons' : 'seg');
  box.setAttribute('role', 'radiogroup');
  box.style.setProperty('--n', String(options.length));
  box.style.setProperty('--i', String(Math.max(0, options.findIndex((o) => o.value === value))));
  box.append(el('span', undefined, 'seg-thumb'));
  options.forEach((o, i) => {
    const btn = el('button', undefined, 'seg-btn');
    btn.type = 'button';
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', String(o.value === value));
    if (o.icon) btn.append(icon(o.icon, iconOnly ? 18 : 16));
    if (iconOnly) {
      btn.setAttribute('aria-label', o.label);
      btn.title = o.label;
    } else {
      btn.append(el('span', o.label));
    }
    btn.addEventListener('click', () => {
      if (box.style.getPropertyValue('--i') === String(i)) return;
      box.style.setProperty('--i', String(i));
      box.querySelectorAll('.seg-btn').forEach((b, j) => b.setAttribute('aria-checked', String(j === i)));
      haptic.select();
      onChange(o.value);
    });
    box.append(btn);
  });
  return box;
}

// --- Shell: views and the floating tab bar ---------------------------------

const TAB_ICONS = { profile: 'user-round', group: 'door-open', settings: 'settings' };

function tabOrder() {
  return group ? ['profile', 'group', 'settings'] : ['profile', 'settings'];
}

function buildShell() {
  ui.views = {
    profile: el('section', undefined, 'view'),
    group: el('section', undefined, 'view'),
    settings: el('section', undefined, 'view'),
  };
  ui.views.group.hidden = true;
  ui.views.settings.hidden = true;

  ui.button = el('button', t('lobby.ready'));
  ui.button.disabled = true;
  ui.button.addEventListener('click', onReadyClick);
  ui.bar = el('div', undefined, 'bar');
  ui.bar.hidden = true;
  ui.bar.append(ui.button);

  ui.tabs = el('nav', undefined, 'tabbar');
  ui.tabs.setAttribute('aria-label', 'Mingly');
  ui.indicator = el('span', undefined, 'tab-indicator');

  root.replaceChildren(ui.views.profile, ui.views.group, ui.views.settings, ui.bar, ui.tabs);
  renderTabbar();
  window.addEventListener('resize', () => positionIndicator(false));
}

function renderTabbar() {
  const order = tabOrder();
  ui.tabs.replaceChildren(ui.indicator);
  for (const name of order) {
    const btn = el('button', undefined, 'tab');
    btn.type = 'button';
    btn.dataset.tab = name;
    btn.append(icon(TAB_ICONS[name], 20), el('span', t(`tab.${name}`)));
    btn.addEventListener('click', () => showTab(name));
    ui.tabs.append(btn);
  }
  updateTabState();
  positionIndicator(false);
}

function updateTabState() {
  for (const btn of ui.tabs.querySelectorAll('.tab')) {
    const on = btn.dataset.tab === tab;
    btn.classList.toggle('active', on);
    if (on) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  }
}

function positionIndicator(animate) {
  const active = ui.tabs.querySelector('.tab.active');
  if (!active) return;
  const style = ui.indicator.style;
  style.transition = animate && !reduceMotion() ? `transform 0.5s ${SPRING}, width 0.5s ${SPRING}` : 'none';
  style.width = `${active.offsetWidth}px`;
  style.transform = `translateX(${active.offsetLeft}px)`;
}

function showTab(next, { silent = false } = {}) {
  if (next === tab || !ui.views[next]) return;
  const order = tabOrder();
  const direction = order.indexOf(next) >= order.indexOf(tab) ? 1 : -1;
  scrolls[tab] = window.scrollY;
  ui.views[tab].hidden = true;
  tab = next;
  const view = ui.views[next];
  view.hidden = false;
  window.scrollTo(0, scrolls[next] ?? 0);
  if (!reduceMotion()) {
    view.animate(
      [
        { opacity: 0, transform: `translateX(${direction * 28}px)` },
        { opacity: 1, transform: 'none' },
      ],
      { duration: 380, easing: EASE_OUT },
    );
  }
  updateTabState();
  positionIndicator(true);
  updateBar();
  if (!silent) haptic.select();
  if (next === 'profile') loadHub();
}

function updateBar() {
  const inLobby = tab === 'group' && g.lobby && !g.lobby.hidden;
  ui.bar.hidden = !inLobby;
}

// --- Profile tab ---------------------------------------------------------

async function loadHub() {
  let res;
  try {
    res = await fetch('/api/hub', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ initData: tg.initData }),
    });
  } catch {
    return { error: 'network' };
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) return { error: body.error ?? 'unknown' };
  hub = body;
  renderHub();
  return { ok: true };
}

const groupPhotoUrl = (publicId) => `/api/group-photo/${encodeURIComponent(publicId)}`;

function placeText(rank, total) {
  return total < 2 ? t('group.alone') : t('group.place', { rank, total });
}

function recordText(m) {
  if (m.gamesPlayed === 0) return t('record.none');
  return t('record.summary', {
    games: t('record.games', { n: m.gamesPlayed }),
    rate: t('record.winRate', { n: Math.round((m.wins / m.gamesPlayed) * 100) }),
  });
}

function renderHub() {
  const view = ui.views.profile;
  if (!hub) return;
  const { user, groups, averageRating } = hub;
  const name = fullName(user);

  const who = el('div');
  who.append(el('div', name, 'profile-name'));
  if (user.username) who.append(el('div', `@${user.username}`, 'muted'));
  const top = el('div', undefined, 'profile-top');
  top.append(avatar({ key: user.username ?? name, name, photoUrl: user.photoUrl }, 'lg'), who);

  const rating = el('div');
  rating.append(
    el('span', averageRating === null ? '–' : String(averageRating), `figure${averageRating === null ? ' empty' : ''}`),
    el('span', averageRating === null ? t('profile.average.empty') : t('profile.average'), 'muted'),
  );
  const stats = el('div', undefined, 'profile-stats');
  stats.append(rating);
  if (groups.length > 0) {
    const count = el('div', undefined, 'standing');
    count.append(el('strong', t('profile.groupCount', { n: groups.length })));
    stats.append(count);
  }
  const card = el('section', undefined, 'group profile');
  card.append(top, stats);

  const screen = el('div', undefined, 'screen');
  screen.append(card);

  if (groups.length === 0) {
    screen.append(el('p', t('profile.empty'), 'foot'));
  } else {
    screen.append(el('h2', t('profile.groups'), 'sect'));
    const list = el('ul', undefined, 'list groups');
    for (const item of groups) {
      list.append(
        row({
          lead: [avatar({ key: item.title, name: item.title, photoUrl: groupPhotoUrl(item.publicId) }, 'tile')],
          title: item.title,
          sub: item.gamesPlayed === 0 ? t('record.none') : placeText(item.rank, item.memberCount),
          end: String(item.rating),
          endClass: 'score',
          chevron: true,
          className: group?.publicId === item.publicId ? 'current' : '',
          onClick: () => {
            haptic.tap();
            openGroup(item.publicId, item.title);
          },
        }),
      );
    }
    screen.append(list);
  }
  view.replaceChildren(screen);
}

// --- Settings tab --------------------------------------------------------

function renderSettings() {
  const screen = el('div', undefined, 'screen');
  const head = el('header', undefined, 'head');
  head.append(el('h1', t('tab.settings')));

  const list = el('ul', undefined, 'list settings');
  const settingRow = (iconName, label, control, sub) => {
    const li = el('li');
    const tile = el('span', undefined, 'icon-tile');
    tile.append(icon(iconName, 18));
    const main = el('div', undefined, 'row-main');
    main.append(el('div', label));
    if (sub) main.append(sub);
    li.append(tile, main, control);
    return li;
  };
  const themeNames = { light: t('theme.light'), dark: t('theme.dark'), system: t('theme.system') };
  const themeSub = el('div', themeNames[themeMode], 'row-sub');
  list.append(
    settingRow(
      'sun-moon',
      t('settings.theme'),
      segmented(
        [
          { value: 'light', label: themeNames.light, icon: 'sun' },
          { value: 'dark', label: themeNames.dark, icon: 'moon' },
          { value: 'system', label: themeNames.system, icon: 'smartphone' },
        ],
        themeMode,
        (value) => {
          applyTheme(value, true);
          themeSub.textContent = themeNames[value];
        },
        { iconOnly: true },
      ),
      themeSub,
    ),
    settingRow(
      'languages',
      t('settings.language'),
      segmented(
        [
          { value: 'ru', label: 'Русский' },
          { value: 'en', label: 'English' },
        ],
        getLang(),
        (value) => {
          setLang(value);
          renderLanguage();
        },
      ),
    ),
  );
  screen.append(head, list);
  ui.views.settings.replaceChildren(screen);
}

/** Redraw everything that carries text after a language change. */
function renderLanguage() {
  renderTabbar();
  renderHub();
  renderSettings();
  ui.button.textContent = lobby?.players.find((p) => p.userId === me)?.ready ? t('lobby.notReady') : t('lobby.ready');
  if (g.lobby) {
    renderHeader();
    renderMe();
    renderLobby();
    if (leaders) renderLeaderboard(leaders);
    g.roomTitle.textContent = t('group.room');
    g.boardTitle.textContent = t('group.leaderboard');
    if (match) renderGame();
    if (lobby?.phase === 'voting') renderVoting();
  }
}

// --- Group tab: setup ----------------------------------------------------

function buildGroupView() {
  g.head = el('header', undefined, 'head');
  g.groupTitle = el('h1');
  g.groupSub = el('p', '', 'muted');
  g.me = el('section', undefined, 'group me-row');

  g.roomTitle = el('h2', t('group.room'), 'sect');
  g.list = el('ul', undefined, 'list players');
  g.status = el('p', t('lobby.connecting'), 'foot status');

  g.boardTitle = el('h2', t('group.leaderboard'), 'sect');
  g.boardTitle.hidden = true;
  g.leaders = el('ol', undefined, 'list leaders');

  g.lobby = el('div', undefined, 'screen');
  g.lobby.append(g.head, g.me, g.roomTitle, g.list, g.status, g.boardTitle, g.leaders);

  g.board = el('div', undefined, 'board');
  g.toast = el('div', '', 'toast');
  g.resign = el('button', t('game.resign'), 'secondary');
  g.resign.addEventListener('click', onResignClick);
  g.back = el('button', t('game.back'));
  g.back.addEventListener('click', onBackClick);
  g.game = el('div', undefined, 'screen');
  g.game.hidden = true;
  g.watch = el('div', t('game.spectating'), 'watch-note');
  g.watch.hidden = true;
  g.game.append(g.watch, g.board, g.toast, g.resign, g.back);

  g.voteTitle = el('h1');
  g.voteSub = el('p', '', 'muted');
  g.voteClock = el('div', undefined, 'vote-clock');
  g.voteList = el('ul', undefined, 'list games');
  g.voteHint = el('p', '', 'foot');
  g.vote = el('div', undefined, 'screen vote');
  g.vote.hidden = true;
  const voteHead = el('header', undefined, 'head vote-head');
  const voteText = el('div');
  voteText.append(g.voteTitle, g.voteSub);
  voteHead.append(voteText);
  g.vote.append(voteHead, g.voteClock, g.voteList, g.voteHint);

  ui.views.group.replaceChildren(g.lobby, g.vote, g.game);
}

// --- Skeleton placeholders ---------------------------------------------------
// Grey shapes with the size of what is loading, so that the screen does not jump when the data
// arrives. They shimmer until reduced motion is asked for.

const SK_WIDTHS = [58, 44, 66, 52, 38];

function sk(className, width) {
  const node = el('span', undefined, `sk ${className}`);
  if (width) node.style.width = `${width}%`;
  return node;
}

/** `count` placeholder rows for a list; `rank` adds the place number of the leaderboard. */
function skeletonRows(count, { rank = false, small = false } = {}) {
  return Array.from({ length: count }, (_, i) => {
    const li = el('li', undefined, 'sk-row');
    li.setAttribute('aria-hidden', 'true');
    const main = el('div', undefined, 'row-main');
    main.append(sk('sk-line', SK_WIDTHS[i % SK_WIDTHS.length]), sk('sk-line sm', SK_WIDTHS[(i + 2) % SK_WIDTHS.length] - 14));
    if (rank) li.append(sk('sk-rank'));
    li.append(sk(small ? 'sk-av sm' : 'sk-av'), main, sk('sk-end'));
    return li;
  });
}

/** The group screen before anything has loaded: header, own row, players and leaderboard. */
function lobbySkeleton() {
  const screen = el('div', undefined, 'screen');
  screen.setAttribute('aria-busy', 'true');

  const head = el('header', undefined, 'head');
  const title = el('div', undefined, 'sk-stack');
  title.append(sk('sk-title'), sk('sk-line sm', 70));
  head.append(sk('sk-tile'), title);

  const me = el('section', undefined, 'group me-row');
  const left = el('div', undefined, 'me-left');
  const who = el('div', undefined, 'sk-stack');
  who.append(sk('sk-line', 90), sk('sk-line sm', 60));
  left.append(sk('sk-av'), who);
  const right = el('div', undefined, 'me-right sk-stack');
  right.append(sk('sk-figure'), sk('sk-line sm', 100));
  me.append(left, right);

  const sect = () => {
    const h = el('h2', undefined, 'sect');
    h.append(sk('sk-sect'));
    return h;
  };
  const players = el('ul', undefined, 'list players');
  players.append(...skeletonRows(4));
  const board = el('ul', undefined, 'list leaders');
  board.append(...skeletonRows(3, { rank: true, small: true }));

  screen.append(head, me, sect(), players, sect(), board);
  return screen;
}

function closeRoom() {
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  const old = socket;
  socket = null; // the close handler ignores a socket that is no longer current
  old?.close(1000, 'switch');
  session = profile = leaders = me = lobby = match = leaderId = null;
  cancelReveal();
  voteView = null;
  hideEnd();
  endMatchId = null;
  dismissedMatchId = null;
  confirmResign = false;
  wasMyTurn = false;
  ratingShown = null;
  retry = 0;
  relogins = 0;
}

async function openGroup(publicId, title = '') {
  if (group?.publicId === publicId && session) {
    showTab('group', { silent: true });
    return;
  }
  const token = ++openToken;
  closeRoom();
  const isNew = group === null;
  group = { publicId, title };
  if (isNew) renderTabbar();
  g.lobby = null;
  ui.views.group.replaceChildren(lobbySkeleton());
  showTab('group', { silent: true });
  updateBar();
  if (isNew) enter(ui.tabs.querySelector('[data-tab="group"]'), { from: 'scale' });

  const res = await login(publicId);
  if (token !== openToken) return;
  if (res.error) {
    const offline = res.error === 'network';
    const retryable = offline || res.error === 'room_unavailable';
    ui.views.group.replaceChildren(
      stateBox(
        offline ? t('net.offline') : t(`auth.${res.error}`),
        offline ? t('net.offlineTitle') : t('auth.title'),
        retryable ? () => openGroup(publicId, title) : null,
      ),
    );
    updateBar();
    haptic.error();
    return;
  }
  buildGroupView();
  group.title = profile.group.title;
  renderHeader();
  renderMe();
  // Placeholders until the room state and the leaderboard arrive.
  g.list.replaceChildren(...skeletonRows(4));
  g.boardTitle.hidden = false;
  g.leaders.replaceChildren(...skeletonRows(3, { rank: true, small: true }));
  connect();
  enter(g.lobby);
}

async function login(room) {
  let res;
  try {
    res = await fetch('/api/auth', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ initData: tg.initData, room }),
    });
  } catch {
    return { error: 'network' };
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) return { error: body.error ?? 'unknown' };
  session = { token: body.token, expiresAt: body.expiresAt };
  profile = body.profile;
  if (g.me) renderMe();
  return { ok: true };
}

// --- Group tab: lobby ----------------------------------------------------

function renderHeader() {
  const { group: info } = profile;
  const members = t('group.members', { n: info.memberCount });
  const online = lobby ? lobby.players.filter((p) => p.online).length : 0;
  g.groupTitle.textContent = info.title;
  g.groupSub.textContent = online > 0 ? `${members}, ${t('group.online', { n: online })}` : members;
  const text = el('div');
  text.append(g.groupTitle, g.groupSub);
  g.head.replaceChildren(avatar({ key: info.title, name: info.title, photoUrl: groupPhotoUrl(info.publicId) }, 'tile'), text);
}

// One compact row: who you are on the left, your rating and place on the right.
function renderMe() {
  if (!profile) return;
  const { user, member } = profile;
  const name = fullName(user);

  const who = el('div', undefined, 'me-who');
  who.append(el('div', name, 'me-name'));
  if (user.username) who.append(el('div', `@${user.username}`, 'muted small'));
  const left = el('div', undefined, 'me-left');
  left.append(avatar({ key: user.id, name, photoUrl: user.photoUrl, crown: user.id === leaderId }), who);

  g.ratingFigure = el('span', String(ratingShown ?? member.rating), 'figure sm');
  const standing = el('div', undefined, 'me-right');
  standing.append(
    g.ratingFigure,
    el('span', placeText(member.rank, profile.group.memberCount), 'muted small'),
    el('span', recordText(member), 'muted small'),
  );
  g.me.replaceChildren(left, standing);
  if (ratingShown === null) ratingShown = member.rating;
}

// The rating figure counts to its new value when the lobby is on screen after a match.
function syncRatingFigure() {
  const target = profile.member.rating;
  if (ratingShown === null || ratingShown === target || !g.ratingFigure) {
    ratingShown = target;
    if (g.ratingFigure) g.ratingFigure.textContent = String(target);
    return;
  }
  const from = ratingShown;
  ratingShown = target;
  if (reduceMotion()) {
    g.ratingFigure.textContent = String(target);
    return;
  }
  const started = performance.now();
  const figure = g.ratingFigure;
  const frame = (now) => {
    const k = Math.min(1, (now - started) / 700);
    const eased = 1 - (1 - k) ** 3;
    figure.textContent = String(Math.round(from + (target - from) * eased));
    if (k < 1) ratingAnimation = requestAnimationFrame(frame);
  };
  cancelAnimationFrame(ratingAnimation);
  ratingAnimation = requestAnimationFrame(frame);
}

function render() {
  if (!g.lobby) return;
  // While the chosen game is shown the vote screen stays up, even though the match is being set up.
  const revealing = reveal !== null;
  const inGame = !revealing && match !== null && match.id !== dismissedMatchId;
  const voting = revealing || (!inGame && lobby?.phase === 'voting' && lobby.voting !== null);
  const wasInGame = !g.game.hidden;
  const wasVoting = !g.vote.hidden;
  g.lobby.hidden = inGame || voting;
  g.vote.hidden = !voting;
  g.game.hidden = !inGame;
  if (!inGame) hideEnd();
  updateBar();
  if (inGame) {
    if (!wasInGame) enter(g.game, { from: 'game' });
    return renderGame();
  }
  if (voting) {
    if (!wasVoting) {
      g.voteClock.dataset.deadline = '';
      enter(g.vote, { from: 'scale' });
      haptic.press();
    }
    return renderVoting();
  }
  if (wasInGame || wasVoting) enter(g.lobby, { from: 'scale' });
  renderLobby();
}

function renderLobby() {
  if (!lobby) return;
  // const online = lobby.players.filter((p) => p.online);
  // const ready = online.filter((p) => p.ready);
  const mine = lobby.players.find((p) => p.userId === me);

  if (lobby.phase === 'playing') {
    g.status.textContent = lobby.match.players.includes(me) ? t('lobby.matchOn') : t('lobby.spectating');
  } else {
    g.status.textContent = t('');
  }

  g.list.replaceChildren(
    ...lobby.players.map((p) => {
      const name = displayName(p);
      let end = '';
      let endClass = '';
      if (!p.online) end = t('group.offline');
      else if (lobby.phase === 'playing') end = p.inMatch ? t('group.playing') : '';
      else if (p.ready) {
        end = t('group.ready');
        endClass = 'ready';
      }
      const notes = [];
      // Admins are marked in green, with their custom title when they have one.
      if (p.isAdmin) notes.push({ text: p.tag || t('group.admin'), className: 'note tag admin' });
      else if (p.tag) notes.push({ text: p.tag, className: 'note tag' });
      return row({
        lead: [avatar({ key: p.userId, name, photoUrl: p.photoUrl, crown: p.userId === leaderId })],
        title: name,
        notes,
        end,
        endClass,
        className: p.online ? '' : 'offline',
      });
    }),
  );

  const isReady = Boolean(mine?.ready);
  ui.button.textContent = isReady ? t('lobby.notReady') : t('lobby.ready');
  ui.button.classList.toggle('tint', isReady);
  ui.button.disabled = !(socket?.readyState === WebSocket.OPEN) || lobby.phase !== 'lobby';
  renderHeader();
  syncRatingFigure();
}

const gameIconUrl = (id) => `/games/icons/${encodeURIComponent(id)}.png`;

function gameName(game) {
  const key = `game.name.${game.id}`;
  const text = t(key);
  return text === key ? game.title : text;
}

function playersLabel(game) {
  return game.min === game.max ? t('game.players', { n: game.min }) : t('game.playersRange', { min: game.min, max: game.max });
}

// The icon is a picture file per game: public/games/icons/<game id>.png. A missing file leaves an empty tile.
function gameIcon(id) {
  const box = el('span', undefined, 'game-icon');
  const img = el('img');
  img.alt = '';
  img.src = gameIconUrl(id);
  img.addEventListener('error', () => img.remove());
  box.append(img);
  return box;
}

// Little faces of the players who chose a game; each one covers half of the previous one.
function voterFaces(players) {
  const faces = el('span', undefined, 'faces');
  for (const p of players) faces.append(avatar({ key: p.userId, name: displayName(p), photoUrl: p.photoUrl }, 'xs'));
  return faces;
}

// A bar that drains until the vote is counted; started part-way when the page opens late.
function voteClock(voting) {
  const stamp = String(voting.deadline);
  if (g.voteClock.dataset.deadline === stamp) return;
  g.voteClock.dataset.deadline = stamp;
  const left = voting.deadline - (Date.now() + clockSkew);
  const fill = el('span');
  fill.style.setProperty('--ring-ms', `${voting.durationMs}ms`);
  fill.style.setProperty('--ring-delay', `${Math.min(0, left - voting.durationMs)}ms`);
  g.voteClock.replaceChildren(fill);
}

// The vote screen: games that fit the number of players come first, the rest sit greyed out below.
// A tap votes for a game, a second tap takes the vote back. Once the vote is over the same screen
// shows the chosen game in green for a moment (see `reveal`) before the match appears.
function renderVoting() {
  const live = reveal === null;
  if (!live && reveal.painted) return; // the chosen game is painted once, so nothing replays
  const voting = live ? lobby?.voting : voteView?.voting;
  const players = live ? lobby?.players : voteView?.players;
  if (!voting || !players) return;
  if (!live) reveal.painted = true;

  const chosen = live ? null : reveal.gameId;
  const isVoter = voting.players.includes(me);
  const mineVote = players.find((p) => p.userId === me)?.vote ?? null;
  const done = players.filter((p) => voting.players.includes(p.userId) && p.vote !== null).length;
  const open = live && socket?.readyState === WebSocket.OPEN;

  if (chosen) {
    g.voteTitle.textContent = t('vote.chosen');
    g.voteSub.textContent = t('vote.starting');
    g.voteHint.textContent = '';
    // The clock turns into a green bar that fills until the match starts.
    g.voteClock.dataset.deadline = 'chosen';
    g.voteClock.classList.add('start');
    const fill = el('span');
    fill.style.setProperty('--ring-ms', `${REVEAL_MS}ms`);
    g.voteClock.replaceChildren(fill);
  } else {
    g.voteTitle.textContent = t('vote.title');
    g.voteSub.textContent = isVoter ? t('vote.progress', { done, total: voting.players.length }) : t('vote.watching');
    g.voteHint.textContent = t('vote.hint');
    g.voteClock.classList.remove('start');
    voteClock(voting);
  }

  const games = [...voting.games.filter((x) => x.eligible), ...voting.games.filter((x) => !x.eligible)];
  g.voteList.replaceChildren(
    ...games.map((game) => {
      const picked = players.filter((p) => p.vote === game.id);
      const usable = open && game.eligible && isVoter;
      const classes = chosen
        ? [game.id === chosen ? 'chosen' : 'dimmed']
        : [mineVote === game.id ? 'mine' : '', game.eligible ? '' : 'disabled'];
      const li = row({
        lead: [gameIcon(game.id)],
        title: gameName(game),
        sub: game.eligible ? playersLabel(game) : t('vote.needs', { range: playersLabel(game) }),
        className: classes.join(' ').trim(),
        onClick: usable ? () => castVote(mineVote === game.id ? null : game.id) : undefined,
      });
      if (picked.length > 0) li.append(voterFaces(picked));
      if (chosen) {
        if (game.id === chosen) {
          li.append(icon('check', 24));
          li.setAttribute('aria-current', 'true');
        }
        li.setAttribute('aria-disabled', 'true');
      } else if (!game.eligible) li.setAttribute('aria-disabled', 'true');
      else li.setAttribute('aria-pressed', String(mineVote === game.id));
      return li;
    }),
  );
}

// --- The chosen game ------------------------------------------------------------------------
// When the vote ends the room goes straight into a match, and the server waits a moment before it
// creates it. Meanwhile the vote screen is kept as it was, the chosen game lights up green and a
// bar fills for REVEAL_MS; then the screen lifts away and the table rises in. A room where only
// one game fits has no vote screen and skips all of this.

const REVEAL_MS = 2000;
/** Longest wait for the match after the reveal started; then the lobby is shown instead. */
const REVEAL_MAX_MS = 6000;

function trackVote(prevPhase) {
  if (lobby.phase === 'voting' && lobby.voting) {
    cancelReveal(); // a new vote has opened
    voteView = { voting: lobby.voting, players: lobby.players };
  } else if (lobby.phase === 'playing') {
    if (prevPhase === 'voting' && voteView && !reveal && lobby.match?.gameId) beginReveal(lobby.match);
  } else {
    // Back in the lobby: the vote was cancelled or the match could not start.
    cancelReveal();
    voteView = null;
  }
}

function beginReveal(started) {
  // The last vote is not in any `voting` state: the match says how everybody voted.
  voteView.players = voteView.players.map((p) => ({
    ...p,
    vote: started.votes?.find((v) => v.userId === p.userId)?.gameId ?? p.vote,
  }));
  reveal = {
    gameId: started.gameId,
    painted: false,
    elapsed: false,
    timer: setTimeout(revealElapsed, REVEAL_MS),
    safety: setTimeout(() => {
      cancelReveal();
      voteView = null;
      render();
    }, REVEAL_MAX_MS),
  };
  if (started.players?.includes(me)) haptic.success();
}

function revealElapsed() {
  if (!reveal) return;
  reveal.elapsed = true;
  if (match !== null) finishReveal(); // otherwise onMatch finishes it as soon as the match arrives
}

function cancelReveal() {
  if (!reveal) return;
  clearTimeout(reveal.timer);
  clearTimeout(reveal.safety);
  reveal = null;
}

function finishReveal() {
  if (!reveal || reveal.finishing) return;
  reveal.finishing = true;
  const done = () => {
    cancelReveal();
    voteView = null;
    render();
  };
  if (reduceMotion() || g.vote.hidden) return done();
  const out = g.vote.animate(
    [
      { opacity: 1, transform: 'none' },
      { opacity: 0, transform: 'scale(1.05)' },
    ],
    { duration: 240, easing: 'ease-in', fill: 'forwards' },
  );
  out.addEventListener(
    'finish',
    () => {
      done();
      out.cancel();
    },
    { once: true },
  );
}

function castVote(game) {
  if (socket?.readyState !== WebSocket.OPEN) return;
  haptic.select();
  socket.send(JSON.stringify({ type: 'vote', game }));
}

function displayName(p) {
  return [p.firstName, p.lastName].filter(Boolean).join(' ') || `#${p.userId}`;
}

async function api(path) {
  if (!session) return null;
  const mineToken = session.token;
  try {
    const res = await fetch(path, { headers: { authorization: `Bearer ${mineToken}` } });
    // A reply for a group that has been closed meanwhile is dropped.
    return res.ok && session?.token === mineToken ? await res.json() : null;
  } catch {
    // Not critical: what is on screen simply stays.
    return null;
  }
}

async function loadLeaderboard() {
  const body = await api('/api/leaderboard');
  if (body) {
    leaders = body.players;
    leaderId = leaders[0] && leaders[0].gamesPlayed > 0 ? leaders[0].userId : null;
    renderLeaderboard(leaders);
    renderLobby();
    renderMe();
  } else if (g.leaders?.querySelector('.sk-row')) {
    // The leaderboard could not be loaded: do not leave the placeholders shimmering for ever.
    g.leaders.replaceChildren();
    g.boardTitle.hidden = true;
  }
}

async function refreshProfile() {
  const body = await api('/api/me');
  if (!body) return;
  profile = body;
  renderMe();
  if (g.lobby && !g.lobby.hidden) syncRatingFigure();
}

function renderLeaderboard(players) {
  g.boardTitle.hidden = players.length === 0;
  g.leaders.replaceChildren(
    ...players.map((p, i) => {
      const name = displayName(p);
      const sub = p.gamesPlayed === 0 ? t('record.noGames') : recordText(p);
      const mine = p.userId === profile.user.id;
      return row({
        lead: [el('span', String(i + 1), 'rank'), avatar({ key: p.userId, name, photoUrl: p.photoUrl, crown: p.userId === leaderId }, 'sm')],
        title: name,
        sub,
        end: String(p.rating),
        endClass: 'score',
        className: mine ? 'me' : '',
      });
    }),
  );
}

// --- Group tab: match ----------------------------------------------------

// Show the rating change of a finished match at once; the full profile is refreshed after it.
function applyRatingChange(next) {
  const mine = next.outcome?.ratings?.find((r) => r.userId === me);
  if (!mine || !profile) return;
  profile.member.rating = mine.after;
}

function finishHaptic(next) {
  if (next.status === 'aborted') return haptic.warning();
  const places = next.outcome?.placements ?? [];
  const mine = places.find((p) => p.userId === me);
  if (!mine) return;
  if (places.every((p) => p.place === places[0].place)) return haptic.warning();
  return mine.place === 1 ? haptic.success() : haptic.error();
}

function onMatch(next) {
  // A cancelled match arrives without a view or a clock: keep the last table on screen and only
  // mark it cancelled. Nothing is on screen for a match this client never saw.
  if (next.status === 'aborted') {
    if (!match || match.id !== next.id) return;
    next = { ...match, status: 'aborted', reason: next.reason, outcome: undefined };
  }
  // Ignore stale or reordered messages for the same match.
  if (match && match.id === next.id && next.version < match.version) return;
  const isNew = !match || match.id !== next.id;
  if (isNew) {
    confirmResign = false;
    wasMyTurn = false;
    hideEnd();
    endMatchId = null;
    if (next.status === 'active' && next.seat !== null && !reveal) haptic.press();
  }
  const justFinished = next.status === 'finished' && match?.status !== 'finished';
  match = next;
  if (justFinished) {
    applyRatingChange(next);
    refreshProfile();
    loadLeaderboard();
  }
  if (next.status !== 'aborted') clockSkew = next.serverTime - Date.now();
  showToast('');
  // The reveal has run its course and was only waiting for the match.
  if (reveal?.elapsed) finishReveal();
  render();
}

function showToast(text) {
  if (!g.toast) return;
  g.toast.textContent = text ?? '';
  clearTimeout(toastTimer);
  if (text) toastTimer = setTimeout(() => (g.toast.textContent = ''), 2500);
}

/** Turn clock for the game renderers: `totalMs` is one full turn, `remaining()` the time left (or null). */
function turnTimer(m) {
  const { deadline, timeoutMs } = m.turn;
  const skew = clockSkew;
  return {
    totalMs: timeoutMs ?? null,
    remaining: () => (m.status === 'active' && deadline != null ? Math.max(0, deadline - (Date.now() + skew)) : null),
  };
}

function resultText() {
  if (match.status === 'aborted') return t('result.aborted');
  const places = match.outcome?.placements ?? [];
  if (places.length > 0 && places.every((p) => p.place === places[0].place)) return t('result.draw');
  const mine = places.find((p) => p.userId === me);
  // With three or more players a loss is a lower place, not a defeat.
  if (mine && places.length > 2) {
    return mine.place === 1 ? t('result.win') : t('result.place', { place: mine.place, total: places.length });
  }
  if (mine) return mine.place === 1 ? t('result.win') : t('result.lose');
  const first = places.find((p) => p.place === 1);
  return first ? t('result.winner', { name: nameOf(first.userId) }) : t('result.over');
}

// --- End screen --------------------------------------------------------------
// When a match is over, everybody gets the frozen table under a dimmed full-screen message:
// win, loss, draw (or the winner's name for a spectator), with the new rating and its change
// for players. A game can delay it with `export const resultDelayMs` (the time its own ending takes).

function endKind() {
  if (match.status === 'aborted') return 'over';
  const places = match.outcome?.placements ?? [];
  if (places.length > 0 && places.every((p) => p.place === places[0].place)) return 'draw';
  const mine = places.find((p) => p.userId === me);
  if (!mine) return 'over';
  return mine.place === 1 ? 'win' : 'lose';
}

function syncEnd() {
  if (match.status === 'active' || endMatchId === match.id) return;
  endMatchId = match.id;
  endTimer = setTimeout(showEnd, GAMES[match.gameId]?.resultDelayMs ?? 600);
}

// `animate` is for the player closing the message; teardown (new match, leaving) removes it at once.
function hideEnd(animate = false) {
  clearTimeout(endTimer);
  const node = endNode;
  endNode = null;
  if (!node) return;
  if (!animate || reduceMotion()) return node.remove();
  node.classList.add('leaving');
  setTimeout(() => node.remove(), 300);
}

function countUp(node, from, to, ms = 900) {
  node.textContent = String(from);
  if (reduceMotion() || from === to) return;
  const start = performance.now();
  const frame = (now) => {
    const k = Math.min(1, (now - start) / ms);
    node.textContent = String(Math.round(from + (to - from) * (1 - (1 - k) ** 3)));
    if (k < 1 && node.isConnected) requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

function showEnd() {
  if (!match || match.status === 'active' || g.game.hidden) return;
  hideEnd();
  if (match.seat !== null || match.players?.includes(me)) finishHaptic(match);

  const overlay = el('div', undefined, `end ${endKind()}`);
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  const card = el('div', undefined, 'end-card');
  card.append(el('div', resultText(), 'end-title'));

  const mine = match.outcome?.ratings?.find((r) => r.userId === me);
  if (mine) {
    const delta = mine.after - mine.before;
    const figure = el('span', String(mine.after), 'end-figure');
    const change = el('span', `${delta > 0 ? '+' : ''}${delta}`, delta < 0 ? 'end-delta down' : delta === 0 ? 'end-delta zero' : 'end-delta');
    const row = el('div', undefined, 'end-rating');
    row.append(figure, change);
    card.append(row);
    countUp(figure, mine.before, mine.after);
  }

  const back = el('button', t('game.back'));
  back.addEventListener('click', () => {
    hideEnd(true);
    onBackClick();
  });
  card.append(back);
  overlay.append(card);
  // A tap outside the card closes the message and leaves the final table with its Back button.
  overlay.addEventListener('click', (ev) => {
    if (ev.target === overlay) hideEnd(true);
  });

  endNode = overlay;
  document.body.append(overlay);
}

function renderGame() {
  // The server sends no seat to somebody who is out of the game: they watch like any spectator.
  const watching = match.seat === null;
  const isPlayer = !watching;
  const active = match.status === 'active';
  const myTurn = active && match.turn.active.includes(me);

  if (myTurn && !wasMyTurn) haptic.tap();
  wasMyTurn = myTurn;

  const game = GAMES[match.gameId];
  if (game) {
    game.render(g.board, {
      view: match.view,
      canAct: myTurn && socket?.readyState === WebSocket.OPEN,
      send: (action) => {
        haptic.tap();
        socket?.send(JSON.stringify({ type: 'action', action }));
      },
      // The turn clock: games draw it themselves. `remaining()` is read at paint time, so a view
      // held back for a moment still gets the right value.
      timer: turnTimer(match),
      // Ids inside a game view are user ids as strings.
      name: (id) => nameOf(Number(id)),
      // Same avatar as in the lobby: photo if there is one, the initial underneath.
      avatar: (id, size) =>
        avatar(
          { key: Number(id), name: nameOf(Number(id)), photoUrl: photos.get(Number(id)), crown: Number(id) === leaderId },
          size,
        ),
    });
  } else {
    g.board.replaceChildren(el('p', t('game.unsupported'), 'muted'));
  }

  g.watch.hidden = !(active && watching);
  g.watch.textContent = t('game.spectating');
  g.back.hidden = active;
  g.resign.hidden = !(active && isPlayer);
  g.resign.textContent = confirmResign ? t('game.resignConfirm') : t('game.resign');
  g.resign.classList.toggle('danger', confirmResign);
  syncEnd();
}

function onResignClick() {
  if (!confirmResign) {
    confirmResign = true;
    haptic.warning();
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
  haptic.press();
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'leave_match' }));
  renderGame();
}

function onBackClick() {
  haptic.tap();
  dismissedMatchId = match?.id ?? null;
  render();
}

function onReadyClick() {
  const mine = lobby?.players.find((p) => p.userId === me);
  if (!mine || socket?.readyState !== WebSocket.OPEN) return;
  if (mine.ready) haptic.tap();
  else haptic.press();
  socket.send(JSON.stringify({ type: 'ready', ready: !mine.ready }));
}

// --- Connection ----------------------------------------------------------

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = Math.min(10_000, 1000 * 2 ** retry++) * (0.5 + Math.random() / 2);
  g.status.textContent = t('lobby.reconnecting');
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delay);
}

function groupError(message, title) {
  ui.views.group.replaceChildren(stateBox(message, title, null));
  g.lobby = null;
  updateBar();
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
    if (socket !== ws) return;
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
      const prevPhase = lobby?.phase;
      lobby = msg.state;
      if (typeof msg.serverTime === 'number') clockSkew = msg.serverTime - Date.now();
      for (const p of lobby.players) {
        names.set(p.userId, displayName(p));
        photos.set(p.userId, p.photoUrl);
      }
      trackVote(prevPhase);
      render();
    } else if (msg.type === 'match') {
      onMatch(msg.match);
    } else if (msg.type === 'error') {
      const text = t(`err.${msg.code}`);
      if (text !== `err.${msg.code}`) {
        showToast(text);
        haptic.error();
      }
    }
  });

  ws.addEventListener('close', async (ev) => {
    if (socket !== ws) return;
    ui.button.disabled = true;

    if (ev.code === WS.notAMember) return groupError(t('auth.not_a_member'), t('ws.denied'));
    if (ev.code === WS.rateLimited) return groupError(t('ws.tooManyText'), t('ws.tooMany'));

    if (ev.code === WS.invalidSession) {
      // Session expired: get a fresh token from initData, but do not loop forever.
      if (++relogins > 2) return groupError(t('auth.invalid_init_data'), t('auth.title'));
      const res = await login(group?.publicId);
      if (socket !== ws) return;
      if (res.error && res.error !== 'network') return groupError(t(`auth.${res.error}`), t('auth.title'));
      if (res.error) return scheduleReconnect();
      return connect();
    }
    scheduleReconnect();
  });
}

// --- Start ---------------------------------------------------------------

// Full height, and edge-to-edge on clients that support it (Bot API 8.0). Called on every start path,
// including links opened from a group, which Telegram may open in a compact sheet.
function fit() {
  try {
    if (!tg.isExpanded) tg.expand();
    if (tg.isVersionAtLeast?.('8.0') && !tg.isFullscreen) tg.requestFullscreen?.();
  } catch {
    // Not available on this client; the app runs in the normal mode.
  }
}

async function main() {
  applyTheme(storedThemeMode());
  tg?.onEvent?.('themeChanged', followDevice);
  initLang(tg?.initDataUnsafe?.user?.language_code);

  if (!tg || !tg.initData) {
    showFatal(t('open.text'), t('open.title'));
    return;
  }
  tg.ready();
  fit();

  await loadHubFirst();
}

// The first hub load decides whether the app can start at all.
async function loadHubFirst() {
  buildShell();
  renderSettings();
  ui.views.profile.replaceChildren(el('div', undefined, 'screen'));
  ui.views.profile.firstChild.append(el('div', undefined, 'skeleton'));

  const res = await loadHub();
  if (res.error) {
    if (res.error === 'network') showFatal(t('net.offline'), t('net.offlineTitle'), true);
    else showFatal(t(`auth.${res.error}`), t('auth.title'), res.error === 'room_unavailable');
    return;
  }

  fit();
  const start = tg.initDataUnsafe?.start_param;
  if (start) await openGroup(start);

  // Telegram suspends the page in the background; reconnect as soon as it comes back.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (tab === 'profile') loadHub();
    if (!group || !session || (socket && socket.readyState <= WebSocket.OPEN)) return;
    retry = 0;
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    connect();
  });
}

main();