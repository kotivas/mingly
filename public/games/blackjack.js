// Blackjack table. Game modules export `render(host, ctx)`.
// ctx: { view, canAct, send(action), name(id) }
//
// Layout (top to bottom): other players, dealer, last round, actions, my hand + my tile.
//
// The host is rebuilt on every render, so animations are driven by a diff: each card slot
// and total is remembered per host, and only what is new or changed gets an animation class.

import { t } from '../i18n.js';

const SUITS = ['♠', '♥', '♦', '♣'];
const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];

const STATUS_KEY = {
  stood: 'bj.stood',
  bust: 'bj.bust',
  blackjack: 'bj.blackjack',
  out: 'bj.out',
  left: 'bj.left',
};

const RESULT_KEY = { win: 'bj.win', lose: 'bj.lose', push: 'bj.push', blackjack: 'bj.resultBlackjack' };

const STAGGER_MS = 80;
const MAX_DELAY_MS = 640;

/** host -> Map(slot -> value) from the previous render. */
const memory = new WeakMap();

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined && text !== '') node.textContent = text;
  if (className) node.className = className;
  return node;
}

function signed(n) {
  return n > 0 ? `+${n}` : String(n);
}

function hue(id) {
  let h = 0;
  for (const ch of String(id)) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return h;
}

// Tonal initial avatar, same recipe as the rest of the platform (.av + --h).
function avatar(id, label, size) {
  const node = el('span', (label || '?').trim().charAt(0).toUpperCase(), size ? `av ${size}` : 'av');
  node.style.setProperty('--h', String(hue(id)));
  node.setAttribute('aria-hidden', 'true');
  return node;
}

// --- Animation diff ---------------------------------------------------------

function createAnim(host, view) {
  const prev = memory.get(host);
  return {
    prev: prev ?? new Map(),
    next: new Map(),
    // First render animates only the opening deal, so a reconnect does not replay the table.
    animate: prev !== undefined || view.previous === null,
    round: view.round,
    count: 0,
  };
}

function nextDelay(anim) {
  return Math.min(anim.count++ * STAGGER_MS, MAX_DELAY_MS);
}

function applyFx(node, fx) {
  if (!fx) return;
  node.classList.add(fx.kind);
  node.style.setProperty('--d', `${fx.delay}ms`);
}

// A hidden card is null. `size` is '' or 'sm'. `fx` is { kind: 'deal' | 'flip', delay } or null.
function cardNode(card, size, fx) {
  const sizeClass = size ? ` ${size}` : '';
  if (card === null) {
    const back = el('span', '', `bj-card back${sizeClass}`);
    applyFx(back, fx);
    return back;
  }
  const suit = Math.floor(card / 13) % 4;
  const rank = RANKS[card % 13];
  const node = el('span', '', `bj-card${suit === 1 || suit === 2 ? ' red' : ''}${sizeClass}`);
  node.append(el('span', rank, 'rank'), el('span', SUITS[suit], 'suit'));
  node.setAttribute('aria-label', `${rank} ${SUITS[suit]}`);
  applyFx(node, fx);
  return node;
}

// Cards overlap more the more of them there are, so a long hand still fits.
function handNode(cards, size, owner, anim) {
  const row = el('div', '', size ? `bj-hand ${size}` : 'bj-hand');
  const n = cards.length;
  row.style.setProperty('--overlap', n <= 2 ? '0.2' : n === 3 ? '0.4' : '0.55');
  if (n === 0) row.append(el('span', '', `bj-card empty${size ? ` ${size}` : ''}`));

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
    row.append(cardNode(card, size, fx));
  });
  return row;
}

// A total that pops when its value changes.
function totalNode(value, className, key, anim) {
  const text = String(value);
  const slot = `t|${key}`;
  const node = el('span', text, className);
  if (anim.animate && anim.prev.has(slot) && anim.prev.get(slot) !== text) node.classList.add('pop');
  anim.next.set(slot, text);
  return node;
}

// --- Blocks -----------------------------------------------------------------

function statusText(seat, view) {
  if (view.turn === seat.id) return t('bj.turn');
  return STATUS_KEY[seat.status] ? t(STATUS_KEY[seat.status]) : '';
}

// Once the match is over the stake is already settled into the chips.
function hasBet(seat, view) {
  return view.phase === 'playing' && seat.bet > 0;
}

function betBadge(seat, view) {
  return el('span', hasBet(seat, view) ? String(seat.bet) : '', 'bj-bet');
}

function seatClasses(base, seat, view) {
  const classes = [base];
  if (view.turn === seat.id) classes.push('active');
  if (seat.status === 'left' || seat.status === 'out') classes.push('inactive');
  return classes.join(' ');
}

function playerBlock(seat, view, name, anim) {
  const label = name(seat.id);
  const block = el('div', '', seatClasses('bj-player', seat, view));
  const mini = el('div', '', 'bj-mini');
  mini.append(handNode(seat.hand, 'sm', seat.id, anim));
  if (seat.total !== null) mini.append(totalNode(seat.total, 'tag', seat.id, anim));

  block.append(
    avatar(seat.id, label),
    el('div', label, 'bj-name'),
    el('div', String(seat.chips), 'bj-chips'),
    betBadge(seat, view),
    mini,
    el('div', statusText(seat, view), 'bj-status'),
  );
  return block;
}

function dealerBlock(view, anim) {
  const block = el('div', '', 'bj-dealer');
  block.append(el('div', t('bj.dealer'), 'bj-label'));
  const row = el('div', '', 'bj-dealer-row');
  row.append(
    handNode(view.dealer, '', 'dealer', anim),
    totalNode(view.dealerTotal === null ? 0 : view.dealerTotal, 'bj-total', 'dealer', anim),
  );
  block.append(row);
  return block;
}

function meBlock(seat, view, name, anim) {
  const label = name(seat.id);
  const block = el('div', '', 'bj-me');

  const tile = el('div', '', seatClasses('bj-tile', seat, view));
  const info = [seat.total !== null ? String(seat.total) : '', statusText(seat, view)].filter(Boolean).join(' · ');
  tile.append(
    el('div', info, 'bj-tile-label'),
    avatar(seat.id, label, 'lg'),
    el('div', String(seat.chips), 'bj-tile-chips'),
    betBadge(seat, view),
  );
  tile.setAttribute('aria-label', `${label} (${t('group.you')})`);

  block.append(handNode(seat.hand, '', seat.id, anim), tile);
  return block;
}

function previousLine(view, name) {
  if (!view.previous || view.previous.seats.length === 0) return null;
  const parts = view.previous.seats
    .map((s) => `${name(s.id)} ${signed(s.delta)} (${t(RESULT_KEY[s.result])})`)
    .join(', ');
  return el('div', t(view.phase === 'finished' ? 'bj.last' : 'bj.previous', { parts }), 'muted small bj-previous');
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

// --- Entry ------------------------------------------------------------------

export function render(host, { view, canAct, send, name }) {
  const me = view.you === null ? undefined : view.seats.find((s) => s.id === view.you);
  const others = view.seats.filter((s) => s !== me);
  const anim = createAnim(host, view);

  const nodes = [];
  nodes.push(el('div', t('bj.round', { n: view.round, total: view.totalRounds }), 'muted small center'));

  const players = el('div', '', 'bj-players');
  for (const seat of others) players.append(playerBlock(seat, view, name, anim));
  nodes.push(players);

  nodes.push(dealerBlock(view, anim));

  const prev = previousLine(view, name);
  if (prev) nodes.push(prev);

  if (view.phase === 'playing' && me !== undefined) nodes.push(actionsBlock(me, canAct, send));
  if (me !== undefined) nodes.push(meBlock(me, view, name, anim));

  memory.set(host, anim.next);
  host.classList.add('bj-table');
  host.replaceChildren(...nodes);
}