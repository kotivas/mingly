// Liar's Dice table. Game modules export `render(host, ctx)`. Markup: liars-dice.html.
// ctx: { view, canAct, send(action), name(id), avatar(id), timer: { totalMs, remaining() } }
//
// Layout: seats with their dice counts, the current bid, my dice, the bid controls. After a call the
// server has already rolled the next round, so the reveal of the previous one (every die) is shown
// above the table until the next bid is made.

import html from './liars-dice.html?raw';
import { parts, refs } from '../../lib/dom.js';
import { t } from '../../lib/i18n.js';
import { turnRing } from '../../lib/turnRing.js';

const make = parts(html);

const FACES = 6;
const PIPS = ['⚀', '⚁', '⚂', '⚃', '⚄', '⚅'];

/** Wait a little longer than usual before the result screen, so the final reveal can be read. */
export const resultDelayMs = 1800;

/** host -> { qty, face } the bid being composed; survives repaints within a turn. */
const drafts = new WeakMap();

function dieNode(face, mark) {
  const die = make('die');
  die.textContent = PIPS[face - 1] ?? '?';
  die.setAttribute('aria-label', String(face));
  if (mark) die.classList.add('hit');
  return die;
}

function diceRow(faces, markFace = null) {
  const row = make('dice');
  for (const f of faces) row.append(dieNode(f, f === markFace));
  return row;
}

/** The smallest legal bid after `bid`, or null when nothing is left. */
function lowest(bid, total) {
  if (!bid) return { qty: 1, face: 1 };
  const next = bid.face < FACES ? { qty: bid.qty, face: bid.face + 1 } : { qty: bid.qty + 1, face: 1 };
  return next.qty <= total ? next : null;
}

const legal = (bid, qty, face, total) =>
  qty >= 1 && qty <= total && face >= 1 && face <= FACES && (!bid || qty > bid.qty || (qty === bid.qty && face > bid.face));

function seatNode(seat, view, ctx) {
  const node = make('seat');
  const r = refs(node);
  r.avatar.replaceWith(ctx.avatar(seat.id));
  r.name.textContent = ctx.name(seat.id);
  r.count.textContent = seat.out ? (seat.left ? t('ld.left') : t('ld.out')) : String(seat.dice);
  if (!seat.out) r.count.dataset.dice = String(seat.dice);
  if (seat.out) node.classList.add('inactive');
  if (view.turn === seat.id) {
    node.classList.add('active');
    r.face.append(turnRing(ctx.timer));
  }
  if (view.bid?.by === seat.id) node.classList.add('bidder');
  return node;
}

function revealNode(view, ctx) {
  const prev = view.previous;
  const node = make('reveal');
  const r = refs(node);
  r.title.textContent = t('ld.revealTitle', { caller: ctx.name(prev.caller), bidder: ctx.name(prev.bidder), qty: prev.qty, face: PIPS[prev.face - 1] });
  for (const seat of view.seats) {
    const dice = prev.dice[seat.id];
    if (!dice) continue;
    const row = make('reveal-row');
    const rr = refs(row);
    rr.name.textContent = ctx.name(seat.id);
    rr.dice.replaceWith(diceRow(dice, prev.face));
    r.rows.append(row);
  }
  r.result.textContent = t('ld.revealResult', { count: prev.count, loser: ctx.name(prev.loser) });
  return node;
}

function controls(host, view, canAct, send) {
  const node = make('controls');
  const r = refs(node);
  const min = lowest(view.bid, view.total);
  let draft = drafts.get(host);
  if (!draft || !legal(view.bid, draft.qty, draft.face, view.total)) draft = min ?? { qty: view.total, face: FACES };
  const set = (qty, face) => {
    draft = { qty, face };
    drafts.set(host, draft);
    update();
  };
  const update = () => {
    r.qty.textContent = String(draft.qty);
    r.face.textContent = PIPS[draft.face - 1];
    r.qtyDown.disabled = !canAct || draft.qty <= 1 || !legal(view.bid, draft.qty - 1, draft.face, view.total);
    r.qtyUp.disabled = !canAct || draft.qty >= view.total;
    r.faceDown.disabled = !canAct || draft.face <= 1 || !legal(view.bid, draft.qty, draft.face - 1, view.total);
    r.faceUp.disabled = !canAct || draft.face >= FACES;
    r.raise.disabled = !canAct || !legal(view.bid, draft.qty, draft.face, view.total);
  };
  r.qtyDown.addEventListener('click', () => set(draft.qty - 1, draft.face));
  // Going up in quantity is always legal; going up a face may need the quantity raised to stay legal.
  r.qtyUp.addEventListener('click', () => set(draft.qty + 1, draft.face));
  r.faceDown.addEventListener('click', () => set(draft.qty, draft.face - 1));
  r.faceUp.addEventListener('click', () => set(draft.qty, draft.face + 1));
  r.raise.addEventListener('click', () => {
    drafts.delete(host);
    send({ type: 'bid', qty: draft.qty, face: draft.face });
  });
  r.call.disabled = !canAct || view.bid === null;
  r.call.addEventListener('click', () => send({ type: 'call' }));
  update();
  return node;
}

export function render(host, ctx) {
  const { view, canAct, send } = ctx;
  host.classList.add('ld-table');
  const nodes = [];

  const seats = make('seats');
  for (const seat of view.seats) seats.append(seatNode(seat, view, ctx));
  nodes.push(seats);

  if (view.previous && view.bid === null) nodes.push(revealNode(view, ctx));

  const bid = make('bid');
  if (view.phase === 'finished' && view.winner) {
    bid.textContent = t('result.winner', { name: ctx.name(view.winner) });
  } else if (view.bid) {
    bid.textContent = t('ld.bid.current', { name: ctx.name(view.bid.by), qty: view.bid.qty, face: PIPS[view.bid.face - 1] });
  } else {
    bid.textContent = t('ld.bid.none', { name: view.turn ? ctx.name(view.turn) : '' });
  }
  nodes.push(bid);

  if (view.you !== null) {
    nodes.push(diceRow(view.yourDice));
    if (view.phase === 'playing') nodes.push(controls(host, view, canAct, send));
  }

  host.replaceChildren(...nodes);
}
