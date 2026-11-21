// Ultimo client (markup: ultimo.html): renders only the table; the shell draws results, resign/back buttons and toasts.
// ctx: { view, canAct, send(action), name(id), avatar(id), timer: { totalMs, remaining() } }
//
// Layout (top to bottom), the same as the blackjack table:
//   a one-line status, the other players (avatar with the turn ring, cards left), the piles
//   (deck, discard, current colour, direction), the actions (draw / pass), my hand + my tile.
// Only the viewer's own hand is known; everybody else is just a number.
//
// The host is rebuilt on every paint, so animations are driven by a diff: what the previous
// paint showed is remembered per host, and only what is new or changed gets an animation class.
import html from './ultimo.html?raw';
import { parts, refs, reduceMotion } from '../../lib/dom.js';
import { t } from '../../lib/i18n.js';

const make = parts(html);

// Keep in sync with games/ultimo/server.ts
const WILD = 52;
const WILD4 = 53;
const KIND_SKIP = 10;
const KIND_REVERSE = 11;
const KIND_DRAW2 = 12;
const COLORS = 4;
// Shapes duplicate the colour so the table is readable without colour vision.
const SHAPES = ['●', '■', '▲', '◆'];

/** screens/match.js waits this long after the match ends before it shows the result screen. */
export const resultDelayMs = 1000;

const STAGGER_MS = 70;
const MAX_DELAY_MS = 560;

const memory = new WeakMap();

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
  const node = make(tag === 'button' ? 'card-button' : 'card-span');
  const r = refs(node);
  const sym = symbol(kindOf(card));
  node.classList.add(color < 0 ? 'ul-wild' : 'ul-c' + color);
  r.corner.textContent = sym;
  r.value.textContent = sym;
  if (color >= 0) r.shape.textContent = SHAPES[color];
  else r.shape.remove();
  node.setAttribute('aria-label', cardLabel(card));
  return node;
}

// The ring of the player on turn: it drains over the turn and turns red near the end.
// `remaining()` is read now, so the ring starts at the right point; the CSS animation then
// runs on its own until the next paint.
function turnRing(timer) {
  const ring = make('ring');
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
  const wrap = make('avatar');
  refs(wrap).avatar.replaceWith(ctx.avatar(id));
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
  if (view.phase === 'finished') {
    text = view.winner ? t('ul.won', { name: name(view.winner) }) : '';
  } else if (youOut) {
    text = t('ul.youLeft');
  } else if (view.you === null) {
    text = t('game.watching', { names: name(view.turn) });
  } else if (view.turn === view.you) {
    mine = true;
    if (view.hasDrawn) text = view.playable.length ? t('ul.hintDrawn') : t('ul.hintPass');
    else text = view.playable.length ? t('ul.hintPlay') : t('ul.hintDraw');
  } else {
    text = t('game.turnOf', { names: name(view.turn) });
  }
  const line = make('line');
  line.textContent = text;
  if (mine) line.classList.add('mine');
  return line;
}

// Another player: no cards, just who they are and how many are left.
function playerBlock(id, seat, view, ctx, m, animate) {
  const out = view.out[seat];
  const place = view.places?.[seat] ?? null;
  // Emptied their hand: out of the turn order, their place is settled.
  const finished = !out && place !== null && view.counts[seat] === 0;
  const turn = view.phase === 'playing' && view.turn === id;
  const block = make('player');
  const r = refs(block);
  if (turn) block.classList.add('active');
  if (out) block.classList.add('inactive');
  if (finished) block.classList.add('done');
  const bumped = animate && m.counts.length === view.counts.length && m.counts[seat] !== view.counts[seat];
  r.count.textContent = out ? '–' : finished ? '✓' : String(view.counts[seat]);
  if (bumped) r.count.classList.add('ul-bump');
  r.status.textContent = place !== null && !out ? t('ul.place', { n: place }) : view.scores ? t('ul.pts', { n: view.scores[seat] }) : out ? t('ul.left') : '';
  const label = ctx.name(id);
  r.name.textContent = label;
  const cards = out ? t('ul.left') : finished ? t('ul.place', { n: place }) : t('ul.cards', { n: view.counts[seat] });
  block.setAttribute('aria-label', t('ul.player', { name: label, cards }));
  r.avatar.replaceWith(avatarWithRing(ctx, id, turn));
  return block;
}

// The middle of the table: deck and discard, below them the current colour and the direction.
function centerBlock(view, ctx, m, animate) {
  const { canAct, send } = ctx;
  const center = make('center');
  const r = refs(center);

  const deckEnabled = canAct && view.canDraw;
  if (deckEnabled) r.deck.classList.add('hint');
  r.deck.disabled = !deckEnabled;
  r.deck.setAttribute('aria-label', t('ul.draw') + ', ' + t('ul.cards', { n: view.deckSize }));
  r.deckN.textContent = String(view.deckSize);
  r.deck.addEventListener('click', () => send({ type: 'draw' }));

  const played = animate && (m.discardSize !== view.discardSize || m.top !== view.top);
  r.disc.classList.add('ul-c' + view.color);
  if (played) r.disc.classList.add('ul-play');
  r.disc.append(face(view.top, 'span'));

  const colorName = t('ul.color.' + view.color);
  r.chip.classList.add('ul-c' + view.color);
  r.dot.textContent = SHAPES[view.color] ?? '';
  r.colorName.textContent = colorName;
  r.chip.setAttribute('aria-label', t('ul.currentColor', { color: colorName }));
  r.dir.textContent = view.dir === 1 ? '→' : '←';
  r.dir.setAttribute('aria-label', view.dir === 1 ? t('ul.dir.fwd') : t('ul.dir.back'));
  return center;
}

function actionsBlock(view, canAct, send) {
  const actions = make('actions');
  const r = refs(actions);
  for (const [type, enabled] of [['draw', view.canDraw], ['pass', view.canPass]]) {
    r[type].disabled = !canAct || !enabled;
    r[type].addEventListener('click', () => send({ type }));
  }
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

  const hand = make('hand');
  hand.style.setProperty('--n', String(sorted.length));
  sorted.forEach((card, i) => {
    const b = face(card, 'button');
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

// My hand and tile: the ring when it is my move, and how many cards I hold as the biggest number.
function meBlock(view, seat, ctx, hand, bumped) {
  const me = make('me');
  const r = refs(me);
  const turn = view.phase === 'playing' && view.turn === view.you;
  if (turn) r.tile.classList.add('active');
  // After the match: my place, and a tick if I was first.
  const place = view.places?.[seat] ?? null;
  r.label.textContent = place !== null ? t('ul.place', { n: place }) : view.scores ? t('ul.pts', { n: view.scores[seat] }) : '';
  r.avatar.replaceWith(avatarWithRing(ctx, view.you, turn));
  r.count.textContent = String(view.counts[seat]);
  if (view.winner !== null && view.winner === view.you) r.count.classList.add('top');
  if (bumped) r.count.classList.add('ul-bump');
  r.tile.setAttribute('aria-label', `${ctx.name(view.you)} (${t('group.you')}): ${t('ul.cards', { n: view.counts[seat] })}`);
  r.hand.replaceWith(hand);
  return me;
}

// The colour picker after a wild / +4.
function pickerBlock(m, host) {
  const picker = make('picker');
  const r = refs(picker);
  for (let c = 0; c < COLORS; c++) {
    const sw = make('swatch');
    sw.classList.add('ul-c' + c);
    sw.textContent = SHAPES[c];
    sw.setAttribute('aria-label', t('ul.color.' + c));
    sw.addEventListener('click', () => {
      const card = m.pending;
      m.pending = null;
      m.latest.send({ type: 'play', card, color: c });
      render(host, m.latest);
    });
    r.grid.append(sw);
  }
  const close = () => {
    m.pending = null;
    render(host, m.latest);
  };
  r.cancel.addEventListener('click', close);
  r.pick.addEventListener('click', (e) => {
    if (e.target === r.pick) close();
  });
  return picker;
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

  const reduced = reduceMotion();
  const animate = !fresh && !reduced;
  // A fresh paint animates only the opening deal, so a reconnect does not replay the table.
  const opening = fresh && !reduced && view.phase === 'playing' && view.discardSize === 1;

  const you = view.you === null ? -1 : view.players.indexOf(view.you);
  const youOut = you >= 0 && view.out[you];
  const iAmPlayer = you >= 0 && !youOut;

  const table = make('table');
  table.append(statusLine(view, youOut, name));

  const players = make('players');
  view.players.forEach((id, seat) => {
    if (seat !== you) players.append(playerBlock(id, seat, view, ctx, m, animate));
  });
  table.append(players, centerBlock(view, ctx, m, animate));

  if (iAmPlayer && view.phase === 'playing') table.append(actionsBlock(view, canAct, send));

  let counts = m.hand;
  if (iAmPlayer) {
    const built = handBlock(view, canAct, m, host, animate, opening);
    counts = built.counts;
    const bumped = animate && m.counts.length === view.counts.length && m.counts[you] !== view.counts[you];
    table.append(meBlock(view, you, ctx, built.hand, bumped));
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
