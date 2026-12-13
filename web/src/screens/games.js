// Games tab: every game the groups can play, and for each one its description, limits, average
// match length and rules. The list comes from /api/games; the texts are in the locale files
// (`games.<id>.about`, and `games.<id>.rules`, one rule per line).

import gamesHtml from '../templates/games.html?raw';
import { parts, refs, enter } from '../lib/dom.js';
import { makeRow, makeTappable, stateBox } from '../lib/components.js';
import { postJson } from '../lib/api.js';
import { telegram } from '../lib/telegram.js';
import { t } from '../lib/i18n.js';
import { icon } from '../lib/icons.js';
import * as haptic from '../lib/haptics.js';
import { ui } from '../state.js';
import { onLanguage } from '../lib/relang.js';

const make = parts(gamesHtml);

/** Rough match length in minutes, shown (marked as an estimate) until the server has enough finished matches. */
export const ESTIMATE_MIN = {
  tictactoe: 1,
  blackjack: 4,
  ultimo: 10,
  durak: 10,
  'durak-transfer': 12,
  mafia: 20,
  'liars-dice': 8,
  telephone: 12,
};

const view = { games: null, failed: false, open: null, loading: false };

const range = (g) => (g.minPlayers === g.maxPlayers ? t('game.players', { n: g.minPlayers }) : t('game.playersRange', { min: g.minPlayers, max: g.maxPlayers }));

/** "~8 min" for a length in seconds. */
function minutes(sec) {
  return t('games.minutes', { n: Math.max(1, Math.round(sec / 60)) });
}

function listScreen() {
  const screen = make('list');
  const r = refs(screen);
  for (const g of view.games) {
    const li = makeRow('game-row');
    const lr = refs(li);
    lr.img.src = `/games/icons/${g.id}.png`;
    lr.title.textContent = t(`game.name.${g.id}`);
    lr.sub.textContent = range(g);
    li.append(icon('chevron-right', 18));
    makeTappable(li, () => {
      haptic.select();
      view.open = g.id;
      window.scrollTo(0, 0);
      paint(true);
    });
    r.list.append(li);
  }
  return screen;
}

function fact(label, value) {
  const row = make('fact');
  const r = refs(row);
  r.label.textContent = label;
  r.value.textContent = value;
  return row;
}

function detailScreen(g) {
  const screen = make('detail');
  const r = refs(screen);
  r.back.prepend(icon('chevron-left', 20));
  r.backLabel.textContent = t('games.title');
  r.back.addEventListener('click', () => {
    haptic.select();
    view.open = null;
    paint(true);
  });
  r.img.src = `/games/icons/${g.id}.png`;
  r.name.textContent = t(`game.name.${g.id}`);
  r.about.textContent = t(`games.${g.id}.about`);

  r.facts.append(fact(t('games.players'), range(g)));
  if (g.turnSec !== null) r.facts.append(fact(t('games.turn'), t('games.seconds', { n: g.turnSec })));
  if (g.avgSec !== null) r.facts.append(fact(t('games.avg'), minutes(g.avgSec)));
  else if (ESTIMATE_MIN[g.id]) r.facts.append(fact(t('games.avgEstimate'), minutes(ESTIMATE_MIN[g.id] * 60)));

  for (const line of t(`games.${g.id}.rules`).split('\n')) {
    const li = document.createElement('li');
    li.textContent = line;
    r.rules.append(li);
  }
  return screen;
}

function paint(animate = false) {
  const host = ui.views?.games;
  if (!host) return;
  let node;
  if (view.games === null) {
    node = stateBox(view.failed ? t('games.failed') : t('games.loading'), t('games.title'), view.failed ? load : null);
  } else {
    const game = view.games.find((g) => g.id === view.open);
    node = game ? detailScreen(game) : listScreen();
  }
  host.replaceChildren(node);
  if (animate) enter(node);
}

async function load() {
  if (view.loading) return;
  view.loading = true;
  view.failed = false;
  paint();
  const res = await postJson('/api/games', { initData: telegram().initData });
  view.loading = false;
  if (res.body?.games) view.games = res.body.games;
  else view.failed = true;
  paint();
}

/** Called when the tab is opened. The list is fetched once per session, and again after a failure. */
export function showGames() {
  if (view.games === null) load();
  else paint();
}

onLanguage(() => {
  if (!ui.views?.games?.hidden) paint();
});
