// Logic tests of Durak on a deterministic context (fixed clock, seeded rng).
import { expect, it as test } from 'vitest';
import type { GameContext } from '../src/games/plugin.js';
import { THROW_WINDOW_MS, TURN_TIMEOUT_MS, beats, durak, rankOf, suitOf, type Action, type State } from '../src/games/durak/server.js';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function ctxOf(seed: number, now = 1_000): GameContext {
  const next = mulberry32(seed);
  return {
    now,
    rng: {
      next,
      int: (n) => Math.floor(next() * n),
      shuffle: <T>(items: readonly T[]): T[] => {
        const a = items.slice();
        for (let i = a.length - 1; i > 0; i--) {
          const j = Math.floor(next() * (i + 1));
          const x = must(a[i]);
          a[i] = must(a[j]);
          a[j] = x;
        }
        return a;
      },
    },
  };
}

/** Indexed access returns T | undefined under noUncheckedIndexedAccess (and views have nullable parts); a miss in a test is a failure. */
function must<T>(value: T | null | undefined): T {
  expect(value === undefined || value === null).toBe(false);
  return value as T;
}

const atk = (...cards: number[]): Action => ({ type: 'attack', cards });
const def = (cardId: number, target = 0): Action => ({ type: 'defend', card: cardId, target });

const ids = (n: number): string[] => Array.from({ length: n }, (_, i) => `p${i + 1}`);
const card = (suit: number, rank: number): number => suit * 9 + rank; // rank 0 = six ... 8 = ace
const ok = (r: ReturnType<typeof durak.applyAction>): State => {
  expect(r.ok, r.ok ? '' : r.error).toBe(true);
  return (r as { ok: true; state: State }).state;
};
const err = (r: ReturnType<typeof durak.applyAction>): string => {
  expect(r.ok).toBe(false);
  return (r as { ok: false; error: string }).error;
};
const active = (s: State): string[] => durak.getTurn(s).active;

/**
 * A table with chosen hands. Trump is hearts (suit 1), p1 leads, p2 defends, the rest help.
 * `bout` 2 so that the first bout's lower card limit does not get in the way.
 */
function table(hands: number[][], deck: number[] = [], bout = 2): State {
  const n = hands.length;
  const players = ids(n);
  const s = durak.init(players, ctxOf(1));
  s.players = players;
  s.hands = hands;
  s.deck = deck;
  s.trump = 1;
  s.discard = 36 - hands.reduce((k, h) => k + h.length, 0) - deck.length;
  s.status = players.map(() => 'in');
  s.place = players.map(() => null);
  s.leaveOrder = [];
  s.idle = players.map(() => 0);
  s.durak = null;
  s.bout = bout;
  s.attacker = 0;
  s.defender = 1;
  s.table = [];
  s.phase = 'lead';
  s.taking = false;
  s.cap = Math.min(bout === 1 ? 5 : 6, must(hands[1]).length);
  s.passed = players.map(() => false);
  s.deadline = 1_000 + TURN_TIMEOUT_MS;
  return s;
}
const handmade = (a: number[], b: number[], deck: number[] = []): State => table([a, b], deck);

/** A context at the moment the match deadline passes, which is when the runner calls onTimeout. */
const due = (s: State, seed = 1): GameContext => ctxOf(seed, s.deadline ?? 0);

/** What the runner does at a deadline: onTimeout for every active player, each on the previous result. */
function timeoutRound(s: State, seed = 1): State {
  const ctx = due(s, seed);
  let cur = s;
  for (const id of durak.getTurn(s).active) {
    if (durak.getOutcome(cur)) break;
    cur = durak.onTimeout(cur, id, ctx);
  }
  expect(cur, 'a timeout round must make progress').not.toBe(s);
  return cur;
}

function total(s: State): number {
  return s.hands.reduce((n, h) => n + h.length, 0) + s.deck.length + s.discard + s.table.reduce((n, p) => n + (p.d === null ? 1 : 2), 0);
}

test('beats: same suit higher, trump over plain, plain never over trump', () => {
  expect(beats(card(0, 2), card(0, 5), 1)).toBe(true);
  expect(beats(card(0, 5), card(0, 2), 1)).toBe(false);
  expect(beats(card(0, 8), card(1, 0), 1)).toBe(true);
  expect(beats(card(1, 0), card(0, 8), 1)).toBe(false);
  expect(beats(card(1, 3), card(1, 4), 1)).toBe(true);
  expect(beats(card(0, 3), card(2, 8), 1)).toBe(false);
});

test('init: 6 cards each, public trump, lowest trump leads, no duplicate cards', () => {
  for (let n = 2; n <= 6; n++) {
    const s = durak.init(ids(n), ctxOf(n));
    expect(s.hands.every((h) => h.length === 6)).toBe(true);
    expect(total(s)).toBe(36);
    expect(new Set([...s.hands.flat(), ...s.deck]).size).toBe(36);
    expect(s.deck.length).toBe(36 - 6 * n);
    if (s.deck.length > 0) expect(s.trump).toBe(suitOf(must(s.deck[0])));
    const trumps = s.hands.map((h) => h.filter((c) => suitOf(c) === s.trump).map(rankOf));
    if (trumps.some((t) => t.length > 0)) {
      const lowest = Math.min(...trumps.flat());
      expect(must(trumps[s.attacker]).includes(lowest)).toBe(true);
    }
    expect(s.deadline).toBe(1_000 + TURN_TIMEOUT_MS);
    expect(s.phase).toBe('lead');
    expect(active(s)).toStrictEqual([must(s.players[s.attacker])]); // only the leader acts on an empty table
  }
  expect(durak.manifest.id).toStrictEqual('durak');
});

test('parseAction rejects junk', () => {
  expect(durak.parseAction(null)).toBe(null);
  expect(durak.parseAction({ type: 'attack' })).toBe(null);
  expect(durak.parseAction({ type: 'attack', cards: [] })).toBe(null);
  expect(durak.parseAction({ type: 'attack', cards: [36] })).toBe(null);
  expect(durak.parseAction({ type: 'attack', cards: [1, 1] })).toBe(null);
  expect(durak.parseAction({ type: 'attack', cards: [0, 1, 2, 3, 4, 5, 6] })).toBe(null);
  expect(durak.parseAction({ type: 'defend', card: 3 })).toBe(null);
  expect(durak.parseAction({ type: 'defend', card: 3, target: -1 })).toBe(null);
  expect(durak.parseAction({ type: 'fly' })).toBe(null);
  expect(durak.parseAction({ type: 'attack', cards: [7, 8] })).toStrictEqual({ type: 'attack', cards: [7, 8] });
  expect(durak.parseAction({ type: 'defend', card: 7, target: 2 })).toStrictEqual({ type: 'defend', card: 7, target: 2 });
  expect(durak.parseAction({ type: 'take' })).toStrictEqual({ type: 'take' });
});

test('illegal moves return error codes and never mutate the state', () => {
  const s = handmade([card(0, 1), card(2, 1)], [card(0, 0), card(0, 4), card(2, 5)]);
  const before = JSON.stringify(s);
  expect(err(durak.applyAction(s, 'p2', atk(card(0, 4)), ctxOf(2)))).toBe('not_your_turn');
  expect(err(durak.applyAction(s, 'nobody', atk(card(0, 4)), ctxOf(2)))).toBe('not_your_turn');
  expect(err(durak.applyAction(s, 'p1', atk(card(3, 3)), ctxOf(2)))).toBe('not_in_hand');
  expect(err(durak.applyAction(s, 'p1', { type: 'pass' }, ctxOf(2)))).toBe('must_attack');
  expect(err(durak.applyAction(s, 'p1', { type: 'take' }, ctxOf(2)))).toBe('wrong_phase');

  const s2 = ok(durak.applyAction(s, 'p1', atk(card(0, 1)), ctxOf(2)));
  expect(active(s2)).toStrictEqual(['p1', 'p2']); // p1 may still add a seven, p2 has to answer
  expect(err(durak.applyAction(s2, 'p2', def(card(0, 0)), ctxOf(2)))).toBe('cannot_beat'); // lower, same suit
  expect(err(durak.applyAction(s2, 'p2', { type: 'pass' }, ctxOf(2)))).toBe('wrong_phase');
  expect(err(durak.applyAction(s2, 'p2', def(card(0, 4), 1), ctxOf(2)))).toBe('bad_target');
  expect(err(durak.applyAction(s2, 'p2', atk(card(0, 4)), ctxOf(2)))).toBe('wrong_phase');
  expect(err(durak.applyAction(s2, 'p1', def(card(0, 4)), ctxOf(2)))).toBe('wrong_phase');
  expect(err(durak.applyAction(s2, 'p1', { type: 'take' }, ctxOf(2)))).toBe('wrong_phase');
  expect(JSON.stringify(s)).toBe(before);
});

test('lead several cards of one rank; the defender beats them in any order', () => {
  let s = handmade(
    [card(0, 1), card(2, 1), card(3, 5), card(3, 6)],
    [card(2, 4), card(0, 3), card(3, 8), card(3, 7), card(0, 8)],
    [],
  );
  expect(s.cap).toBe(5);
  const m = must(durak.getView(s, 'p1').moves);
  expect(m.attack?.sameRank).toBe(true);
  expect(m.attack?.max).toBe(5);
  expect(err(durak.applyAction(s, 'p1', atk(card(0, 1), card(3, 5)), ctxOf(2)))).toBe('mixed_ranks');
  expect(err(durak.applyAction(s, 'p1', atk(card(0, 1), card(1, 8)), ctxOf(2)))).toBe('not_in_hand');
  s = ok(durak.applyAction(s, 'p1', atk(card(0, 1), card(2, 1)), ctxOf(2)));
  expect(s.phase).toBe('fight');
  expect(s.table.map((p) => p.d)).toStrictEqual([null, null]);

  const v = must(durak.getView(s, 'p2').moves);
  expect(v.defend.map((d) => d.target)).toStrictEqual([0, 1]);
  expect(v.take).toBe(true);
  // The spade seven (target 0) needs a higher spade or a trump; the diamond seven needs a higher diamond or a trump.
  expect(v.defend[0]?.cards.includes(card(0, 3))).toBe(true);
  expect(v.defend[1]?.cards.includes(card(0, 3))).toBe(false);
  expect(v.defend[1]?.cards.includes(card(2, 4))).toBe(true);

  // Answer the second card first.
  s = ok(durak.applyAction(s, 'p2', def(card(2, 4), 1), ctxOf(2)));
  expect(s.phase).toBe('fight');
  expect(s.table.map((p) => p.d)).toStrictEqual([null, card(2, 4)]); // one card is still open
  expect(err(durak.applyAction(s, 'p2', def(card(0, 3), 1), ctxOf(2)))).toBe('bad_target'); // already beaten
  expect(err(durak.applyAction(s, 'p2', { type: 'pass' }, ctxOf(2)))).toBe('wrong_phase');
  s = ok(durak.applyAction(s, 'p2', def(card(0, 3), 0), ctxOf(2)));
  expect(total(s)).toBe(36);
  // Everything is beaten and p1 holds nothing that fits (a five and a six): the bout closes at once.
  expect(s.previous?.end).toBe('beaten');
});

test('throw-in of several cards, and the table limit', () => {
  let s = handmade(
    [card(0, 1), card(2, 1), card(3, 1), card(1, 1), card(3, 5)],
    [card(0, 8), card(2, 8), card(3, 8)],
    [],
  );
  expect(s.cap).toBe(3);
  // Four sevens do not fit on a table of three.
  expect(err(durak.applyAction(s, 'p1', atk(card(0, 1), card(2, 1), card(3, 1), card(1, 1)), ctxOf(3)))).toBe('table_full');
  s = ok(durak.applyAction(s, 'p1', atk(card(0, 1)), ctxOf(3)));
  s = ok(durak.applyAction(s, 'p2', { type: 'take' }, ctxOf(3)));
  expect(s.taking).toBe(true);
  expect(durak.getView(s, 'p1').taking).toBe(true);
  expect(active(s)).toStrictEqual(['p1']); // the defender has nothing left to do
  const m = must(durak.getView(s, 'p1').moves);
  expect(m.attack?.max).toBe(2);
  expect(err(durak.applyAction(s, 'p1', atk(card(2, 1), card(3, 1), card(1, 1)), ctxOf(3)))).toBe('table_full');
  expect(err(durak.applyAction(s, 'p1', atk(card(2, 1), card(3, 5)), ctxOf(3)))).toBe('rank_not_on_table');
  expect(err(durak.applyAction(s, 'p2', def(card(0, 8)), ctxOf(3)))).toBe('not_your_turn');
  s = ok(durak.applyAction(s, 'p1', atk(card(2, 1), card(3, 1)), ctxOf(3)));
  expect(s.previous?.end).toBe('taken'); // the table is full: the defender collects at once
  expect(must(s.hands[1]).length >= 6).toBe(true);
  expect(total(s)).toBe(36);
});

test('beaten bout: cards are discarded, hands refill, defender attacks next', () => {
  const deck = [card(3, 0), card(3, 1), card(3, 2), card(3, 3)];
  let s = handmade([card(0, 1), card(2, 1), card(3, 8)], [card(0, 4), card(2, 5), card(2, 6)], deck);
  s = ok(durak.applyAction(s, 'p1', atk(card(0, 1)), ctxOf(3)));
  s = ok(durak.applyAction(s, 'p2', def(card(0, 4)), ctxOf(3)));
  // p1 still holds a seven and may add it, so the bout waits for him.
  expect(active(s)).toStrictEqual(['p1']);
  expect(durak.getView(s, 'p1').moves?.pass).toBe(true);
  s = ok(durak.applyAction(s, 'p1', { type: 'pass' }, ctxOf(3)));
  expect(s.previous?.end).toBe('beaten');
  expect(s.bout).toBe(3);
  expect(active(s)).toStrictEqual(['p2']);
  expect(total(s)).toBe(36);
  expect(must(s.hands[0]).length + must(s.hands[1]).length >= 5).toBe(true);
});

test('the table never holds more cards than the defender had', () => {
  let s = handmade([card(0, 1), card(1, 1), card(2, 1), card(3, 1)], [card(0, 2), card(1, 2)], []);
  expect(s.cap).toBe(2);
  s = ok(durak.applyAction(s, 'p1', atk(card(0, 1)), ctxOf(5)));
  s = ok(durak.applyAction(s, 'p2', def(card(0, 2)), ctxOf(5)));
  s = ok(durak.applyAction(s, 'p1', atk(card(1, 1)), ctxOf(5)));
  s = ok(durak.applyAction(s, 'p2', def(card(1, 2), 1), ctxOf(5)));
  // Defender is out of cards; with an empty deck he leaves and p1 is the durak.
  expect(s.phase).toBe('finished');
  const out = durak.getOutcome(s);
  expect(out?.placements.map((p) => [p.playerId, p.place]).sort()).toStrictEqual([['p1', 2], ['p2', 1]]);
  expect(durak.getView(s, null).durak).toBe('p1');
  expect(out?.stats?.p1?.durak).toBe(1);
});

test('simultaneous exit is a draw', () => {
  let s = handmade([card(0, 1)], [card(0, 4)], []);
  s = ok(durak.applyAction(s, 'p1', atk(card(0, 1)), ctxOf(6)));
  s = ok(durak.applyAction(s, 'p2', def(card(0, 4)), ctxOf(6)));
  expect(s.phase).toBe('finished');
  expect(durak.getOutcome(s)?.placements.map((p) => p.place)).toStrictEqual([1, 1]);
  expect(durak.getTurn(s)).toStrictEqual({ active: [], deadline: null });
  expect(durak.getView(s, null).durak).toBe(null);
  // A forfeit is not a durak either.
  expect(durak.getView(durak.onPlayerLeave(durak.init(ids(2), ctxOf(3)), 'p1', ctxOf(3)), null).durak).toBe(null);
});

// --- Simultaneous play -------------------------------------------------------------------------

/** p1 leads, p2 defends, p3 helps; trump is hearts. */
function trio(): State {
  return table([
    [card(0, 1), card(2, 1), card(3, 5)],
    [card(0, 4), card(2, 4), card(3, 4), card(1, 0)],
    [card(3, 1), card(1, 5), card(3, 6)],
  ]);
}

test('only the leader acts on an empty table; the others join once the first card is down', () => {
  let s = trio();
  expect(active(s)).toStrictEqual(['p1']);
  expect(err(durak.applyAction(s, 'p3', atk(card(3, 1)), ctxOf(2)))).toBe('not_your_turn');
  expect(err(durak.applyAction(s, 'p3', { type: 'pass' }, ctxOf(2)))).toBe('not_your_turn');
  s = ok(durak.applyAction(s, 'p1', atk(card(0, 1)), ctxOf(2)));
  // Attackers first (in order from the leader), the defender last.
  expect(active(s)).toStrictEqual(['p1', 'p3', 'p2']);
  expect(durak.getView(s, 'p3').moves?.attack?.cards).toStrictEqual([card(3, 1)]); // only the seven fits
  expect(durak.getView(s, 'p3').moves?.attack?.sameRank).toBe(false);
  expect(durak.getView(s, 'p3').moves?.pass).toBe(true);
});

test('attackers add cards while the defender is still answering', () => {
  let s = trio();
  s = ok(durak.applyAction(s, 'p1', atk(card(0, 1)), ctxOf(2)));
  s = ok(durak.applyAction(s, 'p3', atk(card(3, 1)), ctxOf(3))); // the 7♠ is still open
  expect(s.table.map((p) => p.d)).toStrictEqual([null, null]);
  expect(err(durak.applyAction(s, 'p3', atk(card(1, 5)), ctxOf(3)))).toBe('rank_not_on_table');
  expect(must(durak.getView(s, 'p2').moves).defend.map((d) => d.target)).toStrictEqual([0, 1]);
  s = ok(durak.applyAction(s, 'p2', def(card(3, 4), 1), ctxOf(4)));
  s = ok(durak.applyAction(s, 'p2', def(card(0, 4), 0), ctxOf(4)));
  // Everything is beaten; p1 still holds a seven, so the bout waits for him. p3 holds nothing
  // that fits but stays in the list: the list must not reveal who has which ranks.
  expect(active(s)).toStrictEqual(['p1', 'p3']);
  expect(s.phase).toBe('fight');
  s = ok(durak.applyAction(s, 'p1', { type: 'pass' }, ctxOf(5)));
  expect(s.previous?.end).toBe('beaten'); // closes without waiting for p3
  expect(total(s)).toBe(36);
});

test('a pass lasts until a new rank shows up on the table', () => {
  const mk = (defense: number): State => {
    let s = table([
      [card(0, 1), card(2, 1), card(3, 6)], // p1 keeps a second seven, so the window stays open
      [defense, card(3, 8), card(2, 8), card(2, 7)],
      [card(3, 1), card(2, 3), card(3, 3)],
    ]);
    s = ok(durak.applyAction(s, 'p1', atk(card(0, 1)), ctxOf(2)));
    s = ok(durak.applyAction(s, 'p3', { type: 'pass' }, ctxOf(2)));
    expect(active(s)).toStrictEqual(['p1', 'p2']); // p3 is done
    expect(err(durak.applyAction(s, 'p3', { type: 'pass' }, ctxOf(2)))).toBe('not_your_turn');
    expect(err(durak.applyAction(s, 'p3', atk(card(3, 1)), ctxOf(2)))).toBe('not_your_turn'); // a pass is final
    return ok(durak.applyAction(s, 'p2', def(defense), ctxOf(3)));
  };
  // 7♥ beats 7♠ and brings no new rank: p3's pass stands.
  const same = mk(card(1, 1));
  expect(same.passed[2]).toBe(true);
  // 10♠ is a new rank: everybody may add again.
  const fresh = mk(card(0, 4));
  expect(fresh.passed[2]).toBe(false);
  expect(active(fresh).includes('p3')).toBe(true);
});

test('deadlines: the leader and an open card get a full turn, adding cards a short window, a pass changes nothing', () => {
  let s = table([
    [card(0, 1), card(2, 1), card(3, 5)],
    [card(0, 4), card(2, 4), card(3, 4), card(1, 0)],
    [card(3, 1), card(1, 5), card(3, 6)],
    [card(1, 1), card(1, 2), card(1, 3)],
  ]);
  s = ok(durak.applyAction(s, 'p1', atk(card(0, 1)), ctxOf(2, 5_000)));
  expect(s.deadline).toBe(5_000 + TURN_TIMEOUT_MS);
  s = ok(durak.applyAction(s, 'p2', def(card(0, 4)), ctxOf(3, 8_000)));
  expect(s.deadline).toBe(8_000 + THROW_WINDOW_MS); // everything is beaten: the attackers have 10 seconds
  s = ok(durak.applyAction(s, 'p3', { type: 'pass' }, ctxOf(4, 12_000)));
  expect(s.deadline).toBe(8_000 + THROW_WINDOW_MS); // a pass does not restart the clock
  s = ok(durak.applyAction(s, 'p4', atk(card(1, 1)), ctxOf(5, 13_000))); // a new open card
  expect(s.deadline).toBe(13_000 + TURN_TIMEOUT_MS);
  expect(active(s).slice(-1)).toStrictEqual(['p2']);
});

test('timeouts: one round resolves everybody who is overdue, the rest of the round changes nothing', () => {
  // p2 takes; p1 and p3 are in the window and both hold a seven. The next leader is p3.
  let s = table([
    [card(0, 1), card(2, 1), card(3, 5)],
    [card(0, 0), card(2, 0), card(3, 0), card(3, 8)],
    [card(3, 1), card(1, 5), card(3, 6)],
  ]);
  s = ok(durak.applyAction(s, 'p1', atk(card(0, 1)), ctxOf(2)));
  s = ok(durak.applyAction(s, 'p2', { type: 'take' }, ctxOf(2)));
  expect(active(s)).toStrictEqual(['p1', 'p3']);
  expect(s.deadline).toBe(1_000 + THROW_WINDOW_MS);

  const ctx = due(s);
  const first = durak.onTimeout(s, 'p1', ctx);
  expect(first.previous?.end).toBe('taken');
  expect(first.attacker).toBe(2); // p3 leads the next bout ...
  expect(first.idle).toStrictEqual([0, 0, 0]); // ... and was not punished for the old window
  expect(first.deadline).toBe(ctx.now + TURN_TIMEOUT_MS);
  // The runner now calls onTimeout for p3 as well: the deadline is in the future, nothing happens.
  expect(durak.onTimeout(first, 'p3', ctx)).toBe(first);
  expect(timeoutRound(s).bout).toBe(first.bout);
});

test('timeouts: lead the weakest card, take when defending, only the leader and the defender idle out', () => {
  let s = handmade([card(1, 0), card(0, 7), card(2, 2)], [card(0, 8), card(2, 5), card(2, 6)], [card(3, 0), card(3, 1), card(3, 2)]);
  // Not overdue yet: nothing happens.
  expect(durak.onTimeout(s, 'p1', ctxOf(7, 2_000))).toBe(s);
  s = durak.onTimeout(s, 'p1', due(s, 7));
  expect(s.table).toStrictEqual([{ a: card(2, 2), d: null }]); // lowest non-trump
  expect(s.deadline).toBe(1_000 + TURN_TIMEOUT_MS + TURN_TIMEOUT_MS);
  s = durak.onTimeout(s, 'p2', due(s, 7)); // the defender takes
  expect(s.previous?.end).toBe('taken');

  // p1 times out as the leader twice in a row (a window in between does not count): he is out.
  let t = table([[card(0, 1), card(2, 1), card(3, 4)], [card(0, 5), card(2, 2), card(3, 8)]], [card(3, 0)]);
  t = timeoutRound(t); // p1 leads (1st idle)
  expect(t.idle[0]).toBe(1);
  t = timeoutRound(t); // p1 passes in the window (no penalty), p2 takes (1st idle)
  t = timeoutRound(t); // p1 passes in the new window, the bout closes
  expect(t.idle[0]).toBe(1);
  t = timeoutRound(t); // p1 leads again (2nd idle): he is out
  expect(t.status[0]).toBe('left');
  expect(t.phase).toBe('finished');
  expect(durak.getOutcome(t)?.placements.map((p) => [p.playerId, p.place]).sort()).toStrictEqual([['p1', 2], ['p2', 1]]);

  // A helper who never throws in is passed over each time and never punished.
  let h = trio();
  h = ok(durak.applyAction(h, 'p1', atk(card(0, 1)), ctxOf(9)));
  h = ok(durak.applyAction(h, 'p2', { type: 'take' }, ctxOf(9)));
  expect(active(h).includes('p3')).toBe(true); // p3 holds a seven and could add it
  h = timeoutRound(h); // everybody in the window passes, the bout closes
  expect(h.previous?.end).toBe('taken');
  expect(h.idle[2]).toBe(0);
});

test('a helper who leaves does not hold up the window', () => {
  let s = trio();
  s = ok(durak.applyAction(s, 'p1', atk(card(0, 1), card(2, 1)), ctxOf(2)));
  s = ok(durak.applyAction(s, 'p2', def(card(0, 4), 0), ctxOf(3)));
  s = ok(durak.applyAction(s, 'p2', def(card(2, 4), 1), ctxOf(3)));
  // p3 holds a seven, p1 has none left that fits: the window waits for p3 (p1 stays in the list,
  // which must not reveal who holds what).
  expect(active(s)).toStrictEqual(['p1', 'p3']);
  s = durak.onPlayerLeave(s, 'p3', ctxOf(4));
  expect(s.status[2]).toBe('left');
  expect(s.previous?.end).toBe('beaten');
  expect(total(s)).toBe(36);
});

test('take is possible only while a card is open', () => {
  let s = trio();
  s = ok(durak.applyAction(s, 'p1', atk(card(0, 1)), ctxOf(2)));
  s = ok(durak.applyAction(s, 'p2', def(card(0, 4)), ctxOf(3)));
  expect(active(s).includes('p2')).toBe(false);
  expect(err(durak.applyAction(s, 'p2', { type: 'take' }, ctxOf(3)))).toBe('not_your_turn');
});

test('the table limit counts cards thrown in during the defence', () => {
  let s = table([
    [card(0, 1), card(2, 1)],
    [card(0, 4), card(3, 4)],
    [card(3, 1), card(1, 5)],
  ]);
  expect(s.cap).toBe(2);
  s = ok(durak.applyAction(s, 'p1', atk(card(0, 1)), ctxOf(2)));
  s = ok(durak.applyAction(s, 'p3', atk(card(3, 1)), ctxOf(3)));
  expect(err(durak.applyAction(s, 'p1', atk(card(2, 1)), ctxOf(3)))).toBe('table_full');
  expect(durak.getView(s, 'p1').moves).toBe(null); // no room left: nobody can add anything
  s = ok(durak.applyAction(s, 'p2', def(card(0, 4), 0), ctxOf(4)));
  s = ok(durak.applyAction(s, 'p2', def(card(3, 4), 1), ctxOf(4)));
  expect(s.previous?.end).toBe('beaten'); // full table, all beaten: closes at once
});

test('leaving: the other player wins, leavers rank below everyone still in', () => {
  const s = durak.onPlayerLeave(durak.init(ids(2), ctxOf(9)), 'p1', ctxOf(9));
  expect(s.phase).toBe('finished');
  const out = durak.getOutcome(s);
  expect(out?.placements.find((p) => p.playerId === 'p1')?.place).toStrictEqual(2);
  expect(out?.placements.find((p) => p.playerId === 'p2')?.place).toStrictEqual(1);

  let g = durak.init(ids(4), ctxOf(10));
  g = durak.onPlayerLeave(g, 'p2', ctxOf(10));
  g = durak.onPlayerLeave(g, 'p3', ctxOf(10));
  expect(g.phase).not.toBe('finished'); // two players are still in
  g = durak.onPlayerLeave(g, 'p4', ctxOf(10));
  expect(g.phase).toBe('finished');
  const places = Object.fromEntries((durak.getOutcome(g)?.placements ?? []).map((p) => [p.playerId, p.place]));
  expect(places.p1).toBe(1);
  expect(must(places.p4) < must(places.p3) && must(places.p3) < must(places.p2)).toBe(true); // the later you leave the better
  expect(durak.onPlayerLeave(g, 'p1', ctxOf(10))).toBe(g);
  expect(err(durak.applyAction(g, 'p1', { type: 'take' }, ctxOf(10)))).toBe('match_finished');
});

test('views do not leak hidden cards', () => {
  const s = durak.init(ids(4), ctxOf(11));
  const spectator = durak.getView(s, null);
  expect(spectator.hand).toBe(null);
  expect(spectator.moves).toBe(null);
  const json = JSON.stringify(spectator);
  for (const key of ['"hands"', '"deck"']) expect(json.includes(key)).toBe(false);
  for (let i = 0; i < 4; i++) {
    const v = durak.getView(s, must(s.players[i]));
    expect(v.hand).toStrictEqual(s.hands[i]);
    expect(must(v.seats[i]).count).toBe(6);
    expect(JSON.stringify(v).includes('"hands"')).toBe(false);
  }
  expect(spectator.trumpCard).toBe(s.deck[0]); // the trump card is public, the rest of the deck is not
});

test('a forfeit in the middle of a bout still accounts for every card', () => {
  let s = handmade([card(0, 1), card(2, 1), card(3, 4)], [card(0, 5), card(2, 2)], [card(3, 0)]);
  s = ok(durak.applyAction(s, 'p1', atk(card(0, 1)), ctxOf(8)));
  s = ok(durak.applyAction(s, 'p2', def(card(0, 5)), ctxOf(8)));
  s = durak.onPlayerLeave(s, 'p1', ctxOf(8)); // walks out with the table cards still down
  expect(s.phase).toBe('finished');
  expect(total(s)).toBe(36);
});

test('refill: the attacker draws first, the defender last, the trump card comes out last', () => {
  const s = table(
    [
      [card(0, 1)],
      [card(0, 4), card(2, 0), card(2, 1), card(3, 0), card(3, 1)],
      [card(3, 5), card(3, 6), card(3, 7), card(3, 8), card(2, 5), card(2, 6)],
    ],
    [9, 10, 11, 12, 13, 14, 15], // hearts, bottom first: 9 is the public trump card
  );
  s.cap = 5;
  let g = ok(durak.applyAction(s, 'p1', atk(card(0, 1)), ctxOf(1)));
  g = ok(durak.applyAction(g, 'p2', def(card(0, 4)), ctxOf(1)));
  expect(g.previous?.end).toBe('beaten');
  expect(g.hands[0]).toStrictEqual([15, 14, 13, 12, 11, 10]); // drawn from the top of the deck
  expect(g.hands[2]?.length).toStrictEqual(6);
  expect(g.hands[1]?.includes(9)).toBe(true); // the defender got what was left: the trump card
  expect(g.deck.length).toBe(0);
  expect(g.attacker).toBe(1); // the defender attacks next
  expect(total(g)).toBe(36);
});

test('the first bout is limited to five cards, later bouts to six', () => {
  expect(durak.init(ids(2), ctxOf(3)).cap).toBe(5);
  const s = handmade(Array.from({ length: 6 }, (_, i) => card(0, i)), Array.from({ length: 6 }, (_, i) => card(2, i)), []);
  expect(s.cap).toBe(6);
});

/** Random games: every player count, several players acting in random order, plus timeouts and surrenders. */
test('random playouts always finish with a valid outcome and conserve the 36 cards', () => {
  for (let seed = 1; seed <= 200; seed++) {
    const n = 2 + (seed % 5);
    const players = ids(n);
    const pick = mulberry32(seed * 7919);
    let s = durak.init(players, ctxOf(seed));
    let version = 0;
    for (let step = 0; step < 4000 && s.phase !== 'finished'; step++) {
      version += 1;
      const ctx = ctxOf(seed * 100_000 + version, 1_000 + version);
      const roll = pick();
      if (roll < 0.04) {
        s = timeoutRound(s, version);
      } else if (roll < 0.045) {
        s = durak.onPlayerLeave(s, must(players[Math.floor(pick() * n)]), ctx);
      } else {
        const who = must(active(s)[Math.floor(pick() * active(s).length)]); // anybody who may act, in any order
        const v = durak.getView(s, who);
        const m = must(v.moves);
        const options: Action[] = [];
        if (m.take) options.push({ type: 'take' });
        if (m.pass) options.push({ type: 'pass' });
        for (const d of m.defend) for (const c of d.cards) options.push(def(c, d.target));
        if (m.attack) {
          const legal = m.attack.cards;
          for (const c of legal) {
            options.push(atk(c));
            const pool = legal.filter((x) => x !== c && (!m.attack?.sameRank || rankOf(x) === rankOf(c)));
            const extra = pool.filter(() => pick() < 0.5).slice(0, Math.max(0, m.attack.max - 1));
            if (extra.length > 0) options.push(atk(c, ...extra));
          }
        }
        expect(options.length > 0).toBe(true);
        // Everything the server advertises is legal, and a single card it does not advertise is not.
        const hand = must(v.hand);
        if (m.attack) for (const c of hand.filter((x) => !(m.attack?.cards ?? []).includes(x))) expect(durak.applyAction(s, who, atk(c), ctx).ok).toBe(false);
        for (const d of m.defend) for (const c of hand.filter((x) => !d.cards.includes(x))) expect(durak.applyAction(s, who, def(c, d.target), ctx).ok).toBe(false);
        s = ok(durak.applyAction(s, who, must(options[Math.floor(pick() * options.length)]), ctx));
      }
      s = JSON.parse(JSON.stringify(s)) as State; // the runner stores state as JSON
      if (s.phase !== 'finished') {
        expect(total(s)).toBe(36);
        expect(active(s).length > 0).toBe(true);
        for (const id of active(s)) expect(s.status[s.players.indexOf(id)]).toBe('in');
      }
    }
    expect(s.phase, `seed ${seed} did not finish`).toBe('finished');
    const placements = must(durak.getOutcome(s)).placements;
    expect(placements.map((p) => p.playerId).sort()).toStrictEqual(players.slice().sort());
    expect(placements.every((p) => Number.isInteger(p.place) && p.place >= 1)).toBe(true);
  }
});

test('a player who left only watches, the others do not', () => {
  const g = durak.onPlayerLeave(durak.init(ids(4), ctxOf(12)), 'p2', ctxOf(12));
  expect(durak.isSpectating!(g, 'p2')).toBe(true);
  expect(durak.isSpectating!(g, 'p1')).toBe(false);
  expect(durak.isSpectating!(g, 'nobody')).toBe(false);
});
