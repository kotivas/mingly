// The open group's room: opening and closing it, login, and which of the three screens (lobby,
// vote, match) is on show. The screens themselves are in screens/.

import lobbyHtml from './templates/lobby.html?raw';
import lobbySkeletonHtml from './templates/lobby-skeleton.html?raw';
import voteHtml from './templates/vote.html?raw';
import gameHtml from './templates/game.html?raw';
import { page, refs, enter } from './lib/dom.js';
import { skeletonRows, stateBox } from './lib/components.js';
import { postJson } from './lib/api.js';
import { t } from './lib/i18n.js';
import * as haptic from './lib/haptics.js';
import { telegram, askWriteAccess, lockSwipes } from './lib/telegram.js';
import { state, ui, g } from './state.js';
import { connect } from './socket.js';
import { showTab, renderTabbar, updateBar } from './screens/shell.js';
import { renderHeader, renderMe, renderLobby } from './screens/lobby.js';
import { renderVoting, cancelReveal } from './screens/vote.js';
import { renderGame, hideEnd, onResignClick, onBackClick } from './screens/match.js';

const makeLobby = page(lobbyHtml);
const makeLobbySkeleton = page(lobbySkeletonHtml);
const makeVote = page(voteHtml);
const makeGame = page(gameHtml);

function buildGroupView() {
  const lobby = makeLobby();
  const l = refs(lobby);
  g.lobby = l.screen;
  g.groupTitle = l.title;
  g.groupSub = l.sub;
  g.headAvatar = l.headAvatar;
  g.meAvatar = l.meAvatar;
  g.meName = l.meName;
  g.meUsername = l.meUsername;
  g.ratingFigure = l.ratingFigure;
  g.mePlace = l.mePlace;
  g.meRecord = l.meRecord;
  g.list = l.players;
  g.status = l.status;
  g.status.textContent = t('lobby.connecting');
  g.boardTitle = l.boardTitle;
  g.leaders = l.leaders;

  const vote = makeVote();
  const v = refs(vote);
  g.vote = v.screen;
  g.voteTitle = v.title;
  g.voteSub = v.sub;
  g.voteClock = v.clock;
  g.voteList = v.list;

  const game = makeGame();
  const m = refs(game);
  g.game = m.screen;
  g.watch = m.watch;
  g.watchers = m.watchers;
  g.eye = m.eye;
  g.watchersN = m.watchersN;
  g.board = m.board;
  g.toast = m.toast;
  g.announce = m.announce;
  g.resign = m.resign;
  g.back = m.back;
  g.resign.addEventListener('click', onResignClick);
  g.back.addEventListener('click', onBackClick);

  ui.views.group.replaceChildren(lobby, vote, game);
}

/** The group screen before anything has loaded: header, own row, players and leaderboard. */
function lobbySkeleton() {
  const screen = makeLobbySkeleton();
  const r = refs(screen);
  r.players.replaceChildren(...skeletonRows(4));
  r.leaders.replaceChildren(...skeletonRows(3, { rank: true, small: true }));
  return screen;
}

function closeRoom() {
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = null;
  const old = state.socket;
  state.socket = null; // the close handler ignores a socket that is no longer current
  old?.close(1000, 'switch');
  state.session = state.profile = state.leaders = state.me = state.lobby = state.match = state.leaderId = null;
  cancelReveal();
  state.voteView = null;
  hideEnd();
  state.endMatchId = null;
  state.dismissedMatchId = null;
  state.confirmResign = false;
  state.wasMyTurn = false;
  state.ratingShown = null;
  state.retry = 0;
  state.relogins = 0;
}

export async function openGroup(publicId, title = '') {
  if (state.group?.publicId === publicId && state.session) {
    showTab('group', { silent: true });
    return;
  }
  const token = ++state.openToken;
  closeRoom();
  const isNew = state.group === null;
  state.group = { publicId, title };
  if (isNew) renderTabbar();
  g.lobby = null;
  ui.views.group.replaceChildren(lobbySkeleton());
  showTab('group', { silent: true });
  updateBar();
  if (isNew) enter(ui.tabs.querySelector('[data-tab="group"]'), { from: 'scale' });

  const res = await login(publicId);
  if (token !== state.openToken) return;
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
  state.group.title = state.profile.group.title;
  renderHeader();
  renderMe();
  // Placeholders until the room state and the leaderboard arrive.
  g.list.replaceChildren(...skeletonRows(4));
  g.boardTitle.hidden = false;
  g.leaders.replaceChildren(...skeletonRows(3, { rank: true, small: true }));
  connect();
  enter(g.lobby);
  askWriteAccess();
}

export async function login(room) {
  const res = await postJson('/api/auth', { initData: telegram().initData, room });
  if (res.error) return { error: res.error };
  state.session = { token: res.body.token, expiresAt: res.body.expiresAt };
  state.profile = res.body.profile;
  if (g.meAvatar) renderMe();
  return { ok: true };
}

/** Replace the room with a message, for example when the user has left the group. */
export function groupError(message, title) {
  ui.views.group.replaceChildren(stateBox(message, title, null));
  g.lobby = null;
  updateBar();
}

/** Show the screen that fits the state: the match, the vote (or the chosen game), or the lobby. */
export function render() {
  if (!g.lobby) return;
  // While the chosen game is shown the vote screen stays up, even though the match is being set up.
  const revealing = state.reveal !== null;
  const inGame = !revealing && state.match !== null && state.match.id !== state.dismissedMatchId;
  const voting = revealing || (!inGame && state.lobby?.phase === 'voting' && state.lobby.voting !== null);
  const wasInGame = !g.game.hidden;
  const wasVoting = !g.vote.hidden;
  g.lobby.hidden = inGame || voting;
  g.vote.hidden = !voting;
  g.game.hidden = !inGame;
  if (inGame !== wasInGame) lockSwipes(inGame);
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
