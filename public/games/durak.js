// Durak table. Game modules export `render(host, ctx)`.
// ctx: { view, canAct, send(action), name(id), avatar(id), timer: { totalMs, remaining() } }
//
// Layout (top to bottom): status line, the other players (just a card count), the stock and the
// cards on the table, take / done buttons, my hand + my tile. Only the viewer's own hand is in
// the view; `view.moves` says which cards are legal right now, so the rules live on the server.
//
// The server closes a bout and starts the next one in the same step, so the client keeps the
// closed table (from `view.previous`) on screen for a moment before it paints the new bout.
// While that pause lasts newer views are remembered and painted afterwards.
//
// Playing: a tap on a card plays it at once unless it could be played together with another card
// (a pair on the lead, several matching ranks on a throw-in); then taps select cards and the
// "Play" button sends them. Defending: a tap on a card beats the open card it fits; if it fits
// several, the open cards light up and a second tap picks the one to beat.
//
// The host is rebuilt on every paint, so animations are driven by a diff: the cards seen in the
// previous paint are remembered per host and only new ones get an animation class.

import { t } from '../i18n.js';

const SUITS = ['♠', '♥', '♦', '♣'];
const RANKS = ['6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];

/** The last bout stays on the table a little longer before the result screen covers it. */
export const resultDelayMs = 1200;

/** How long a closed bout stays on screen before the next one is shown. */
const REVEAL_PAUSE_MS = 1400;
/** Cards per row of my hand before it is split into several rows. */
const MAX_PER_ROW = 9;
const STAGGER_MS = 70;
const MAX_DELAY_MS = 420;
const CARD_ANIM_MS = 380;

/** host -> { hand: Set, table: Set, counts: Map } from the previous paint. */
const memory = new WeakMap();
/** host -> { bout, finished, timer, latest } */
const tables = new WeakMap();
/** host -> { selected: Set<card> (cards to play), pick: card | null (defending), ctx } */
const picks = new WeakMap();

function pickState(host) {
  let state = picks.get(host);
  if (!state) {
    state = { selected: new Set(), pick: null, ctx: null };
    picks.set(host, state);
  }
  return state;
}

// Drops whatever the current moves no longer allow (the turn passed, the table changed).
function syncPicks(state, moves) {
  const attack = moves?.attack ?? null;
  if (!attack) state.selected.clear();
  else {
    for (const card of [...state.selected]) if (!attack.cards.includes(card)) state.selected.delete(card);
    if (state.selected.size > attack.max) state.selected.clear();
    if (attack.sameRank && new Set([...state.selected].map((c) => c % 9)).size > 1) state.selected.clear();
  }
  if (state.pick !== null && !(moves?.defend ?? []).some((d) => d.cards.includes(state.pick))) state.pick = null;
}

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined && text !== '') node.textContent = text;
  if (className) node.className = className;
  return node;
}

// Real avatar from the platform; the fallback only keeps the module usable on its own.
function makeAvatar(ctx, id, label) {
  if (typeof ctx.avatar === 'function') return ctx.avatar(id);
  const node = el('span', (label || '?').trim().charAt(0).toUpperCase(), 'av');
  node.setAttribute('aria-hidden', 'true');
  return node;
}

// --- Cards ------------------------------------------------------------------

const suitOf = (card) => Math.floor(card / 9);

function faceNode(card, trump, tag) {
  const suit = suitOf(card);
  const rank = RANKS[card % 9];
  const node = document.createElement(tag);
  node.className = 'dk-card' + (suit === 1 || suit === 2 ? ' red' : '') + (suit === trump ? ' trump' : '');
  if (tag === 'button') node.type = 'button';
  node.append(el('span', rank, 'dk-r'), el('span', SUITS[suit], 'dk-s'), el('span', SUITS[suit], 'dk-big'));
  node.setAttribute('aria-label', `${rank} ${SUITS[suit]}`);
  return node;
}

// Trumps go last, then by suit and rank, so a hand reads left to right from weak to strong.
function sortedHand(hand, trump) {
  const key = (c) => (suitOf(c) === trump ? 4 : suitOf(c)) * 9 + (c % 9);
  return hand.slice().sort((a, b) => key(a) - key(b));
}

// --- Turn clock ---------------------------------------------------------------

// The ring around the avatar (or my tile) of the player on turn. `ctx.timer.remaining()` is read
// now, so the ring starts at the right point however long a repaint was held back.
function turnRing(ctx, view, id) {
  if (view.settled || view.phase === 'finished' || view.turn !== id) return null;
  const ring = el('span', '', 'dk-ring');
  const total = ctx.timer?.totalMs ?? null;
  const left = ctx.timer?.remaining() ?? null;
  if (!total || left === null) {
    ring.classList.add('static');
    return ring;
  }
  ring.style.setProperty('--dk-ring-ms', `${total}ms`);
  // A negative delay starts the animation part-way through.
  ring.style.setProperty('--dk-ring-delay', `${Math.min(0, left - total)}ms`);
  return ring;
}

// --- Animation diff ---------------------------------------------------------

function createAnim(host, view) {
  const prev = memory.get(host);
  return {
    prev: prev ?? { hand: new Set(), table: new Set(), counts: new Map() },
    next: { hand: new Set(), table: new Set(), counts: new Map() },
    // The first paint animates only the opening deal, so a reconnect does not replay the table.
    animate: prev !== undefined || (view.bout === 1 && view.previous === null && view.table.length === 0),
    opening: prev === undefined,
    count: 0,
  };
}

function nextDelay(anim) {
  return Math.min(anim.count++ * STAGGER_MS, MAX_DELAY_MS);
}

// --- Blocks -----------------------------------------------------------------

function lineText(view, ctx) {
  const { name } = ctx;
  if (view.phase === 'finished') {
    if (view.durak) return { text: t('dk.line.durak', { name: name(view.durak) }), mine: false };
    return { text: view.seats.some((s) => s.status === 'in') ? t('dk.line.over') : t('dk.line.draw'), mine: false };
  }
  if (view.settled) {
    if (view.settled === 'taken') return { text: t('dk.result.taken', { name: name(view.defender) }), mine: false };
    if (view.settled === 'cancelled') return { text: t('dk.result.cancelled'), mine: false };
    return { text: t('dk.result.beaten'), mine: false };
  }
  if (ctx.canAct && view.moves) {
    if (view.phase === 'defend') return { text: t(pickedCard(ctx) !== null ? 'dk.line.pick' : 'dk.line.defend'), mine: true };
    if (view.phase === 'throw') return { text: t('dk.line.throw', { name: name(view.defender) }), mine: true };
    return { text: t(view.table.length === 0 ? 'dk.line.lead' : 'dk.line.add'), mine: true };
  }
  if (view.turn === null) return { text: '', mine: false };
  const key = view.you === null ? 'game.watching' : 'game.turnOf';
  return { text: t(key, { names: name(view.turn) }), mine: false };
}

function roleChip(view, id) {
  if (view.defender === id) return el('span', t('dk.role.defend'), 'dk-role defend');
  if (view.attacker === id) return el('span', t('dk.role.attack'), 'dk-role attack');
  return null;
}

function statusText(view, seat) {
  if (view.durak === seat.id) return t('dk.durak');
  if (seat.status === 'out') return t('dk.status.out');
  if (seat.status === 'left') return t('dk.status.left');
  return '';
}

function playerBlock(seat, view, ctx, anim) {
  const label = ctx.name(seat.id);
  const live = seat.status === 'in';
  const block = el('div', '', 'dk-player' + (view.turn === seat.id ? ' active' : '') + (live ? '' : ' inactive'));
  const face = el('div', '', 'dk-av');
  face.append(makeAvatar(ctx, seat.id, label));
  const ring = turnRing(ctx, view, seat.id);
  if (ring) face.append(ring);

  const count = el('span', live ? String(seat.count) : '', 'dk-count');
  count.setAttribute('aria-label', t('dk.cards', { n: seat.count }));
  const before = anim.prev.counts.get(seat.id);
  if (anim.animate && before !== undefined && before !== seat.count) count.classList.add('dk-bump');
  anim.next.counts.set(seat.id, seat.count);

  const status = el('div', statusText(view, seat), 'dk-status');
  block.append(face, el('div', label, 'dk-name'), roleChip(view, seat.id) ?? el('span', '', 'dk-role none'), count, status);
  return block;
}

// Deck face down with the trump card turned sideways underneath it; once the trump card has
// been drawn, only the trump suit is left.
function stockNode(view) {
  const box = el('div', '', 'dk-stock');
  box.setAttribute('aria-label', t('dk.deck', { n: view.deckCount }));
  if (view.trumpCard !== null) {
    const trumpCard = faceNode(view.trumpCard, view.trump, 'span');
    trumpCard.classList.add('dk-trumpcard');
    box.append(trumpCard);
  }
  if (view.deckCount > 1) box.append(el('span', '', 'dk-card dk-back'));
  if (view.deckCount > 0) {
    box.append(el('span', String(view.deckCount), 'dk-deck-n'));
  } else {
    const mark = el('span', SUITS[view.trump], 'dk-trump-mark' + (view.trump === 1 || view.trump === 2 ? ' red' : ''));
    mark.setAttribute('aria-label', t('dk.trump'));
    box.append(mark);
  }
  return box;
}

function tableCard(card, view, anim, tag = 'span') {
  const node = faceNode(card, view.trump, tag);
  if (anim.animate && !anim.prev.table.has(card)) node.classList.add('dk-play');
  anim.next.table.add(card);
  return node;
}

function fieldNode(view, anim, ctx, state, moves) {
  const field = el('div', '', 'dk-field');
  const targets = state.pick === null || !moves ? [] : moves.defend.filter((d) => d.cards.includes(state.pick)).map((d) => d.target);
  view.table.forEach((pair, i) => {
    const node = el('div', '', 'dk-pair');
    const aimed = targets.includes(i);
    const attack = tableCard(pair.a, view, anim, aimed ? 'button' : 'span');
    if (aimed) {
      node.classList.add('target');
      attack.addEventListener('click', () => {
        const card = state.pick;
        state.pick = null;
        ctx.send({ type: 'defend', card, target: i });
      });
    }
    node.append(attack);
    if (pair.d !== null) {
      const defense = tableCard(pair.d, view, anim);
      defense.classList.add('def');
      node.append(defense);
    } else if (view.phase === 'defend' && !view.settled) {
      node.classList.add('open'); // a card the defender still has to answer
    }
    field.append(node);
  });
  return field;
}

function actionsNode(view, ctx, state, moves) {
  const actions = el('div', '', 'dk-actions');
  const make = (label, enabled, className, onClick) => {
    const btn = el('button', label, className);
    btn.type = 'button';
    btn.disabled = !enabled;
    btn.addEventListener('click', onClick);
    return btn;
  };
  const take = () => ctx.send({ type: 'take' });
  // The defender has one button; the others pass or play the selected cards.
  if (view.defender === view.you) {
    actions.append(make(t('dk.take'), moves !== null && moves.take, 'wide', take));
    return actions;
  }
  const play = () => {
    const cards = [...state.selected];
    state.selected.clear();
    ctx.send({ type: 'attack', cards });
  };
  actions.append(
    make(view.taking ? t('dk.passTake') : t('dk.pass'), moves !== null && moves.pass, 'tint', () => {
      state.selected.clear();
      ctx.send({ type: 'pass' });
    }),
    make(state.selected.size > 1 ? t('dk.playCount', { n: state.selected.size }) : t('dk.play'), moves !== null && state.selected.size > 0, '', play),
  );
  return actions;
}

// Whether `card` could be played together with another legal card, in which case a tap selects it.
function canGroup(attack, card) {
  if (attack.max < 2) return false;
  const others = attack.cards.filter((c) => c !== card);
  return attack.sameRank ? others.some((c) => c % 9 === card % 9) : others.length > 0;
}

function handNode(view, ctx, anim, state, moves, repaint) {
  const hand = sortedHand(view.hand ?? [], view.trump);
  const row = el('div', '', 'dk-hand');
  // A big hand (after taking a few times) would overlap into unreadable slivers, so it goes into
  // several rows that overlap vertically instead; the rank corner of every card stays visible.
  const rowCount = Math.max(1, Math.ceil(hand.length / MAX_PER_ROW));
  const perRow = Math.ceil(hand.length / rowCount) || 1;
  const rows = [];
  for (let i = 0; i < rowCount; i++) {
    const part = el('div', '', 'dk-hand-row');
    part.style.setProperty('--n', String(Math.min(perRow, hand.length - i * perRow)));
    rows.push(part);
    row.append(part);
  }
  const attack = moves?.attack ?? null;

  const tap = (card) => {
    if (attack) {
      if (state.selected.has(card)) {
        state.selected.delete(card);
        return repaint();
      }
      if (state.selected.size === 0 && !canGroup(attack, card)) return ctx.send({ type: 'attack', cards: [card] });
      // A lead takes one rank only; a new rank starts a new selection.
      const first = [...state.selected][0];
      if (state.selected.size >= attack.max || (attack.sameRank && first !== undefined && first % 9 !== card % 9)) state.selected.clear();
      state.selected.add(card);
      return repaint();
    }
    if (state.pick === card) {
      state.pick = null;
      return repaint();
    }
    const fits = (moves?.defend ?? []).filter((d) => d.cards.includes(card));
    if (fits.length === 1 && fits[0]) return ctx.send({ type: 'defend', card, target: fits[0].target });
    state.pick = card;
    return repaint();
  };

  for (const [index, card] of hand.entries()) {
    const node = faceNode(card, view.trump, 'button');
    const legal = attack ? attack.cards.includes(card) : (moves?.defend ?? []).some((d) => d.cards.includes(card));
    node.disabled = !moves || !legal;
    if (moves) node.classList.add(legal ? 'playable' : 'dim');
    if (state.selected.has(card) || state.pick === card) node.classList.add('sel');
    if (anim.animate && !anim.prev.hand.has(card)) {
      if (anim.opening) {
        node.classList.add('dk-deal');
        node.style.setProperty('--d', `${nextDelay(anim)}ms`);
      } else {
        node.classList.add('dk-in');
      }
    }
    anim.next.hand.add(card);
    node.addEventListener('click', () => tap(card));
    rows[Math.floor(index / perRow)]?.append(node);
  }
  return row;
}

// My tile: my role and how many cards I hold; the turn ring goes around it.
function meBlock(seat, view, ctx, anim, state, moves, repaint) {
  const block = el('div', '', 'dk-me');
  const tile = el('div', '', 'dk-tile' + (seat.status === 'in' ? '' : ' inactive') + (view.turn === seat.id ? ' active' : ''));
  const role = view.defender === seat.id ? t('dk.role.defend') : view.attacker === seat.id ? t('dk.role.attack') : '';
  tile.append(el('div', statusText(view, seat) || role, 'dk-tile-label'));
  const count = el('span', String(seat.count), 'dk-mycount');
  count.setAttribute('aria-label', t('dk.cards', { n: seat.count }));
  const before = anim.prev.counts.get(seat.id);
  if (anim.animate && before !== undefined && before !== seat.count) count.classList.add('dk-bump');
  anim.next.counts.set(seat.id, seat.count);
  tile.append(count);
  tile.setAttribute('aria-label', `${ctx.name(seat.id)} (${t('group.you')})`);
  const ring = turnRing(ctx, view, seat.id);
  if (ring) tile.append(ring);
  block.append(handNode(view, ctx, anim, state, moves, repaint), tile);
  return block;
}

// --- Closed bout ------------------------------------------------------------

// The table as it stood when the bout was closed, with who attacked and who defended it. Hands,
// counts and the stock in `view` are already the new ones.
function settled(view) {
  const prev = view.previous;
  const over = view.phase === 'finished'; // no roles once the match is decided
  return { ...view, settled: prev.end, table: prev.table, turn: null, moves: null, taking: false, attacker: over ? null : prev.attacker, defender: over ? null : prev.defender };
}

// --- Entry ------------------------------------------------------------------

function pickedCard(ctx) {
  return picks.get(ctx.host)?.pick ?? null;
}

function paint(host, ctx) {
  const { view } = ctx;
  const state = pickState(host);
  state.ctx = ctx;
  const moves = ctx.canAct && !view.settled ? view.moves : null;
  syncPicks(state, moves);
  const repaint = () => render(host, state.ctx);
  ctx = { ...ctx, host };
  const me = view.you === null ? undefined : view.seats.find((s) => s.id === view.you);
  const anim = createAnim(host, view);

  // The seats after me, clockwise; a spectator sees them all in table order.
  const at = me ? view.seats.indexOf(me) : -1;
  const others = me ? [...view.seats.slice(at + 1), ...view.seats.slice(0, at)] : view.seats;

  const nodes = [];
  const line = lineText(view, ctx);
  nodes.push(el('div', line.text, 'dk-line' + (line.mine ? ' mine' : '')));

  const players = el('div', '', 'dk-players');
  for (const seat of others) players.append(playerBlock(seat, view, ctx, anim));
  nodes.push(players);

  const center = el('div', '', 'dk-center');
  center.append(stockNode(view), fieldNode(view, anim, ctx, state, moves));
  if (view.discardCount > 0) center.append(el('div', t('dk.discard', { n: view.discardCount }), 'dk-discard muted small'));
  nodes.push(center);

  if (me && me.status === 'in' && view.phase !== 'finished') nodes.push(actionsNode(view, ctx, state, moves));
  if (me) nodes.push(meBlock(me, view, ctx, anim, state, moves, repaint));

  memory.set(host, anim.next);
  // The host is shared by every game and never reset by the platform, so drop classes left by another game.
  host.className = 'board dk-table';
  host.replaceChildren(...nodes);

  // Time the cards need to land; the pause before the next bout starts after that.
  return anim.animate && anim.count > 0 ? Math.min(anim.count * STAGGER_MS, MAX_DELAY_MS) + CARD_ANIM_MS : CARD_ANIM_MS;
}

export function render(host, ctx) {
  const { view } = ctx;
  let table = tables.get(host);

  // The bout number went back, or a finished match was followed by a live one: a new match is
  // using this host.
  if (table && (view.bout < table.bout || (table.finished && view.phase !== 'finished'))) {
    clearTimeout(table.timer);
    memory.delete(host);
    table = undefined;
  }
  if (!table) {
    table = { bout: view.bout, finished: false, timer: 0, latest: null };
    tables.set(host, table);
  }

  // Frozen on the closed table: remember the newest view, it is painted when the pause ends.
  if (table.latest) {
    table.latest = ctx;
    return;
  }

  table.finished = view.phase === 'finished';

  // The match is over: show the table of the last bout (a forfeit has none to show).
  if (view.phase === 'finished') {
    table.bout = view.bout;
    paint(host, view.previous !== null && view.previous.bout === view.bout ? { ...ctx, view: settled(view), canAct: false } : ctx);
    return;
  }

  if (view.previous !== null && view.bout > table.bout) {
    // `view` is already the next bout; show the one that just closed first.
    const animMs = paint(host, { ...ctx, view: settled(view), canAct: false });
    table.latest = ctx;
    table.timer = setTimeout(() => {
      const latest = table.latest;
      table.latest = null;
      table.bout = latest.view.bout;
      table.finished = latest.view.phase === 'finished';
      render(host, latest);
    }, animMs + REVEAL_PAUSE_MS);
    return;
  }

  table.bout = view.bout;
  paint(host, ctx);
}
