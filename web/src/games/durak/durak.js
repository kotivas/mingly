// Durak table. Game modules export `render(host, ctx)`. Markup: durak.html.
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
// several, the open cards light up and a second tap picks the one to beat. In the transfer variant
// a card of the attack rank can also be passed on: if it cannot beat anything a tap transfers it,
// otherwise the card is picked and a "Transfer" button appears next to the open cards.
//
// The host is rebuilt on every paint, so animations are driven by a diff: the cards seen in the
// previous paint are remembered per host and only new ones get an animation class.

import html from './durak.html?raw';
import { parts, refs } from '../../lib/dom.js';
import { t } from '../../lib/i18n.js';

const make = parts(html);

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
  const usable = (card) => (moves?.defend ?? []).some((d) => d.cards.includes(card)) || (moves?.transfer ?? []).includes(card);
  if (state.pick !== null && !usable(state.pick)) state.pick = null;
}

// --- Cards ------------------------------------------------------------------

const suitOf = (card) => Math.floor(card / 9);

function faceNode(card, trump, tag) {
  const suit = suitOf(card);
  const rank = RANKS[card % 9];
  const node = make(tag === 'button' ? 'card-button' : 'card-span');
  const r = refs(node);
  r.rank.textContent = rank;
  r.suit.textContent = SUITS[suit];
  r.big.textContent = SUITS[suit];
  if (suit === 1 || suit === 2) node.classList.add('red');
  if (suit === trump) node.classList.add('trump');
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
  if (view.settled || view.phase === 'finished' || !view.active.includes(id)) return null;
  const ring = make('ring');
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
    if (view.moves.defend.length > 0 || (view.moves.transfer ?? []).length > 0) return { text: t(pickedCard(ctx) !== null ? 'dk.line.pick' : 'dk.line.defend'), mine: true };
    if (view.phase === 'lead') return { text: t('dk.line.lead'), mine: true };
    if (view.taking) return { text: t('dk.line.throw', { name: name(view.defender) }), mine: true };
    return { text: t('dk.line.add'), mine: true };
  }
  if (view.active.length === 0) return { text: '', mine: false };
  // Several players can be active at once: say whom the table is waiting for.
  return { text: t('dk.line.waiting', { names: view.active.map((id) => name(id)).join(', ') }), mine: false };
}

/** Fill a `.dk-role` chip: attack, defend, or `none` (empty) for a player without a role. */
function fillRole(chip, view, id) {
  if (view.defender === id) {
    chip.classList.add('defend');
    chip.textContent = t('dk.role.defend');
  } else if (view.attacker === id) {
    chip.classList.add('attack');
    chip.textContent = t('dk.role.attack');
  } else {
    chip.classList.add('none');
  }
}

function statusText(view, seat) {
  if (view.durak === seat.id) return t('dk.durak');
  if (seat.status === 'out') return t('dk.status.out');
  if (seat.status === 'left') return t('dk.status.left');
  if (seat.passed) return t('dk.passed');
  return '';
}

function playerBlock(seat, view, ctx, anim) {
  const live = seat.status === 'in';
  const block = make('player');
  const r = refs(block);
  if (view.active.includes(seat.id)) block.classList.add('active');
  if (!live) block.classList.add('inactive');
  r.avatar.replaceWith(ctx.avatar(seat.id));
  const ring = turnRing(ctx, view, seat.id);
  if (ring) r.face.append(ring);

  r.name.textContent = ctx.name(seat.id);
  fillRole(r.role, view, seat.id);
  r.count.textContent = live ? String(seat.count) : '';
  r.count.setAttribute('aria-label', t('dk.cards', { n: seat.count }));
  const before = anim.prev.counts.get(seat.id);
  if (anim.animate && before !== undefined && before !== seat.count) r.count.classList.add('dk-bump');
  anim.next.counts.set(seat.id, seat.count);
  r.status.textContent = statusText(view, seat);
  return block;
}

// Deck face down with the trump card turned sideways underneath it; once the trump card has
// been drawn, only the trump suit is left.
function stockNode(view) {
  const box = make('stock');
  const r = refs(box);
  box.setAttribute('aria-label', t('dk.deck', { n: view.deckCount }));
  if (view.trumpCard !== null) {
    const trumpCard = faceNode(view.trumpCard, view.trump, 'span');
    trumpCard.classList.add('dk-trumpcard');
    r.trumpCard.replaceWith(trumpCard);
  } else {
    r.trumpCard.remove();
  }
  if (view.deckCount <= 1) r.back.remove();
  if (view.deckCount > 0) {
    r.deckN.textContent = String(view.deckCount);
    r.mark.remove();
  } else {
    r.deckN.remove();
    r.mark.textContent = SUITS[view.trump];
    if (view.trump === 1 || view.trump === 2) r.mark.classList.add('red');
    r.mark.setAttribute('aria-label', t('dk.trump'));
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
  const field = make('field');
  const targets = state.pick === null || !moves ? [] : moves.defend.filter((d) => d.cards.includes(state.pick)).map((d) => d.target);
  view.table.forEach((pair, i) => {
    const node = make('pair');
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
    } else if (view.phase === 'fight' && !view.taking && !view.settled) {
      node.classList.add('open'); // a card the defender still has to answer
    }
    field.append(node);
  });
  return field;
}

function actionsNode(view, ctx, state, moves) {
  const actions = make('actions');
  const add = (label, enabled, className, onClick) => {
    const btn = make('action');
    btn.textContent = label;
    if (className) btn.className = className;
    btn.disabled = !enabled;
    btn.addEventListener('click', onClick);
    actions.append(btn);
  };
  const take = () => ctx.send({ type: 'take' });
  // The defender has one button; the others pass or play the selected cards.
  if (view.defender === view.you) {
    const transfer = moves !== null && state.pick !== null && (moves.transfer ?? []).includes(state.pick);
    if (transfer) {
      add(t('dk.transfer'), true, 'tint', () => {
        const card = state.pick;
        state.pick = null;
        ctx.send({ type: 'transfer', card });
      });
    }
    add(t('dk.take'), moves !== null && moves.take, transfer ? '' : 'wide', take);
    return actions;
  }
  const play = () => {
    const cards = [...state.selected];
    state.selected.clear();
    ctx.send({ type: 'attack', cards });
  };
  add(view.taking ? t('dk.passTake') : t('dk.pass'), moves !== null && moves.pass, 'tint', () => {
    state.selected.clear();
    ctx.send({ type: 'pass' });
  });
  add(state.selected.size > 1 ? t('dk.playCount', { n: state.selected.size }) : t('dk.play'), moves !== null && state.selected.size > 0, '', play);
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
  const row = make('hand');
  // A big hand (after taking a few times) would overlap into unreadable slivers, so it goes into
  // several rows that overlap vertically instead; the rank corner of every card stays visible.
  const rowCount = Math.max(1, Math.ceil(hand.length / MAX_PER_ROW));
  const perRow = Math.ceil(hand.length / rowCount) || 1;
  const rows = [];
  for (let i = 0; i < rowCount; i++) {
    const part = make('hand-row');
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
    const canTransfer = (moves?.transfer ?? []).includes(card);
    if (fits.length === 0 && canTransfer) return ctx.send({ type: 'transfer', card });
    if (fits.length === 1 && fits[0] && !canTransfer) return ctx.send({ type: 'defend', card, target: fits[0].target });
    state.pick = card;
    return repaint();
  };

  for (const [index, card] of hand.entries()) {
    const node = faceNode(card, view.trump, 'button');
    const legal = attack
      ? attack.cards.includes(card)
      : (moves?.defend ?? []).some((d) => d.cards.includes(card)) || (moves?.transfer ?? []).includes(card);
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
  const block = make('me');
  const r = refs(block);
  if (seat.status !== 'in') r.tile.classList.add('inactive');
  if (view.active.includes(seat.id)) r.tile.classList.add('active');
  const role = view.defender === seat.id ? t('dk.role.defend') : view.attacker === seat.id ? t('dk.role.attack') : '';
  r.label.textContent = statusText(view, seat) || role;
  r.count.textContent = String(seat.count);
  r.count.setAttribute('aria-label', t('dk.cards', { n: seat.count }));
  const before = anim.prev.counts.get(seat.id);
  if (anim.animate && before !== undefined && before !== seat.count) r.count.classList.add('dk-bump');
  anim.next.counts.set(seat.id, seat.count);
  r.tile.setAttribute('aria-label', `${ctx.name(seat.id)} (${t('group.you')})`);
  const ring = turnRing(ctx, view, seat.id);
  if (ring) r.tile.append(ring);
  r.hand.replaceWith(handNode(view, ctx, anim, state, moves, repaint));
  return block;
}

// --- Closed bout ------------------------------------------------------------

// The table as it stood when the bout was closed, with who attacked and who defended it. Hands,
// counts and the stock in `view` are already the new ones.
function settled(view) {
  const prev = view.previous;
  const over = view.phase === 'finished'; // no roles once the match is decided
  return { ...view, settled: prev.end, table: prev.table, active: [], moves: null, taking: false, attacker: over ? null : prev.attacker, defender: over ? null : prev.defender };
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
  const lineNode = make('line');
  lineNode.textContent = line.text;
  if (line.mine) lineNode.classList.add('mine');
  nodes.push(lineNode);

  const players = make('players');
  for (const seat of others) players.append(playerBlock(seat, view, ctx, anim));
  nodes.push(players);

  const center = make('center');
  const c = refs(center);
  c.stock.replaceWith(stockNode(view));
  c.field.replaceWith(fieldNode(view, anim, ctx, state, moves));
  if (view.discardCount > 0) c.discard.textContent = t('dk.discard', { n: view.discardCount });
  else c.discard.remove();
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
