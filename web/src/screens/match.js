// Room, match phase: the board (drawn by the game module), resign, and the end screen.
//
// When a match is over, everybody gets the frozen table under a dimmed full-screen message:
// win, loss, draw (or the winner's name for a spectator), with the new rating and its change
// for players. A game can delay it with `export const resultDelayMs` (the time its own ending takes).

import endHtml from '../templates/end.html?raw';
import { page, refs, reduceMotion } from '../lib/dom.js';
import { avatar, make } from '../lib/components.js';
import { t } from '../lib/i18n.js';
import { icon } from '../lib/icons.js';
import { nameOf } from '../lib/format.js';
import * as haptic from '../lib/haptics.js';
import { state, g, photos } from '../state.js';
import { GAMES } from '../games/index.js';
import { render } from '../room.js';
import { loadLeaderboard, refreshProfile } from './lobby.js';
import { finishReveal } from './vote.js';
import { onLanguage } from '../lib/relang.js';

const makeEnd = page(endHtml);

// --- Incoming match messages ---------------------------------------------------------------------

// Show the rating change of a finished match at once; the full profile is refreshed after it.
function applyRatingChange(next) {
  const mine = next.outcome?.ratings?.find((r) => r.userId === state.me);
  if (!mine || !state.profile) return;
  state.profile.member.rating = mine.after;
}

function finishHaptic(next) {
  if (next.status === 'aborted') return haptic.warning();
  const places = next.outcome?.placements ?? [];
  const mine = places.find((p) => p.userId === state.me);
  if (!mine) return;
  if (places.every((p) => p.place === places[0].place)) return haptic.warning();
  return mine.place === 1 ? haptic.success() : haptic.error();
}

export function onMatch(next) {
  // A cancelled match arrives without a view or a clock: keep the last table on screen and only
  // mark it cancelled. Nothing is on screen for a match this client never saw.
  if (next.status === 'aborted') {
    if (!state.match || state.match.id !== next.id) return;
    next = { ...state.match, status: 'aborted', reason: next.reason, outcome: undefined };
  }
  // Ignore stale or reordered messages for the same match.
  if (state.match && state.match.id === next.id && next.version < state.match.version) return;
  const isNew = !state.match || state.match.id !== next.id;
  if (isNew) {
    state.confirmResign = false;
    state.wasMyTurn = false;
    hideEnd();
    state.endMatchId = null;
    if (next.status === 'active' && next.seat !== null && !state.reveal) haptic.press();
  }
  const justFinished = next.status === 'finished' && state.match?.status !== 'finished';
  state.match = next;
  state.watchers = next.watchers ?? state.watchers;
  if (justFinished) {
    applyRatingChange(next);
    refreshProfile();
    loadLeaderboard();
  }
  if (next.status !== 'aborted') state.clockSkew = next.serverTime - Date.now();
  showToast('');
  // The reveal has run its course and was only waiting for the match.
  if (state.reveal?.elapsed) finishReveal();
  render();
}

/** Say something to screen readers only (a polite live region next to the board). */
function announce(text) {
  if (g.announce) g.announce.textContent = text;
}

let eyeIcon = null;

/** The eye and the number of people watching the match; nothing at all while there are none. */
function paintWatchers() {
  if (!g.watchers) return;
  const n = state.match?.status === 'active' ? state.watchers : 0;
  g.watchers.hidden = !(n > 0);
  if (n > 0) {
    if (!eyeIcon) g.eye.replaceChildren((eyeIcon = icon('eye', 16)));
    g.watchersN.textContent = String(n);
    g.watchers.setAttribute('aria-label', t('game.watchers', { n }));
  }
}

export function showToast(text) {
  if (!g.toast) return;
  g.toast.textContent = text ?? '';
  clearTimeout(state.toastTimer);
  if (text) state.toastTimer = setTimeout(() => (g.toast.textContent = ''), 2500);
}

// --- The board -----------------------------------------------------------------------------------

/** Turn clock for the game renderers: `totalMs` is one full turn, `remaining()` the time left (or null). */
function turnTimer(m) {
  const { deadline, timeoutMs } = m.turn;
  const skew = state.clockSkew;
  return {
    totalMs: timeoutMs ?? null,
    remaining: () => (m.status === 'active' && deadline != null ? Math.max(0, deadline - (Date.now() + skew)) : null),
  };
}

export function renderGame() {
  const { match } = state;
  // The server sends no seat to somebody who is out of the game: they watch like any spectator.
  const watching = match.seat === null;
  const isPlayer = !watching;
  const active = match.status === 'active';
  const myTurn = active && match.turn.active.includes(state.me);

  if (myTurn && !state.wasMyTurn) {
    haptic.tap();
    announce(t('game.yourTurn'));
  }
  state.wasMyTurn = myTurn;

  const game = GAMES[match.gameId];
  if (game) {
    game.render(g.board, {
      view: match.view,
      canAct: myTurn && state.socket?.readyState === WebSocket.OPEN,
      send: (action) => {
        haptic.tap();
        state.socket?.send(JSON.stringify({ type: 'action', action }));
      },
      // The turn clock: games draw it themselves. `remaining()` is read at paint time, so a view
      // held back for a moment still gets the right value.
      timer: turnTimer(match),
      // Ids inside a game view are user ids as strings.
      name: (id) => nameOf(Number(id)),
      // Same avatar as in the lobby: photo if there is one, the initial underneath.
      avatar: (id, size) =>
        avatar(
          { key: Number(id), name: nameOf(Number(id)), photoUrl: photos.get(Number(id)), crown: Number(id) === state.leaderId },
          size,
        ),
    });
  } else {
    const note = make('unsupported-game');
    note.textContent = t('game.unsupported');
    g.board.replaceChildren(note);
  }

  g.watch.hidden = !(active && watching);
  g.watch.textContent = t('game.spectating');
  paintWatchers();
  g.back.hidden = active;
  g.resign.hidden = !(active && isPlayer);
  g.resign.textContent = state.confirmResign ? t('game.resignConfirm') : t('game.resign');
  g.resign.classList.toggle('danger', state.confirmResign);
  syncEnd();
}

export function onResignClick() {
  if (!state.confirmResign) {
    state.confirmResign = true;
    haptic.warning();
    renderGame();
    // Drop the confirmation if the player does not follow up.
    setTimeout(() => {
      if (state.confirmResign) {
        state.confirmResign = false;
        if (state.match) renderGame();
      }
    }, 4000);
    return;
  }
  state.confirmResign = false;
  haptic.press();
  if (state.socket?.readyState === WebSocket.OPEN) state.socket.send(JSON.stringify({ type: 'leave_match' }));
  renderGame();
}

export function onBackClick() {
  haptic.tap();
  state.dismissedMatchId = state.match?.id ?? null;
  render();
}

// --- End screen ----------------------------------------------------------------------------------

function resultText() {
  const { match } = state;
  if (match.status === 'aborted') return t('result.aborted');
  const places = match.outcome?.placements ?? [];
  if (places.length > 0 && places.every((p) => p.place === places[0].place)) return t('result.draw');
  const mine = places.find((p) => p.userId === state.me);
  // With three or more players a loss is a lower place, not a defeat.
  if (mine && places.length > 2) {
    return mine.place === 1 ? t('result.win') : t('result.place', { place: mine.place, total: places.length });
  }
  if (mine) return mine.place === 1 ? t('result.win') : t('result.lose');
  const first = places.find((p) => p.place === 1);
  return first ? t('result.winner', { name: nameOf(first.userId) }) : t('result.over');
}

function endKind() {
  const { match } = state;
  if (match.status === 'aborted') return 'over';
  const places = match.outcome?.placements ?? [];
  if (places.length > 0 && places.every((p) => p.place === places[0].place)) return 'draw';
  const mine = places.find((p) => p.userId === state.me);
  if (!mine) return 'over';
  return mine.place === 1 ? 'win' : 'lose';
}

function syncEnd() {
  const { match } = state;
  if (match.status === 'active' || state.endMatchId === match.id) return;
  state.endMatchId = match.id;
  state.endTimer = setTimeout(showEnd, GAMES[match.gameId]?.resultDelayMs ?? 600);
}

// `animate` is for the player closing the message; teardown (new match, leaving) removes it at once.
export function hideEnd(animate = false) {
  clearTimeout(state.endTimer);
  const node = state.endNode;
  state.endNode = null;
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
  const { match } = state;
  if (!match || match.status === 'active' || g.game.hidden) return;
  hideEnd();
  if (match.seat !== null || match.players?.includes(state.me)) finishHaptic(match);

  const overlay = makeEnd();
  const r = refs(overlay);
  r.overlay.classList.add(endKind());
  r.title.textContent = resultText();
  announce(r.title.textContent);

  const mine = match.outcome?.ratings?.find((x) => x.userId === state.me);
  if (mine) {
    const delta = mine.after - mine.before;
    r.delta.textContent = `${delta > 0 ? '+' : ''}${delta}`;
    if (delta < 0) r.delta.classList.add('down');
    else if (delta === 0) r.delta.classList.add('zero');
    countUp(r.figure, mine.before, mine.after);
  } else {
    r.rating.remove();
  }

  r.back.addEventListener('click', () => {
    hideEnd(true);
    onBackClick();
  });
  // A tap outside the card closes the message and leaves the final table with its Back button.
  r.overlay.addEventListener('click', (ev) => {
    if (ev.target === r.overlay) hideEnd(true);
  });

  state.endNode = r.overlay;
  document.body.append(overlay);
}

onLanguage(() => {
  if (g.lobby && state.match) renderGame();
});
