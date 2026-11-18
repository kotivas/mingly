// Ultimo client: renders only the table; the shell draws results, resign/back buttons and toasts.
// ctx: { view, canAct, send(action), name(id), avatar(id), timer: { totalMs, remaining() } }
//
// Layout (top to bottom), the same as the blackjack table:
//   a one-line status, the other players (avatar with the turn ring, cards left), the piles
//   (deck, discard, current colour, direction), the actions (draw / pass), my hand + my tile.
// Only the viewer's own hand is known; everybody else is just a number.
//
// The host is rebuilt on every paint, so animations are driven by a diff: what the previous
// paint showed is remembered per host, and only what is new or changed gets an animation class.
import { t } from '../i18n.js';

// Keep in sync with games/ultimo/server.ts
const WILD = 52;
const WILD4 = 53;
const KIND_SKIP = 10;
const KIND_REVERSE = 11;
const KIND_DRAW2 = 12;
const COLORS = 4;
// Shapes duplicate the colour so the table is readable without colour vision.
const SHAPES = ['●', '■', '▲', '◆'];

/** app.js waits this long after the match ends before it shows the result screen. */
export const resultDelayMs = 1000;

const STAGGER_MS = 70;
const MAX_DELAY_MS = 560;

const memory = new WeakMap();
const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

const colorOf = (card) => (card < WILD ? Math.floor(card / 13) : -1);
const kindOf = (card) => (card < WILD ? card % 13 : card);

function symbol(kind) {
  if (kind <= 9) return String(kind);
  if (kind === KIND_SKIP) return '⊘';
  if (kind === KIND_REVERSE) return '⇄';
  if (kind === KIND_DRAW2) return '+2';
  return kind === WILD4 ? '+4' : '✦';
}

function kindName(kind) {
  if (kind <= 9) return String(kind);
  if (kind === KIND_SKIP) return t('ul.kind.skip');
  if (kind === KIND_REVERSE) return t('ul.kind.reverse');
  if (kind === KIND_DRAW2) return t('ul.kind.draw2');
  return kind === WILD4 ? t('ul.kind.wild4') : t('ul.kind.wild');
}

function cardLabel(card) {
  const color = colorOf(card);
  const value = kindName(kindOf(card));
  return color < 0 ? t('ul.card.wild', { value }) : t('ul.card.colored', { value, color: t('ul.color.' + color) });
}

/** A card face as a <span> (static) or <button> (hand). */
function face(card, tag) {
  const color = colorOf(card);
  const node = el(tag, null, 'ul-card ' + (color < 0 ? 'ul-wild' : 'ul-c' + color));
  const sym = symbol(kindOf(card));
  const mid = el('span', null, 'ul-mid');
  mid.append(el('span', sym, 'ul-v'));
  node.append(el('span', sym, 'ul-k'), mid);
  if (color >= 0) node.append(el('span', SHAPES[color], 'ul-s'));
  node.setAttribute('aria-label', cardLabel(card));
  if (tag === 'span') node.setAttribute('role', 'img');
  return node;
}

// Real avatar from the platform; the fallback only keeps the module usable on its own.
function makeAvatar(ctx, id) {
  if (typeof ctx.avatar === 'function') return ctx.avatar(id);
  const node = el('span', (ctx.name(id) || '?').trim().charAt(0).toUpperCase(), 'av');
  node.setAttribute('aria-hidden', 'true');
  return node;
}

// The ring of the player on turn: it drains over the turn and turns red near the end.
// `remaining()` is read now, so the ring starts at the right point; the CSS animation then
// runs on its own until the next paint.
function turnRing(timer) {
  const ring = el('span', null, 'ul-ring');
  const total = timer?.totalMs ?? null;
  const left = timer?.remaining() ?? null;
  if (!total || left === null) {
    ring.classList.add('static');
    return ring;
  }
  ring.style.setProperty('--ul-ring-ms', total + 'ms');
  // A negative delay starts the animation part-way through.
  ring.style.setProperty('--ul-ring-delay', Math.min(0, left - total) + 'ms');
  return ring;
}

function avatarWithRing(ctx, id, turn) {
  const wrap = el('span', null, 'ul-av');
  wrap.append(makeAvatar(ctx, id));
  if (turn) wrap.append(turnRing(ctx.timer));
  return wrap;
}

function getMemory(host) {
  let m = memory.get(host);
  if (!m) {
    m = { seen: false, players: '', phase: null, hand: new Map(), counts: [], discardSize: -1, top: -1, pending: null, sig: '', latest: null };
    memory.set(host, m);
  }
  return m;
}

// --- Blocks -------------------------------------------------------------------

// The one line above the table: whose move it is, or what to do on my own move.
function statusLine(view, youOut, name) {
  let text = '';
  let mine = false;
  const you = view.you === null ? -1 : view.players.indexOf(view.you);
  const youPlace = you >= 0 && view.counts[you] === 0 ? (view.places?.[you] ?? null) : null;
  if (view.phase === 'finished') {
    text = view.winner ? t('ul.won', { name: name(view.winner) }) : '';
  } else if (youOut) {
    text = t('ul.youLeft');
  } else if (youPlace !== null) {
    // I have emptied my hand; the others play on and I watch.
    text = t('ul.youPlaced', { n: youPlace });
  } else if (view.you === null) {
    text = t('game.watching', { names: name(view.turn) });
  } else if (view.turn === view.you) {
    mine = true;
    if (view.hasDrawn) text = view.playable.length ? t('ul.hintDrawn') : t('ul.hintPass');
    else text = view.playable.length ? t('ul.hintPlay') : t('ul.hintDraw');
  } else {
    text = t('game.turnOf', { names: name(view.turn) });
  }
  return el('div', text, 'ul-line' + (mine ? ' mine' : ''));
}

// Another player: no cards, just who they are and how many are left.
function playerBlock(id, seat, view, ctx, m, animate) {
  const out = view.out[seat];
  const place = view.places?.[seat] ?? null;
  // Emptied their hand: out of the turn order, their place is settled.
  const finished = !out && place !== null && view.counts[seat] === 0;
  const turn = view.phase === 'playing' && view.turn === id;
  const block = el('div', null, 'ul-player' + (turn ? ' active' : '') + (out ? ' inactive' : '') + (finished ? ' done' : ''));
  const bumped = animate && m.counts.length === view.counts.length && m.counts[seat] !== view.counts[seat];
  const shown = out ? '–' : finished ? '✓' : String(view.counts[seat]);
  const count = el('span', shown, 'ul-count' + (bumped ? ' ul-bump' : ''));
  const sub = place !== null && !out ? t('ul.place', { n: place }) : view.scores ? t('ul.pts', { n: view.scores[seat] }) : out ? t('ul.left') : '';
  const label = ctx.name(id);
  const cards = out ? t('ul.left') : finished ? t('ul.place', { n: place }) : t('ul.cards', { n: view.counts[seat] });
  block.setAttribute('aria-label', t('ul.player', { name: label, cards }));
  block.append(avatarWithRing(ctx, id, turn), el('div', label, 'ul-name'), count, el('div', sub, 'ul-status'));
  return block;
}

// The middle of the table: deck and discard, below them the current colour and the direction.
function centerBlock(view, ctx, m, animate) {
  const { canAct, send } = ctx;
  const deckEnabled = canAct && view.canDraw;
  const deck = el('button', null, 'ul-deck' + (deckEnabled ? ' hint' : ''));
  deck.type = 'button';
  deck.disabled = !deckEnabled;
  deck.setAttribute('aria-label', t('ul.draw') + ', ' + t('ul.cards', { n: view.deckSize }));
  deck.append(el('span', null, 'ul-back'), el('span', String(view.deckSize), 'ul-deck-n'));
  deck.addEventListener('click', () => send({ type: 'draw' }));

  const played = animate && (m.discardSize !== view.discardSize || m.top !== view.top);
  const disc = el('div', null, 'ul-disc ul-c' + view.color + (played ? ' ul-play' : ''));
  disc.append(face(view.top, 'span'));

  const piles = el('div', null, 'ul-piles');
  piles.append(deck, disc);

  const chip = el('span', null, 'ul-chip ul-c' + view.color);
  chip.append(el('i', SHAPES[view.color] ?? '', 'ul-dot'), el('span', t('ul.color.' + view.color)));
  chip.setAttribute('aria-label', t('ul.currentColor', { color: t('ul.color.' + view.color) }));
  const dir = el('span', view.dir === 1 ? '→' : '←', 'ul-dir');
  dir.setAttribute('role', 'img');
  dir.setAttribute('aria-label', view.dir === 1 ? t('ul.dir.fwd') : t('ul.dir.back'));
  const meta = el('div', null, 'ul-meta');
  meta.append(chip, dir);

  const center = el('div', null, 'ul-center');
  center.append(piles, meta);
  return center;
}

function actionsBlock(view, canAct, send) {
  const actions = el('div', null, 'ul-actions');
  const make = (label, type, enabled, className) => {
    const btn = el('button', label, className);
    btn.type = 'button';
    btn.disabled = !canAct || !enabled;
    btn.addEventListener('click', () => send({ type }));
    return btn;
  };
  actions.append(make(t('ul.draw'), 'draw', view.canDraw, ''), make(t('ul.pass'), 'pass', view.canPass, 'tint'));
  return actions;
}

// My hand, sorted so that new cards can be found by a multiset diff. Cards overlap just enough
// to fit the row; a card that may be played is raised.
function handBlock(view, canAct, m, host, animate, opening) {
  const sorted = [...view.hand].sort((a, b) => a - b);
  const counts = new Map();
  sorted.forEach((c) => counts.set(c, (counts.get(c) ?? 0) + 1));

  const added = new Set();
  if (animate) {
    counts.forEach((n, card) => {
      let extra = n - (m.hand.get(card) ?? 0);
      for (let i = sorted.length - 1; i >= 0 && extra > 0; i--) {
        if (sorted[i] === card) {
          added.add(i);
          extra--;
        }
      }
    });
  }

  const hand = el('div', null, 'ul-hand');
  hand.style.setProperty('--n', String(sorted.length));
  sorted.forEach((card, i) => {
    const b = face(card, 'button');
    b.type = 'button';
    const ok = canAct && view.playable.includes(card);
    b.disabled = !ok;
    if (ok) b.classList.add('playable');
    else if (canAct) b.classList.add('dim');
    if (card === m.pending) b.classList.add('sel');
    if (added.has(i)) b.classList.add('ul-in');
    if (opening) {
      b.classList.add('ul-deal');
      b.style.setProperty('--d', Math.min(i * STAGGER_MS, MAX_DELAY_MS) + 'ms');
    }
    b.addEventListener('click', () => {
      const latest = m.latest;
      if (card >= WILD) {
        // A wild needs a colour: ask for it first.
        m.pending = card;
        render(host, latest);
      } else {
        m.pending = null;
        latest.send({ type: 'play', card });
      }
    });
    hand.append(b);
  });
  return { hand, counts };
}

// My tile: the ring when it is my move, and how many cards I hold as the biggest number.
function tileBlock(view, seat, ctx, bumped) {
  const turn = view.phase === 'playing' && view.turn === view.you;
  const tile = el('div', null, 'ul-tile' + (turn ? ' active' : ''));
  const place = view.places?.[seat] ?? null;
  // Emptied my hand: a tick instead of a zero, and my place under it.
  const finished = place !== null && view.counts[seat] === 0;
  const label = place !== null ? t('ul.place', { n: place }) : view.scores ? t('ul.pts', { n: view.scores[seat] }) : '';
  tile.append(
    el('div', label, 'ul-tile-label'),
    avatarWithRing(ctx, view.you, turn),
    el('span', finished ? '✓' : String(view.counts[seat]), 'ul-mycount' + (finished ? ' top' : '') + (bumped ? ' ul-bump' : '')),
  );
  tile.setAttribute('aria-label', `${ctx.name(view.you)} (${t('group.you')}): ${finished ? t('ul.place', { n: place }) : t('ul.cards', { n: view.counts[seat] })}`);
  return tile;
}

// The colour picker after a wild / +4.
function pickerBlock(m, host) {
  const pick = el('div', null, 'ul-pick');
  const box = el('div', null, 'ul-pick-box');
  const grid = el('div', null, 'ul-pick-grid');
  for (let c = 0; c < COLORS; c++) {
    const sw = el('button', SHAPES[c], 'ul-sw ul-c' + c);
    sw.type = 'button';
    sw.setAttribute('aria-label', t('ul.color.' + c));
    sw.addEventListener('click', () => {
      const card = m.pending;
      m.pending = null;
      m.latest.send({ type: 'play', card, color: c });
      render(host, m.latest);
    });
    grid.append(sw);
  }
  const close = () => {
    m.pending = null;
    render(host, m.latest);
  };
  const cancel = el('button', t('ul.cancel'), 'secondary ul-cancel');
  cancel.type = 'button';
  cancel.addEventListener('click', close);
  pick.addEventListener('click', (e) => {
    if (e.target === pick) close();
  });
  box.append(el('div', t('ul.pickColor'), 'ul-pick-title'), grid, cancel);
  pick.append(box);
  return pick;
}

// --- Entry --------------------------------------------------------------------

export function render(host, ctx) {
  const m = getMemory(host);
  m.latest = ctx;
  const { view, canAct, send, name } = ctx;
  const mounted = host.querySelector('.ul-table') !== null;

  const key = view.players.join('|');
  const fresh = !m.seen || !mounted || m.players !== key || (m.phase === 'finished' && view.phase === 'playing');
  if (fresh) {
    m.hand = new Map();
    m.counts = [];
    m.pending = null;
  }

  // Colour picking is local UI state: drop it as soon as the card stops being playable.
  if (m.pending !== null && !(canAct && view.playable.includes(m.pending))) m.pending = null;

  // Identical input -> keep the DOM (and running animations) untouched.
  const sig = JSON.stringify([view, canAct, m.pending, view.players.map((id) => name(id))]);
  if (!fresh && sig === m.sig) return;
  m.sig = sig;

  const reduced = reducedMotion();
  const animate = !fresh && !reduced;
  // A fresh paint animates only the opening deal, so a reconnect does not replay the table.
  const opening = fresh && !reduced && view.phase === 'playing' && view.discardSize === 1;

  const you = view.you === null ? -1 : view.players.indexOf(view.you);
  const youOut = you >= 0 && view.out[you];
  const iAmPlayer = you >= 0 && !youOut;
  const youDone = iAmPlayer && view.counts[you] === 0 && (view.places?.[you] ?? null) !== null;

  const table = el('div', null, 'ul-table');
  table.append(statusLine(view, youOut, name));

  const players = el('div', null, 'ul-players');
  view.players.forEach((id, seat) => {
    if (seat !== you) players.append(playerBlock(id, seat, view, ctx, m, animate));
  });
  table.append(players, centerBlock(view, ctx, m, animate));

  if (iAmPlayer && !youDone && view.phase === 'playing') table.append(actionsBlock(view, canAct, send));

  let counts = m.hand;
  if (iAmPlayer) {
    const built = handBlock(view, canAct, m, host, animate, opening);
    counts = built.counts;
    const bumped = animate && m.counts.length === view.counts.length && m.counts[you] !== view.counts[you];
    const me = el('div', null, 'ul-me');
    me.append(built.hand, tileBlock(view, you, ctx, bumped));
    table.append(me);
  }
  if (m.pending !== null) table.append(pickerBlock(m, host));

  host.replaceChildren(table);

  m.seen = true;
  m.players = key;
  m.phase = view.phase;
  m.hand = counts;
  m.counts = view.counts.slice();
  m.discardSize = view.discardSize;
  m.top = view.top;
}
