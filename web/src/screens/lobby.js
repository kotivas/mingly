// Room, lobby phase: header, your own row, the players, the group ranking and the Ready button.

import { refs, reduceMotion } from '../lib/dom.js';
import { avatar, makeRow, makeTappable, make } from '../lib/components.js';
import { icon } from '../lib/icons.js';
import { getAuthed } from '../lib/api.js';
import { t } from '../lib/i18n.js';
import { displayName, fullName, groupPhotoUrl, placeText, recordText } from '../lib/format.js';
import * as haptic from '../lib/haptics.js';
import { state, ui, g } from '../state.js';
import { openInvite } from './invite.js';
import { onLanguage } from '../lib/relang.js';

export function renderHeader() {
  const { group: info } = state.profile;
  const members = t('group.members', { n: info.memberCount });
  const online = state.lobby ? state.lobby.players.filter((p) => p.online).length : 0;
  g.groupTitle.textContent = info.title;
  g.groupSub.textContent = online > 0 ? `${members}, ${t('group.online', { n: online })}` : members;
  const next = avatar({ key: info.title, name: info.title, photoUrl: groupPhotoUrl(info.publicId) }, 'tile');
  g.headAvatar.replaceWith(next);
  g.headAvatar = next;
}

// One compact row: who you are on the left, your rating and place on the right.
export function renderMe() {
  if (!state.profile) return;
  const { user, member } = state.profile;
  const name = fullName(user);

  const next = avatar({ key: user.id, name, photoUrl: user.photoUrl, crown: user.id === state.leaderId });
  g.meAvatar.replaceWith(next);
  g.meAvatar = next;
  g.meName.textContent = name;
  g.meUsername.hidden = !user.username;
  g.meUsername.textContent = user.username ? `@${user.username}` : '';

  // A count-up that is still running is cut short: the figure shows the final value at once.
  cancelAnimationFrame(state.ratingAnimation);
  g.ratingFigure.textContent = String(state.ratingShown ?? member.rating);
  g.mePlace.textContent = placeText(member.rank, state.profile.group.memberCount);
  g.meRecord.textContent = recordText(member);
  if (state.ratingShown === null) state.ratingShown = member.rating;
}

// The rating figure counts to its new value when the lobby is on screen after a match.
function syncRatingFigure() {
  const target = state.profile.member.rating;
  if (state.ratingShown === null || state.ratingShown === target || !g.ratingFigure) {
    state.ratingShown = target;
    if (g.ratingFigure) g.ratingFigure.textContent = String(target);
    return;
  }
  const from = state.ratingShown;
  state.ratingShown = target;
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
    if (k < 1) state.ratingAnimation = requestAnimationFrame(frame);
  };
  cancelAnimationFrame(state.ratingAnimation);
  state.ratingAnimation = requestAnimationFrame(frame);
}

function addNote(title, text, ...classes) {
  const note = make('note');
  note.classList.add(...classes);
  note.textContent = text;
  title.append(note);
}

function playerRow(p) {
  const { lobby } = state;
  const li = makeRow('player-row');
  const r = refs(li);
  const name = displayName(p);
  let end = '';
  if (!p.online) end = t('group.offline');
  else if (lobby.phase === 'playing') end = p.inMatch ? t('group.playing') : '';
  else if (p.ready) {
    end = t('group.ready');
    r.end.classList.add('ready');
  }
  r.avatar.replaceWith(avatar({ key: p.userId, name, photoUrl: p.photoUrl, crown: p.userId === state.leaderId }));
  r.title.textContent = name;
  // Admins are marked in green, with their custom title when they have one.
  if (p.isAdmin) addNote(r.title, p.tag || t('group.admin'), 'tag', 'admin');
  else if (p.tag) addNote(r.title, p.tag, 'tag');
  r.end.textContent = end;
  if (!p.online) li.classList.add('offline');
  // A nameplate (a picture path the server took from its catalogue) is the background of the row.
  if (p.nameplate) {
    li.classList.add('plated');
    li.style.backgroundImage = `url("${p.nameplate}")`;
  }
  return li;
}

// The last row of the room: opens the sheet to invite members who are not here.
function inviteRow() {
  const li = makeRow('invite-row');
  const r = refs(li);
  r.icon.append(icon('user-plus', 20));
  makeTappable(li, () => openInvite(li));
  return li;
}

export function renderLobby() {
  const { lobby } = state;
  if (!lobby) return;
  const mine = lobby.players.find((p) => p.userId === state.me);

  if (lobby.phase === 'playing') {
    g.status.textContent = lobby.match.players.includes(state.me) ? t('lobby.matchOn') : t('lobby.spectating');
  } else {
    g.status.textContent = '';
  }

  g.list.replaceChildren(...lobby.players.map(playerRow), inviteRow());

  const isReady = Boolean(mine?.ready);
  ui.button.textContent = isReady ? t('lobby.notReady') : t('lobby.ready');
  ui.button.classList.toggle('tint', isReady);
  ui.button.disabled = !(state.socket?.readyState === WebSocket.OPEN) || lobby.phase !== 'lobby';
  renderHeader();
  syncRatingFigure();
}

export function renderLeaderboard(players) {
  g.boardTitle.hidden = players.length === 0;
  g.leaders.replaceChildren(
    ...players.map((p, i) => {
      const li = makeRow('leader-row');
      const r = refs(li);
      const name = displayName(p);
      r.rank.textContent = String(i + 1);
      r.avatar.replaceWith(avatar({ key: p.userId, name, photoUrl: p.photoUrl, crown: p.userId === state.leaderId }, 'sm'));
      r.title.textContent = name;
      r.sub.textContent = p.gamesPlayed === 0 ? t('record.noGames') : recordText(p);
      r.end.textContent = String(p.rating);
      li.classList.toggle('me', p.userId === state.profile.user.id);
      return li;
    }),
  );
}

export async function loadLeaderboard() {
  const body = await getAuthed('/api/leaderboard');
  if (body) {
    state.leaders = body.players;
    const top = state.leaders[0];
    state.leaderId = top && top.gamesPlayed > 0 ? top.userId : null;
    renderLeaderboard(state.leaders);
    renderLobby();
    renderMe();
  } else if (g.leaders?.querySelector('.sk-row')) {
    // The leaderboard could not be loaded: do not leave the placeholders shimmering for ever.
    g.leaders.replaceChildren();
    g.boardTitle.hidden = true;
  }
}

export async function refreshProfile() {
  const body = await getAuthed('/api/me');
  if (!body) return;
  state.profile = body;
  renderMe();
  if (g.lobby && !g.lobby.hidden) syncRatingFigure();
}

export function onReadyClick() {
  const mine = state.lobby?.players.find((p) => p.userId === state.me);
  if (!mine || state.socket?.readyState !== WebSocket.OPEN) return;
  if (mine.ready) haptic.tap();
  else haptic.press();
  state.socket.send(JSON.stringify({ type: 'ready', ready: !mine.ready }));
}

onLanguage(() => {
  const me = state.lobby?.players.find((p) => p.userId === state.me);
  ui.button.textContent = me?.ready ? t('lobby.notReady') : t('lobby.ready');
  if (!g.lobby) return;
  renderHeader();
  renderMe();
  renderLobby();
  if (state.leaders) renderLeaderboard(state.leaders);
});
