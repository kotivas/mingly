// Blackjack table. Game modules export `render(host, ctx)`.
// ctx: { view, canAct, send(action), name(id), avatar(id) }
//
// Layout (top to bottom): other players (no cards), dealer, actions, my hand + my tile.
// Only the viewer's own cards are shown; the dealer's cards are public.
//
// The server deals the next round in the same step that settles the previous one, so the
// client holds the settled table (taken from `view.previous`) for a few seconds before it
// shows the new round. While held, newer views are kept and painted afterwards.
//
// The host is rebuilt on every paint, so animations are driven by a diff: each card slot and
// total is remembered per host, and only what is new or changed gets an animation class.

import { t } from '../i18n.js';

const SUITS = ['♠', '♥', '♦', '♣'];
const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];

const STATUS_KEY = {
  bust: 'bj.bust',
  blackjack: 'bj.blackjack',
  out: 'bj.out',
  left: 'bj.left',
};

const RESULT_KEY = { win: 'bj.win', lose: 'bj.lose', push: 'bj.push', blackjack: 'bj.resultBlackjack' };

/** app.js waits this long after the match ends before it shows the win screen, so the last
 *  dealer reveal and the pause after it are seen first. */
export const resultDelayMs = 4000;

/** How long the settled table stays on screen after the dealer's cards are shown. */
const REVEAL_PAUSE_MS = 3000;
const STAGGER_MS = 80;
const MAX_DELAY_MS = 640;
const CARD_ANIM_MS = 400;

/** host -> Map(slot -> value) from the previous paint. */
const memory = new WeakMap();
/** host -> { round, timer, latest } */
const tables = new WeakMap();

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined && text !== '') node.textContent = text;
  if (className) node.className = className;
  return node;
}

function signed(n) {
  return n > 0 ? `+${n}` : String(n);
}

// Real avatar from the platform (photo with initial fallback, same as the lobby list).
// `ctx.avatar(id)` is provided by app.js; the fallback only keeps the module usable on its own.
function makeAvatar(ctx, id, label) {
  if (typeof ctx.avatar === 'function') return ctx.avatar(id);
  const node = el('span', (label || '?').trim().charAt(0).toUpperCase(), 'av');
  node.setAttribute('aria-hidden', 'true');
  return node;
}

// --- Animation diff ---------------------------------------------------------

function createAnim(host, view) {
  const prev = memory.get(host);
  return {
    prev: prev ?? new Map(),
    next: new Map(),
    // The very first paint animates only the opening deal, so a reconnect does not replay the table.
    animate: prev !== undefined || view.previous === null,
    round: view.round,
    count: 0,
  };
}

function nextDelay(anim) {
  return Math.min(anim.count++ * STAGGER_MS, MAX_DELAY_MS);
}

// A hidden card is null. `fx` is { kind: 'deal' | 'flip', delay } or null.
function cardNode(card, fx) {
  let node;
  if (card === null) {
    node = el('span', '', 'bj-card back');
  } else {
    const suit = Math.floor(card / 13) % 4;
    const rank = RANKS[card % 13];
    node = el('span', '', suit === 1 || suit === 2 ? 'bj-card red' : 'bj-card');
    node.append(el('span', rank, 'rank'), el('span', SUITS[suit], 'suit'));
    node.setAttribute('aria-label', `${rank} ${SUITS[suit]}`);
  }
  if (fx) {
    node.classList.add(fx.kind);
    node.style.setProperty('--d', `${fx.delay}ms`);
  }
  return node;
}

// Cards overlap more the more of them there are, so a long hand still fits.
function overlap(n) {
  if (n <= 2) return '0.2';
  if (n === 3) return '0.4';
  if (n === 4) return '0.5';
  if (n === 5) return '0.65';
  return '0.72';
}

function handNode(cards, owner, anim) {
  const row = el('div', '', 'bj-hand');
  row.style.setProperty('--overlap', overlap(cards.length));
  if (cards.length === 0) row.append(el('span', '', 'bj-card empty'));

  cards.forEach((card, i) => {
    const slot = `${anim.round}|${owner}|${i}`;
    const value = card === null ? 'x' : String(card);
    const before = anim.prev.get(slot);
    anim.next.set(slot, value);

    let fx = null;
    if (anim.animate) {
      if (before === undefined) fx = { kind: 'deal', delay: nextDelay(anim) };
      else if (before === 'x' && value !== 'x') fx = { kind: 'flip', delay: nextDelay(anim) };
    }
    row.append(cardNode(card, fx));
  });
  return row;
}

// A total that pops when its value changes.
function totalNode(value, key, className, anim) {
  const text = String(value);
  const slot = `t|${key}`;
  const node = el('span', text, className);
  if (anim.animate && anim.prev.has(slot) && anim.prev.get(slot) !== text) node.classList.add('pop');
  anim.next.set(slot, text);
  return node;
}

// --- Blocks -----------------------------------------------------------------

// Round result (shown while the settled table is on screen) wins over the live status.
// No text for "your turn" or "stand": the blinking avatar already says who acts.
function statusText(seat) {
  if (seat.result) return `${t(RESULT_KEY[seat.result])} ${signed(seat.delta)}`;
  return STATUS_KEY[seat.status] ? t(STATUS_KEY[seat.status]) : '';
}

// Once the match is over the stake is already settled into the chips.
function betBadge(seat, view) {
  return el('span', view.phase === 'playing' && seat.bet > 0 ? String(seat.bet) : '', 'bj-bet');
}

function seatClasses(base, seat, view) {
  const classes = [base];
  if (view.turn === seat.id) classes.push('active');
  if (seat.status === 'left' || seat.status === 'out') classes.push('inactive');
  return classes.join(' ');
}

function playerBlock(seat, view, ctx) {
  const label = ctx.name(seat.id);
  const block = el('div', '', seatClasses('bj-player', seat, view));
  const money = el('div', '', 'bj-money');
  money.append(el('span', String(seat.chips), 'bj-chips'), betBadge(seat, view));
  block.append(makeAvatar(ctx, seat.id, label), el('div', label, 'bj-name'), money, el('div', statusText(seat), 'bj-status'));
  return block;
}

// The dealer is just cards and a total, like the reference; no label, no panel.
function dealerBlock(view, anim) {
  const block = el('div', '', 'bj-dealer');
  block.setAttribute('aria-label', t('bj.dealer'));
  block.append(
    handNode(view.dealer, 'dealer', anim),
    totalNode(view.dealerTotal === null ? 0 : view.dealerTotal, 'dealer', 'bj-total', anim),
  );
  return block;
}

// My tile: the hand value is the biggest number on it (green on 21, red on bust).
function meBlock(seat, view, ctx, anim) {
  const label = ctx.name(seat.id);
  const block = el('div', '', 'bj-me');

  const tile = el('div', '', seatClasses('bj-tile', seat, view));
  tile.append(el('div', statusText(seat), 'bj-tile-label'));
  if (seat.total !== null) {
    const level = seat.total > 21 ? ' bust' : seat.total === 21 ? ' top' : '';
    tile.append(totalNode(seat.total, 'me', `bj-mytotal${level}`, anim));
  }
  const money = el('div', '', 'bj-money');
  money.append(makeAvatar(ctx, seat.id, label), el('span', String(seat.chips), 'bj-tile-chips'), betBadge(seat, view));
  tile.append(money);
  tile.setAttribute('aria-label', `${label} (${t('group.you')})`);

  block.append(handNode(seat.hand, seat.id, anim), tile);
  return block;
}

function actionsBlock(me, canAct, send) {
  const actions = el('div', '', 'bj-actions');
  const make = (label, action, enabled, className) => {
    const btn = el('button', label, className);
    btn.type = 'button';
    btn.disabled = !canAct || !enabled;
    btn.addEventListener('click', () => send({ type: action }));
    return btn;
  };
  const canDouble = me !== undefined && me.hand.length === 2 && me.chips >= me.bet * 2;
  actions.append(
    make(t('bj.hit'), 'hit', true, ''),
    make(t('bj.stand'), 'stand', true, 'tint'),
    make(t('bj.double'), 'double', canDouble, 'tint'),
  );
  return actions;
}

// --- Settled table ------------------------------------------------------------

// The table as it stood when the last round was settled: dealer's full hand, every seat's
// final hand and its result. Chips in `view` are already paid out.
function settled(view, round) {
  const prev = view.previous;
  const byId = new Map(prev.seats.map((s) => [s.id, s]));
  return {
    ...view,
    round,
    turn: null,
    dealer: prev.dealer,
    dealerTotal: prev.dealerTotal,
    seats: view.seats.map((s) => {
      const p = byId.get(s.id);
      return p
        ? { ...s, bet: 0, hand: p.hand, total: p.total, result: p.result, delta: p.delta }
        : { ...s, bet: 0, hand: [], total: null };
    }),
  };
}

// --- Entry ------------------------------------------------------------------

function paint(host, ctx) {
  const { view, canAct, send } = ctx;
  const me = view.you === null ? undefined : view.seats.find((s) => s.id === view.you);
  const others = view.seats.filter((s) => s !== me);
  const anim = createAnim(host, view);

  const nodes = [];
  nodes.push(el('div', t('bj.round', { n: view.round, total: view.totalRounds }), 'muted small center'));

  const players = el('div', '', 'bj-players');
  for (const seat of others) players.append(playerBlock(seat, view, ctx));
  nodes.push(players);

  nodes.push(dealerBlock(view, anim));
  if (view.phase === 'playing' && me !== undefined) nodes.push(actionsBlock(me, canAct, send));
  if (me !== undefined) nodes.push(meBlock(me, view, ctx, anim));

  memory.set(host, anim.next);
  host.classList.add('bj-table');
  host.replaceChildren(...nodes);

// Time the dealer's cards need to finish flipping and dealing.
  return anim.animate && anim.count > 0 ? Math.min(anim.count * STAGGER_MS, MAX_DELAY_MS) + CARD_ANIM_MS : 0;
}

export function render(host, ctx) {
  const { view } = ctx;
  let table = tables.get(host);

  // The round number went back: a new match is using this host.
  if (table && view.round < table.round) {
    clearTimeout(table.timer);
    memory.delete(host);
    table = undefined;
  }
  if (!table) {
    table = { round: view.round, timer: 0, latest: null };
    tables.set(host, table);
  }

  // Frozen on the settled table: remember the newest view, it is painted when the pause ends.
  if (table.latest) {
    table.latest = ctx;
    return;
  }

  const advanced = view.phase === 'playing' && view.previous !== null && view.round > table.round;
  if (advanced) {
    // `view` is already the next round; show the one that just ended first.
    const animMs = paint(host, { ...ctx, view: settled(view, view.round - 1), canAct: false });
    table.latest = ctx;
    table.timer = setTimeout(() => {
      const latest = table.latest;
      table.latest = null;
      table.round = latest.view.round;
      paint(host, latest);
    }, animMs + REVEAL_PAUSE_MS);
    return;
  }

  table.round = view.round;
  // The last round: the match is over, the dealer's hand is final.
  paint(host, view.phase === 'finished' && view.previous !== null ? { ...ctx, view: settled(view, view.round) } : ctx);
}