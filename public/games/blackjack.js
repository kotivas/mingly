// Blackjack table. Game modules export `render(host, ctx)`.
// ctx: { view, canAct, send(action), name(id) }

const SUITS = ['♠', '♥', '♦', '♣'];
const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];

const STATUS_TEXT = {
  stood: 'Хватит',
  bust: 'Перебор',
  blackjack: 'Блэкджек!',
  out: 'Без фишек',
  left: 'Вышел',
};

const RESULT_TEXT = { win: 'выигрыш', lose: 'проигрыш', push: 'ничья', blackjack: 'блэкджек' };

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined && text !== '') node.textContent = text;
  if (className) node.className = className;
  return node;
}

// A hidden card is null.
function cardNode(card) {
  if (card === null) return el('span', '', 'bj-card back');
  const suit = Math.floor(card / 13) % 4;
  const node = el('span', `${RANKS[card % 13]}${SUITS[suit]}`, 'bj-card');
  if (suit === 1 || suit === 2) node.classList.add('red');
  node.setAttribute('aria-label', `${RANKS[card % 13]} ${SUITS[suit]}`);
  return node;
}

function handNode(cards) {
  const row = el('div', '', 'bj-hand');
  if (cards.length === 0) row.append(el('span', '', 'bj-card empty'));
  for (const card of cards) row.append(cardNode(card));
  return row;
}

function signed(n) {
  return n > 0 ? `+${n}` : String(n);
}

function dealerBlock(view) {
  const block = el('div', '', 'bj-dealer');
  const title = el('div', '', 'bj-title');
  title.append(el('strong', 'Дилер'));
  if (view.dealerTotal !== null) title.append(el('span', String(view.dealerTotal), 'tag'));
  block.append(title, handNode(view.dealer));
  return block;
}

function seatBlock(seat, view, name) {
  const mine = seat.id === view.you;
  const block = el('div', '', 'bj-seat');
  if (view.turn === seat.id) block.classList.add('active');
  if (seat.status === 'left' || seat.status === 'out') block.classList.add('inactive');

  const title = el('div', '', 'bj-title');
  title.append(el('strong', mine ? `${name(seat.id)} (вы)` : name(seat.id)));
  if (seat.total !== null) title.append(el('span', String(seat.total), 'tag'));
  const status = view.turn === seat.id ? 'Ходит' : (STATUS_TEXT[seat.status] ?? '');
  if (status) title.append(el('span', status, 'muted small'));

  // Once the match is over the stake is already settled into the chips.
  const stake = view.phase === 'playing' && seat.bet > 0 ? ` · ставка ${seat.bet}` : '';
  const money = el('div', `Фишки ${seat.chips}${stake}`, 'muted small');
  block.append(title, handNode(seat.hand), money);
  return block;
}

function previousLine(view, name) {
  if (!view.previous || view.previous.seats.length === 0) return null;
  const label = view.phase === 'finished' ? 'Последняя раздача' : 'Прошлая раздача';
  const parts = view.previous.seats.map(
    (s) => `${name(s.id)} ${signed(s.delta)} (${RESULT_TEXT[s.result]})`,
  );
  return el('div', `${label}: ${parts.join(', ')}`, 'muted small bj-previous');
}

export function render(host, { view, canAct, send, name }) {
  const nodes = [];

  nodes.push(el('div', `Раздача ${view.round} из ${view.totalRounds}`, 'muted small center'));
  nodes.push(dealerBlock(view));
  for (const seat of view.seats) nodes.push(seatBlock(seat, view, name));

  const prev = previousLine(view, name);
  if (prev) nodes.push(prev);

  if (view.phase === 'playing' && view.you !== null) {
    const me = view.seats.find((s) => s.id === view.you);
    const actions = el('div', '', 'bj-actions');
    const make = (label, action, enabled) => {
      const btn = el('button', label);
      btn.type = 'button';
      btn.disabled = !canAct || !enabled;
      btn.addEventListener('click', () => send({ type: action }));
      return btn;
    };
    const canDouble = me !== undefined && me.hand.length === 2 && me.chips >= me.bet * 2;
    actions.append(make('Взять', 'hit', true), make('Хватит', 'stand', true), make('Удвоить', 'double', canDouble));
    nodes.push(actions);
  }

  host.replaceChildren(...nodes);
}
