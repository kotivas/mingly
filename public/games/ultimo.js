// Ultimo client: renders only the table; the shell draws results, resign/back buttons and toasts.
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

export const resultDelayMs = 1000;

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
  node.append(el('span', sym, 'ul-k'), el('span', null, 'ul-mid'));
  node.lastChild.append(el('span', sym, 'ul-v'));
  if (color >= 0) node.append(el('span', SHAPES[color], 'ul-s'));
  node.setAttribute('aria-label', cardLabel(card));
  if (tag === 'span') node.setAttribute('role', 'img');
  return node;
}

function getMemory(host) {
  let m = memory.get(host);
  if (!m) {
    m = { seen: false, players: '', phase: null, hand: new Map(), counts: [], discardSize: -1, top: -1, pending: null, sig: '', latest: null };
    memory.set(host, m);
  }
  return m;
}

export function render(host, ctx) {
  const m = getMemory(host);
  m.latest = ctx;
  const { view, canAct, send, name, avatar, timer } = ctx;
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

  const animate = !fresh && !reducedMotion();
  const you = view.you === null ? -1 : view.players.indexOf(view.you);
  const youOut = you >= 0 && view.out[you];
  const iAmPlayer = you >= 0 && !youOut;

  // ---- players row
  const row = el('div', null, 'ul-opps');
  view.players.forEach((id, i) => {
    const turn = view.phase === 'playing' && view.turn === id;
    const out = view.out[i];
    const tile = el('div', null, 'ul-p' + (i === you ? ' me' : '') + (turn ? ' turn' : '') + (out ? ' out' : ''));
    const ring = el('div', null, 'ul-ring');
    if (turn) {
      const total = timer.totalMs;
      const left = timer.remaining();
      if (total != null && left != null) {
        ring.classList.add('run');
        ring.style.setProperty('--ul-ring-ms', total + 'ms');
        ring.style.setProperty('--ul-ring-delay', Math.min(0, left - total) + 'ms');
      }
    }
    const bumped = animate && m.counts.length === view.counts.length && m.counts[i] !== view.counts[i];
    const count = el('span', out ? '–' : String(view.counts[i]), 'ul-n' + (bumped ? ' ul-bump' : ''));
    const cardsText = t('ul.cards', { n: view.counts[i] });
    tile.setAttribute('aria-label', t('ul.player', { name: name(id), cards: out ? t('ul.left') : cardsText }));
    const sub = view.scores ? t('ul.pts', { n: view.scores[i] }) : out ? t('ul.left') : null;
    ring.append(avatar(id, 'sm'), count);
    tile.append(ring, el('span', name(id), 'ul-name'));
    if (sub) tile.append(el('span', sub, 'ul-sub'));
    row.append(tile);
  });

  // ---- centre: deck, discard, colour + direction
  const deckEnabled = canAct && view.canDraw;
  const deck = el('button', null, 'ul-deck' + (deckEnabled ? ' hint' : ''));
  deck.type = 'button';
  deck.disabled = !deckEnabled;
  deck.setAttribute('aria-label', t('ul.draw') + ', ' + t('ul.cards', { n: view.deckSize }));
  deck.append(el('span', null, 'ul-back'), el('span', String(view.deckSize), 'ul-n'));
  deck.addEventListener('click', () => send({ type: 'draw' }));

  const played = animate && (m.discardSize !== view.discardSize || m.top !== view.top);
  const disc = el('div', null, 'ul-disc ul-c' + view.color + (played ? ' ul-play' : ''));
  disc.append(face(view.top, 'span'));

  const side = el('div', null, 'ul-side');
  const chip = el('span', null, 'ul-chip ul-c' + view.color);
  chip.append(el('i', SHAPES[view.color] ?? '', 'ul-dot'), el('span', t('ul.color.' + view.color)));
  chip.setAttribute('aria-label', t('ul.currentColor', { color: t('ul.color.' + view.color) }));
  const dir = el('span', view.dir === 1 ? '→' : '←', 'ul-dir');
  dir.setAttribute('role', 'img');
  dir.setAttribute('aria-label', view.dir === 1 ? t('ul.dir.fwd') : t('ul.dir.back'));
  side.append(chip, dir);

  const center = el('div', null, 'ul-center');
  center.append(deck, disc, side);

  // ---- status bar
  const bar = el('div', null, 'ul-bar');
  const status = el('div', null, 'ul-status');
  let line;
  let lineClass = '';
  let hint = null;
  if (view.phase === 'finished') {
    line = view.winner ? t('ul.won', { name: name(view.winner) }) : '';
  } else if (youOut) {
    line = t('ul.youLeft');
  } else if (view.you === null) {
    line = t('game.watching', { names: name(view.turn) });
  } else if (view.turn === view.you) {
    line = t('game.yourTurn');
    lineClass = ' mine';
    if (view.hasDrawn) hint = view.playable.length ? t('ul.hintDrawn') : t('ul.hintPass');
    else hint = view.playable.length ? t('ul.hintPlay') : t('ul.hintDraw');
  } else {
    line = t('game.turnOf', { names: name(view.turn) });
  }
  status.append(el('div', line, 'ul-line' + lineClass));
  if (hint) status.append(el('div', hint, 'ul-hint small muted'));
  bar.append(status);
  if (iAmPlayer && view.phase === 'playing') {
    const pass = el('button', t('ul.pass'), 'tint ul-pass');
    pass.type = 'button';
    pass.disabled = !(canAct && view.canPass);
    pass.addEventListener('click', () => send({ type: 'pass' }));
    bar.append(pass);
  }

  // ---- own hand, sorted so new cards can be found by multiset diff
  const sorted = [...view.hand].sort((a, b) => a - b);
  const counts = new Map();
  sorted.forEach((c) => counts.set(c, (counts.get(c) ?? 0) + 1));
  const fresh_ = new Set();
  if (animate) {
    counts.forEach((n, card) => {
      const added = n - (m.hand.get(card) ?? 0);
      if (added <= 0) return;
      let seen = 0;
      for (let i = sorted.length - 1; i >= 0 && seen < added; i--) {
        if (sorted[i] === card) {
          fresh_.add(i);
          seen++;
        }
      }
    });
  }
  const hand = el('div', null, 'ul-hand');
  sorted.forEach((card, i) => {
    const b = face(card, 'button');
    b.type = 'button';
    b.style.setProperty('--i', String(i));
    b.style.setProperty('--n', String(sorted.length));
    const ok = canAct && view.playable.includes(card);
    b.disabled = !ok;
    if (ok) b.classList.add('playable');
    else if (canAct) b.classList.add('dim');
    if (card === m.pending) b.classList.add('sel');
    if (fresh_.has(i)) b.classList.add('ul-in');
    b.addEventListener('click', () => {
      const latest = m.latest;
      if (card >= WILD) {
        m.pending = card;
        render(host, latest);
      } else {
        m.pending = null;
        latest.send({ type: 'play', card });
      }
    });
    hand.append(b);
  });

  const table = el('div', null, 'ul-table');
  table.append(row, center, bar, hand);

  // ---- colour picker after a wild / +4
  if (m.pending !== null) {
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
    const cancel = el('button', t('ul.cancel'), 'secondary ul-cancel');
    cancel.type = 'button';
    const close = () => {
      m.pending = null;
      render(host, m.latest);
    };
    cancel.addEventListener('click', close);
    pick.addEventListener('click', (e) => {
      if (e.target === pick) close();
    });
    box.append(el('div', t('ul.pickColor'), 'ul-pick-title'), grid, cancel);
    pick.append(box);
    table.append(pick);
  }

  host.replaceChildren(table);

  m.seen = true;
  m.players = key;
  m.phase = view.phase;
  m.hand = counts;
  m.counts = view.counts.slice();
  m.discardSize = view.discardSize;
  m.top = view.top;
}
