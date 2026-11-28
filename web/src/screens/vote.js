// Room, voting phase. Games that fit the number of players come first, the rest sit greyed out
// below. A tap votes for a game, a second tap takes the vote back. Once the vote is over the same
// screen shows the chosen game in green for a moment (see `reveal`) before the match appears.
//
// When the vote ends the room goes straight into a match, and the server waits a moment before it
// creates it. Meanwhile the vote screen is kept as it was, the chosen game lights up green and a
// bar fills for REVEAL_MS; then the screen lifts away and the table rises in. A room where only
// one game fits has no vote screen and skips all of this.

import { refs, reduceMotion } from '../lib/dom.js';
import { avatar, makeRow, makeTappable, make } from '../lib/components.js';
import { icon } from '../lib/icons.js';
import { t } from '../lib/i18n.js';
import { displayName } from '../lib/format.js';
import * as haptic from '../lib/haptics.js';
import { state, g } from '../state.js';
import { render } from '../room.js';
import { onLanguage } from '../lib/relang.js';

const REVEAL_MS = 2000;
/** Longest wait for the match after the reveal started; then the lobby is shown instead. */
const REVEAL_MAX_MS = 6000;

const gameIconUrl = (id) => `/games/icons/${encodeURIComponent(id)}.png`;

function gameName(game) {
  const key = `game.name.${game.id}`;
  const text = t(key);
  return text === key ? game.title : text;
}

function playersLabel(game) {
  return game.min === game.max ? t('game.players', { n: game.min }) : t('game.playersRange', { min: game.min, max: game.max });
}

// Little faces of the players who chose a game.
function voterFaces(players) {
  const faces = make('faces');
  for (const p of players) faces.append(avatar({ key: p.userId, name: displayName(p), photoUrl: p.photoUrl }, 'xs'));
  return faces;
}

// A bar that drains until the vote is counted; started part-way when the page opens late.
function voteClock(voting) {
  const stamp = String(voting.deadline);
  if (g.voteClock.dataset.deadline === stamp) return;
  g.voteClock.dataset.deadline = stamp;
  const left = voting.deadline - (Date.now() + state.clockSkew);
  const fill = make('clock-fill');
  fill.style.setProperty('--ring-ms', `${voting.durationMs}ms`);
  fill.style.setProperty('--ring-delay', `${Math.min(0, left - voting.durationMs)}ms`);
  g.voteClock.replaceChildren(fill);
}

function gameRow(game, { chosen, mineVote, players, open, isVoter }) {
  const picked = players.filter((p) => p.vote === game.id);
  const usable = open && game.eligible && isVoter;
  const li = makeRow('game-row');
  const r = refs(li);

  // A missing icon file leaves an empty tile.
  r.img.src = gameIconUrl(game.id);
  r.img.addEventListener('error', () => r.img.remove());
  r.title.textContent = gameName(game);
  r.sub.textContent = game.eligible ? playersLabel(game) : t('vote.needs', { range: playersLabel(game) });

  const classes = chosen
    ? [game.id === chosen ? 'chosen' : 'dimmed']
    : [mineVote === game.id ? 'mine' : '', game.eligible ? '' : 'disabled'];
  li.classList.add(...classes.filter(Boolean));
  if (usable) makeTappable(li, () => castVote(mineVote === game.id ? null : game.id));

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
}

export function renderVoting() {
  const { reveal, lobby, voteView } = state;
  const live = reveal === null;
  if (!live && reveal.painted) return; // the chosen game is painted once, so nothing replays
  const voting = live ? lobby?.voting : voteView?.voting;
  const players = live ? lobby?.players : voteView?.players;
  if (!voting || !players) return;
  if (!live) reveal.painted = true;

  const chosen = live ? null : reveal.gameId;
  const isVoter = voting.players.includes(state.me);
  const mineVote = players.find((p) => p.userId === state.me)?.vote ?? null;
  const done = players.filter((p) => voting.players.includes(p.userId) && p.vote !== null).length;
  const open = live && state.socket?.readyState === WebSocket.OPEN;

  if (chosen) {
    g.voteTitle.textContent = t('vote.chosen');
    g.voteSub.textContent = t('vote.starting');
    // The clock turns into a green bar that fills until the match starts.
    g.voteClock.dataset.deadline = 'chosen';
    g.voteClock.classList.add('start');
    const fill = make('clock-fill');
    fill.style.setProperty('--ring-ms', `${REVEAL_MS}ms`);
    g.voteClock.replaceChildren(fill);
  } else {
    g.voteTitle.textContent = t('vote.title');
    g.voteSub.textContent = isVoter ? t('vote.progress', { done, total: voting.players.length }) : t('vote.watching');
    g.voteClock.classList.remove('start');
    voteClock(voting);
  }

  const games = [...voting.games.filter((x) => x.eligible), ...voting.games.filter((x) => !x.eligible)];
  g.voteList.replaceChildren(...games.map((game) => gameRow(game, { chosen, mineVote, players, open, isVoter })));
}

export function castVote(game) {
  if (state.socket?.readyState !== WebSocket.OPEN) return;
  haptic.select();
  state.socket.send(JSON.stringify({ type: 'vote', game }));
}

// --- The chosen game ---------------------------------------------------------------------------

export function trackVote(prevPhase) {
  const { lobby } = state;
  if (lobby.phase === 'voting' && lobby.voting) {
    cancelReveal(); // a new vote has opened
    state.voteView = { voting: lobby.voting, players: lobby.players };
  } else if (lobby.phase === 'playing') {
    if (prevPhase === 'voting' && state.voteView && !state.reveal && lobby.match?.gameId) beginReveal(lobby.match);
  } else {
    // Back in the lobby: the vote was cancelled or the match could not start.
    cancelReveal();
    state.voteView = null;
  }
}

function beginReveal(started) {
  // The last vote is not in any `voting` state: the match says how everybody voted.
  state.voteView.players = state.voteView.players.map((p) => ({
    ...p,
    vote: started.votes?.find((v) => v.userId === p.userId)?.gameId ?? p.vote,
  }));
  state.reveal = {
    gameId: started.gameId,
    painted: false,
    elapsed: false,
    timer: setTimeout(revealElapsed, REVEAL_MS),
    safety: setTimeout(() => {
      cancelReveal();
      state.voteView = null;
      render();
    }, REVEAL_MAX_MS),
  };
  if (started.players?.includes(state.me)) haptic.success();
}

function revealElapsed() {
  if (!state.reveal) return;
  state.reveal.elapsed = true;
  if (state.match !== null) finishReveal(); // otherwise onMatch finishes it as soon as the match arrives
}

export function cancelReveal() {
  if (!state.reveal) return;
  clearTimeout(state.reveal.timer);
  clearTimeout(state.reveal.safety);
  state.reveal = null;
}

export function finishReveal() {
  const { reveal } = state;
  if (!reveal || reveal.finishing) return;
  reveal.finishing = true;
  const done = () => {
    cancelReveal();
    state.voteView = null;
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

onLanguage(() => {
  if (g.lobby && state.lobby?.phase === 'voting') renderVoting();
});
