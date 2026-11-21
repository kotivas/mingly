// Blackjack table. Game modules export `render(host, ctx)`. Markup: blackjack.html.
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

import html from './blackjack.html?raw';
import { parts, refs, reduceMotion, SPRING, EASE_OUT } from '../../lib/dom.js';
import { t } from '../../lib/i18n.js';

const make = parts(html);

const SUITS = ['♠', '♥', '♦', '♣'];
const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];

const STATUS_KEY = {
  bust: 'bj.bust',
  blackjack: 'bj.blackjack',
  out: 'bj.out',
  left: 'bj.left',
};

/** screens/match.js waits this long after the match ends before it shows the result screen. The player can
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

function signed(n) {
  return n > 0 ? `+${n}` : String(n);
}

// --- Turn clock ---------------------------------------------------------------

// The ring around the avatar (or my tile) of the player on turn. `ctx.timer.remaining()` is read
// now, so the ring starts at the right point however long a repaint was held back; the CSS
// animation then runs on its own until the next paint.
function turnRing(ctx, seat, view) {
  if (view.phase !== 'playing' || view.turn !== seat.id) return null;
  const ring = make('ring');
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
    node = make('card-back');
  } else {
    const suit = Math.floor(card / 13) % 4;
    const rank = RANKS[card % 13];
    node = make('card');
    const r = refs(node);
    r.rank.textContent = rank;
    r.suit.textContent = SUITS[suit];
    if (suit === 1 || suit === 2) node.classList.add('red');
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
  const row = make('hand');
  row.style.setProperty('--overlap', overlap(cards.length));
  if (cards.length === 0) row.append(make('card-empty'));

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

// A total that pops when its value changes. `template` is 'dealer-total' or 'my-total'.
function totalNode(value, key, template, anim) {
  const text = String(value);
  const slot = `t|${key}`;
  const node = make(template);
  node.textContent = text;
  if (anim.animate && anim.prev.has(slot) && anim.prev.get(slot) !== text) node.classList.add('pop');
  anim.next.set(slot, text);
  return node;
}

// --- Blocks -----------------------------------------------------------------

// Under a seat: the live status (bust, blackjack, ...) and, for my own tile, the change in chips
// in the last round, +10 / -10, which stays for the whole next round. Other players get the
// settle animation instead. No text for "your turn" or "stand": the blinking ring says who acts.
function fillStatus(node, seat, view, withDelta) {
  const status = STATUS_KEY[seat.status] ? t(STATUS_KEY[seat.status]) : '';
  if (status) {
    const text = make('status-text');
    text.textContent = status;
    node.append(text);
  }
  const last = view.previous?.seats.find((s) => s.id === seat.id);
  if (withDelta && last) {
    const delta = make('delta');
    delta.textContent = signed(last.delta);
    if (last.delta > 0) delta.classList.add('pos');
    else if (last.delta < 0) delta.classList.add('neg');
    node.append(delta);
  }
}

// Once the match is over the stake is already settled into the chips.
const betText = (seat, view) => (view.phase === 'playing' && seat.bet > 0 ? String(seat.bet) : '');

/** The `active` and `inactive` marks of a seat's block or tile. */
function markSeat(node, seat, view) {
  if (view.turn === seat.id) node.classList.add('active');
  if (seat.status === 'left' || seat.status === 'out') node.classList.add('inactive');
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
  const block = make('player');
  const r = refs(block);
  markSeat(block, seat, view);
  const settle = seatSettle(seat, view, anim);
  // Until the animation runs the seat still shows the old chips and the stake.
  r.chips.textContent = String(settle ? settle.from : seat.chips);
  r.bet.textContent = settle ? String(settle.stake) : betText(seat, view);
  if (settle) jobs.push({ chips: r.chips, bet: r.bet, ...settle });
  r.avatar.replaceWith(ctx.avatar(seat.id));
  const ring = turnRing(ctx, seat, view);
  if (ring) r.face.append(ring);
  r.name.textContent = ctx.name(seat.id);
  fillStatus(r.status, seat, view, false);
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
  if (reduceMotion()) {
    chips.textContent = String(to);
    bet.remove();
    return;
  }

  const tint = delta > 0 ? 'var(--ready)' : 'var(--danger)';
  bet.textContent = signed(delta);
  bet.classList.add(delta > 0 ? 'pos' : 'neg');
  bet.animate([{ transform: 'scale(0.9)' }, { transform: 'scale(1.16)', offset: 0.6 }, { transform: 'scale(1)' }], {
    duration: 300,
    easing: SPRING,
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
      { duration: 900, easing: EASE_OUT },
    );
  }, FLY_DELAY + FLY_MS - 120);
}

function dealerBlock(view, anim) {
  const block = make('dealer');
  const r = refs(block);
  block.setAttribute('aria-label', t('bj.dealer'));
  r.hand.replaceWith(handNode(view.dealer, 'dealer', anim));
  r.total.replaceWith(totalNode(view.dealerTotal === null ? 0 : view.dealerTotal, 'dealer', 'dealer-total', anim));
  return block;
}

// My tile: the hand value is the biggest number on it (green on 21, red on bust).
function meBlock(seat, view, ctx, anim) {
  const block = make('me');
  const r = refs(block);
  markSeat(r.tile, seat, view);
  fillStatus(r.status, seat, view, true);
  if (seat.total !== null) {
    const total = totalNode(seat.total, 'me', 'my-total', anim);
    if (seat.total > 21) total.classList.add('bust');
    else if (seat.total === 21) total.classList.add('top');
    r.total.replaceWith(total);
  } else {
    r.total.remove();
  }
  r.chips.textContent = String(seat.chips);
  r.bet.textContent = betText(seat, view);
  r.tile.setAttribute('aria-label', `${ctx.name(seat.id)} (${t('group.you')})`);
  const ring = turnRing(ctx, seat, view);
  if (ring) r.tile.append(ring);
  r.hand.replaceWith(handNode(seat.hand, seat.id, anim));
  return block;
}

function actionsBlock(me, canAct, send) {
  const actions = make('actions');
  const r = refs(actions);
  const canDouble = me !== undefined && me.hand.length === 2 && me.chips >= me.bet * 2;
  for (const [action, enabled] of [['hit', true], ['stand', true], ['double', canDouble]]) {
    r[action].disabled = !canAct || !enabled;
    r[action].addEventListener('click', () => send({ type: action }));
  }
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
  const round = make('round');
  round.textContent = t('bj.round', { n: view.round, total: view.totalRounds });
  nodes.push(round);

  const players = make('players');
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