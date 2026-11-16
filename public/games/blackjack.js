// Blackjack table. Game modules export `render(host, ctx)`.
// ctx: { view, canAct, send(action), name(id), avatar(id), timer: { totalMs, remaining() } }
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

/** app.js waits this long after the match ends before it shows the result screen. The player can
 *  hide that screen and look at the table, so it does not wait for the last reveal. */
export const resultDelayMs = 600;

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

// --- Turn clock ---------------------------------------------------------------

// The ring around the avatar (or my tile) of the player on turn. `ctx.timer.remaining()` is read
// now, so the ring starts at the right point however long a repaint was held back; the CSS
// animation then runs on its own until the next paint.
function turnRing(ctx, seat, view) {
  if (view.phase !== 'playing' || view.turn !== seat.id) return null;
  const ring = el('span', '', 'bj-ring');
  const total = ctx.timer?.totalMs ?? null;
  const left = ctx.timer?.remaining() ?? null;
  if (!total || left === null) {
    ring.classList.add('static');
    return ring;
  }
  ring.style.setProperty('--ring-ms', `${total}ms`);
  // A negative delay starts the animation part-way through.
  ring.style.setProperty('--ring-delay', `${Math.min(0, left - total)}ms`);
  return ring;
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

// Under a seat: the live status (bust, blackjack, ...) and, for my own tile, the change in chips
// in the last round, +10 / -10, which stays for the whole next round. Other players get the
// settle animation instead. No text for "your turn" or "stand": the blinking ring says who acts.
function statusNode(seat, view, className, withDelta) {
  const node = el('div', '', className);
  const status = STATUS_KEY[seat.status] ? t(STATUS_KEY[seat.status]) : '';
  if (status) node.append(el('span', status));
  const last = view.previous?.seats.find((s) => s.id === seat.id);
  if (withDelta && last) node.append(el('span', signed(last.delta), last.delta > 0 ? 'bj-delta pos' : last.delta < 0 ? 'bj-delta neg' : 'bj-delta'));
  return node;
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

// What the settle animation of a seat needs, or null when it is not played: only when the settled
// table is painted for the first time and the seat won or lost chips.
function seatSettle(seat, view, anim) {
  const betKey = `bet|${seat.id}`;
  const stake = anim.prev.get(betKey);
  // Remember the stake of the round in play; the settled table keeps it until the next round.
  const known = seat.bet > 0 ? seat.bet : stake;
  if (known !== undefined) anim.next.set(betKey, known);

  if (!view.settled || !anim.animate) return null;
  const last = view.previous?.seats.find((s) => s.id === seat.id);
  if (!last || last.delta === 0) return null;
  const key = `settle|${anim.round}|${seat.id}`;
  const seen = anim.prev.has(key);
  anim.next.set(key, '1');
  if (seen) return null;
  return { from: seat.chips - last.delta, to: seat.chips, delta: last.delta, stake: stake ?? Math.abs(last.delta) };
}

function playerBlock(seat, view, ctx, anim, jobs) {
  const label = ctx.name(seat.id);
  const block = el('div', '', seatClasses('bj-player', seat, view));
  const settle = seatSettle(seat, view, anim);
  const money = el('div', '', 'bj-money');
  // Until the animation runs the seat still shows the old chips and the stake.
  const chips = el('span', String(settle ? settle.from : seat.chips), 'bj-chips');
  const bet = settle ? el('span', String(settle.stake), 'bj-bet') : betBadge(seat, view);
  money.append(chips, bet);
  if (settle) jobs.push({ chips, bet, ...settle });
  const face = el('div', '', 'bj-av');
  face.append(makeAvatar(ctx, seat.id, label));
  const ring = turnRing(ctx, seat, view);
  if (ring) face.append(ring);
  block.append(face, el('div', label, 'bj-name'), money, statusNode(seat, view, 'bj-status', false));
  return block;
}

// The stake turns into the signed result, slides into the chips and the chips roll to the new
// value, tinted green or red for a moment.
function rollNumber(node, from, to, ms) {
  const start = performance.now();
  const frame = (now) => {
    const k = Math.min(1, (now - start) / ms);
    node.textContent = String(Math.round(from + (to - from) * (1 - (1 - k) ** 3)));
    if (k < 1 && node.isConnected) requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

function runSettle({ chips, bet, from, to, delta }) {
  if (!chips.isConnected) return;
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduce) {
    chips.textContent = String(to);
    bet.remove();
    return;
  }

  const tint = delta > 0 ? 'var(--ready)' : 'var(--danger)';
  bet.textContent = signed(delta);
  bet.classList.add(delta > 0 ? 'pos' : 'neg');
  bet.animate([{ transform: 'scale(0.9)' }, { transform: 'scale(1.16)', offset: 0.6 }, { transform: 'scale(1)' }], {
    duration: 300,
    easing: 'cubic-bezier(0.32, 1.28, 0.5, 1)',
  });

  const a = bet.getBoundingClientRect();
  const b = chips.getBoundingClientRect();
  const dx = b.left + b.width / 2 - (a.left + a.width / 2);
  const dy = b.top + b.height / 2 - (a.top + a.height / 2);
  const FLY_DELAY = 340;
  const FLY_MS = 460;
  bet.animate(
    [
      { transform: 'translate(0, 0) scale(1)', opacity: 1, filter: 'blur(0px)' },
      { transform: `translate(${dx}px, ${dy}px) scale(0.55)`, opacity: 0, filter: 'blur(3px)' },
    ],
    { duration: FLY_MS, delay: FLY_DELAY, easing: 'cubic-bezier(0.5, 0, 0.2, 1)', fill: 'forwards' },
  );

  // The chips react as the stake lands in them.
  setTimeout(() => {
    if (!chips.isConnected) return;
    rollNumber(chips, from, to, 650);
    chips.animate(
      [
        { color: tint, transform: 'scale(1.16)', offset: 0 },
        { color: tint, transform: 'scale(1.08)', offset: 0.55 },
        { transform: 'scale(1)', offset: 1 },
      ],
      { duration: 900, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' },
    );
  }, FLY_DELAY + FLY_MS - 120);
}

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
  tile.append(statusNode(seat, view, 'bj-tile-label', true));
  if (seat.total !== null) {
    const level = seat.total > 21 ? ' bust' : seat.total === 21 ? ' top' : '';
    tile.append(totalNode(seat.total, 'me', `bj-mytotal${level}`, anim));
  }
  const money = el('div', '', 'bj-money');
  money.append(el('span', String(seat.chips), 'bj-tile-chips'), betBadge(seat, view));
  tile.append(money);
  tile.setAttribute('aria-label', `${label} (${t('group.you')})`);
  const ring = turnRing(ctx, seat, view);
  if (ring) tile.append(ring);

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
// final hand. Chips in `view` are already paid out.
function settled(view, round) {
  const prev = view.previous;
  const byId = new Map(prev.seats.map((s) => [s.id, s]));
  return {
    ...view,
    settled: true,
    round,
    turn: null,
    dealer: prev.dealer,
    dealerTotal: prev.dealerTotal,
    seats: view.seats.map((s) => {
      const p = byId.get(s.id);
      return p
        ? { ...s, bet: 0, hand: p.hand, total: p.total, status: p.result === 'blackjack' ? 'blackjack' : p.total > 21 ? 'bust' : 'stood' }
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
  const jobs = [];

  const nodes = [];
  nodes.push(el('div', t('bj.round', { n: view.round, total: view.totalRounds }), 'muted small center'));

  const players = el('div', '', 'bj-players');
  for (const seat of others) players.append(playerBlock(seat, view, ctx, anim, jobs));
  nodes.push(players);

  nodes.push(dealerBlock(view, anim));
  if (view.phase === 'playing' && me !== undefined) nodes.push(actionsBlock(me, canAct, send));
  if (me !== undefined) nodes.push(meBlock(me, view, ctx, anim));

  memory.set(host, anim.next);
  host.classList.add('bj-table');
  host.replaceChildren(...nodes);

  // Time the dealer's cards need to finish flipping and dealing; the chips settle after that.
  const ms = anim.animate && anim.count > 0 ? Math.min(anim.count * STAGGER_MS, MAX_DELAY_MS) + CARD_ANIM_MS : 0;
  if (jobs.length > 0) setTimeout(() => jobs.forEach(runSettle), ms + 150);
  return ms;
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