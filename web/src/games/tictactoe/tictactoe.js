// Tic-tac-toe board. Game modules export `render(host, ctx)`; the shell owns the result screen,
// the game draws its own turn line and clock. Markup: tictactoe.html.
// ctx: { view, canAct, send(action), name(id), timer: { totalMs, remaining() } }

import html from './tictactoe.html?raw';
import { parts, refs } from '../../lib/dom.js';
import { t } from '../../lib/i18n.js';

const make = parts(html);

const LINES = [
  [0, 1, 2], [3, 4, 5], [6, 7, 8],
  [0, 3, 6], [1, 4, 7], [2, 5, 8],
  [0, 4, 8], [2, 4, 6],
];

function winningLine(board) {
  return LINES.find(([a, b, c]) => board[a] && board[a] === board[b] && board[a] === board[c]) ?? null;
}

function fillTurn(node, view, canAct, name) {
  if (view.status !== 'playing') return;
  if (view.yourMark === null) node.textContent = t('game.watching', { names: name(view.nextPlayer) });
  else if (canAct) {
    node.textContent = t('game.yourTurn');
    node.classList.add('mine');
  } else node.textContent = t('game.turnOf', { names: name(view.nextPlayer) });
}

// A bar that drains over the turn; the CSS animation starts part-way when time has already passed.
function fillClock(box, timer, view) {
  const total = timer?.totalMs ?? null;
  const left = timer?.remaining() ?? null;
  if (view.status !== 'playing' || !total || left === null) return;
  const fill = make('clock-fill');
  fill.style.setProperty('--ring-ms', `${total}ms`);
  fill.style.setProperty('--ring-delay', `${Math.min(0, left - total)}ms`);
  box.append(fill);
}

function cellButton(mark, cell, win, canAct, send) {
  const btn = make('cell');
  if (win) btn.classList.add('win');
  btn.textContent = mark ?? '';
  btn.setAttribute('aria-label', `${t('ttt.cell', { n: cell + 1 })}${mark ? `: ${mark}` : ''}`);
  btn.disabled = !canAct || mark !== null;
  btn.addEventListener('click', () => send({ type: 'place', cell }));
  return btn;
}

export function render(host, { view, canAct, send, name, timer }) {
  const line = view.status === 'won' ? winningLine(view.board) : null;
  const board = make('board');
  const r = refs(board);

  fillTurn(r.turn, view, canAct, name);
  fillClock(r.clock, timer, view);
  view.board.forEach((mark, cell) => r.grid.append(cellButton(mark, cell, line?.includes(cell), canAct, send)));
  r.note.textContent = view.yourMark ? t('ttt.youPlay', { mark: view.yourMark }) : '';

  host.replaceChildren(board);
}
