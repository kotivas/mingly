// Tic-tac-toe board. Game modules export `render(host, ctx)`; the shell owns turn, timer and result.
// ctx: { view, canAct, send(action) }

import { t } from '../i18n.js';

const LINES = [
  [0, 1, 2], [3, 4, 5], [6, 7, 8],
  [0, 3, 6], [1, 4, 7], [2, 5, 8],
  [0, 4, 8], [2, 4, 6],
];

function winningLine(board) {
  return LINES.find(([a, b, c]) => board[a] && board[a] === board[b] && board[a] === board[c]) ?? null;
}

export function render(host, { view, canAct, send }) {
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

  host.replaceChildren(grid, note);
}
