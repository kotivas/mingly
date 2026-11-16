// Tic-tac-toe board. Game modules export `render(host, ctx)`; the shell owns the result screen,
// the game draws its own turn line and clock.
// ctx: { view, canAct, send(action), name(id), timer: { totalMs, remaining() } }

import { t } from '../i18n.js';

const LINES = [
  [0, 1, 2], [3, 4, 5], [6, 7, 8],
  [0, 3, 6], [1, 4, 7], [2, 5, 8],
  [0, 4, 8], [2, 4, 6],
];

function winningLine(board) {
  return LINES.find(([a, b, c]) => board[a] && board[a] === board[b] && board[a] === board[c]) ?? null;
}

function turnLine(view, canAct, name) {
  const node = document.createElement('div');
  node.className = 'ttt-turn';
  if (view.status !== 'playing') return node;
  if (view.yourMark === null) node.textContent = t('game.watching', { names: name(view.nextPlayer) });
  else if (canAct) {
    node.textContent = t('game.yourTurn');
    node.classList.add('mine');
  } else node.textContent = t('game.turnOf', { names: name(view.nextPlayer) });
  return node;
}

// A bar that drains over the turn; the CSS animation starts part-way when time has already passed.
function clockBar(timer, view) {
  const total = timer?.totalMs ?? null;
  const left = timer?.remaining() ?? null;
  const box = document.createElement('div');
  box.className = 'ttt-clock';
  if (view.status !== 'playing' || !total || left === null) return box;
  const fill = document.createElement('span');
  fill.style.setProperty('--ring-ms', `${total}ms`);
  fill.style.setProperty('--ring-delay', `${Math.min(0, left - total)}ms`);
  box.append(fill);
  return box;
}

export function render(host, { view, canAct, send, name, timer }) {
  const line = view.status === 'won' ? winningLine(view.board) : null;

  const grid = document.createElement('div');
  grid.className = 'ttt-grid';
  view.board.forEach((mark, cell) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ttt-cell';
    if (line?.includes(cell)) btn.classList.add('win');
    btn.textContent = mark ?? '';
    btn.setAttribute('aria-label', `${t('ttt.cell', { n: cell + 1 })}${mark ? `: ${mark}` : ''}`);
    btn.disabled = !canAct || mark !== null;
    btn.addEventListener('click', () => send({ type: 'place', cell }));
    grid.append(btn);
  });

  const note = document.createElement('div');
  note.className = 'muted small center';
  note.textContent = view.yourMark ? t('ttt.youPlay', { mark: view.yourMark }) : '';

  host.replaceChildren(turnLine(view, canAct, name), clockBar(timer, view), grid, note);
}
