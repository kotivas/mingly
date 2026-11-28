// Transfer Durak: the one rule that classic Durak does not have, on hand-made tables.
import { expect, it as test } from 'vitest';
import type { GameContext } from '../src/games/plugin.js';
import { durak, durakTransfer, type Action, type State } from '../src/games/durak/server.js';

const ctx: GameContext = {
  now: 1_000,
  rng: { next: () => 0.5, int: () => 0, shuffle: <T>(items: readonly T[]): T[] => items.slice() },
};

const card = (suit: number, rank: number): number => suit * 9 + rank; // rank 0 = six ... 8 = ace
const transfer = (cardId: number): Action => ({ type: 'transfer', card: cardId });

/** Trump is hearts (suit 1). p1 has led `led`, p2 defends, nobody has beaten anything. */
function bout(hands: number[][], led: number[], bout = 2): State {
  const players = hands.map((_, i) => `p${i + 1}`);
  const s = durakTransfer.init(players, ctx);
  Object.assign(s, {
    players,
    hands,
    deck: [],
    trump: 1,
    discard: 0,
    status: players.map(() => 'in'),
    place: players.map(() => null),
    leaveOrder: [],
    idle: players.map(() => 0),
    durak: null,
    bout,
    attacker: 0,
    defender: 1,
    passed: players.map(() => false),
    taking: false,
    table: led.map((a) => ({ a, d: null })),
    phase: 'fight',
    deadline: 1_000 + 30_000,
  });
  s.cap = Math.min(bout === 1 ? 5 : 6, hands[1]?.length ?? 0);
  return s;
}

const result = (r: ReturnType<typeof durakTransfer.applyAction>): State => {
  expect(r.ok, r.ok ? '' : r.error).toBe(true);
  return (r as { ok: true; state: State }).state;
};
const error = (r: ReturnType<typeof durakTransfer.applyAction>): string => {
  expect(r.ok).toBe(false);
  return (r as { ok: false; error: string }).error;
};

test('a transfer passes the attack on: the defender attacks, the next player defends', () => {
  const seven = card(0, 1);
  const s = bout([[card(2, 5), card(3, 6)], [seven, card(2, 8), card(3, 8)], [card(0, 8), card(2, 6), card(3, 5)]], [card(2, 1)]);
  expect(durakTransfer.getView(s, 'p2').moves?.transfer).toStrictEqual([seven]);

  const after = result(durakTransfer.applyAction(s, 'p2', transfer(seven), ctx));
  expect(after.table).toStrictEqual([{ a: card(2, 1), d: null }, { a: seven, d: null }]);
  expect([after.attacker, after.defender]).toStrictEqual([1, 2]);
  expect(after.cap).toBe(3);
  expect(durakTransfer.getTurn(after).active).toContain('p3');
});

test('no transfer once a card is beaten, when the next player holds too few cards, or with another rank', () => {
  const seven = card(0, 1);
  const hands = [[card(2, 5), card(3, 6)], [seven, card(1, 1), card(3, 8)], [card(0, 8), card(2, 6)]];
  // The next defender holds two cards: two cards on the table after the transfer is fine, three is not.
  const s = bout(hands, [card(2, 1)]);
  expect(durakTransfer.getView(s, 'p2').moves?.transfer).toStrictEqual([seven, card(1, 1)]);
  const twice = bout(hands, [card(2, 1), card(3, 1)]);
  expect(error(durakTransfer.applyAction(twice, 'p2', transfer(seven), ctx))).toBe('cannot_transfer');
  expect(error(durakTransfer.applyAction(s, 'p2', transfer(card(3, 8)), ctx))).toBe('cannot_transfer');

  const beaten = bout(hands, [card(2, 1)]);
  beaten.table = [{ a: card(2, 1), d: card(2, 7) }, { a: card(3, 1), d: null }]; // one is beaten, one still open
  expect(durakTransfer.getView(beaten, 'p2').moves?.transfer).toStrictEqual([]);
});

test('classic Durak does not know the move', () => {
  expect(durak.parseAction({ type: 'transfer', card: 3 })).toBeNull();
  expect(durakTransfer.parseAction({ type: 'transfer', card: 3 })).toStrictEqual({ type: 'transfer', card: 3 });
  expect(durak.manifest.id).not.toBe(durakTransfer.manifest.id);
});
