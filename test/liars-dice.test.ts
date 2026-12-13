import { describe, expect, it } from 'vitest';
import {
  FACES,
  MAX_IDLE_TURNS,
  START_DICE,
  TURN_TIMEOUT_MS,
  isValidBid,
  liarsDice,
  lowestRaise,
  type State,
} from '../src/games/liars-dice/server.js';
import { createRng } from '../src/match/rng.js';

const ctx = (seed = 1, now = 1000) => ({ rng: createRng(seed), now });

/** A hand-made mid-round state: seat i holds dice[i]; `turn` acts next; `bid` is by the seat before. */
function table(dice: number[][], opts: { turn?: number; bid?: { seat: number; qty: number; face: number }; out?: number[]; idle?: number[] } = {}): State {
  return {
    seats: dice.map((d, i) => ({ id: String(i + 1), dice: d, idle: opts.idle?.[i] ?? 0, left: false })),
    round: 1,
    turn: opts.turn ?? 0,
    bid: opts.bid ?? null,
    out: opts.out ?? [],
    previous: null,
    phase: 'playing',
    deadline: 5000,
  };
}

const apply = (state: State, id: string, action: unknown, c = ctx()) => {
  const parsed = liarsDice.parseAction(action);
  if (!parsed) throw new Error('unparsable');
  return liarsDice.applyAction(state, id, parsed, c);
};
const ok = (res: ReturnType<typeof apply>): State => {
  if (!res.ok) throw new Error(`rejected: ${res.error}`);
  return res.state;
};

describe('bids', () => {
  it('must raise the quantity, or the face at the same quantity, within the dice on the table', () => {
    const prev = { qty: 3, face: 4 };
    expect(isValidBid(prev, { qty: 4, face: 1 }, 10)).toBe(true);
    expect(isValidBid(prev, { qty: 3, face: 5 }, 10)).toBe(true);
    expect(isValidBid(prev, { qty: 3, face: 4 }, 10)).toBe(false);
    expect(isValidBid(prev, { qty: 3, face: 2 }, 10)).toBe(false);
    expect(isValidBid(prev, { qty: 2, face: 6 }, 10)).toBe(false);
    expect(isValidBid(prev, { qty: 11, face: 1 }, 10)).toBe(false);
    expect(isValidBid(null, { qty: 1, face: 1 }, 10)).toBe(true);
    expect(isValidBid(null, { qty: 1, face: 7 }, 10)).toBe(false);
    expect(isValidBid(null, { qty: 0, face: 3 }, 10)).toBe(false);
  });

  it('has a smallest raise, which runs out at the top', () => {
    expect(lowestRaise(null, 10)).toEqual({ qty: 1, face: 1 });
    expect(lowestRaise({ qty: 3, face: 4 }, 10)).toEqual({ qty: 3, face: 5 });
    expect(lowestRaise({ qty: 3, face: FACES }, 10)).toEqual({ qty: 4, face: 1 });
    expect(lowestRaise({ qty: 10, face: FACES }, 10)).toBeNull();
  });
});

describe('liars-dice', () => {
  it('deals everybody five dice, shuffles the seats and gives a deadline', () => {
    const s = liarsDice.init(['1', '2', '3'], ctx(7, 1000));
    expect(s.seats.map((x) => x.id).sort()).toEqual(['1', '2', '3']);
    for (const seat of s.seats) {
      expect(seat.dice).toHaveLength(START_DICE);
      expect(seat.dice.every((d) => d >= 1 && d <= FACES)).toBe(true);
    }
    expect(liarsDice.getTurn(s)).toEqual({ active: [s.seats[0]!.id], deadline: 1000 + TURN_TIMEOUT_MS });
  });

  it('is deterministic for a seed', () => {
    expect(liarsDice.init(['1', '2', '3'], ctx(5))).toEqual(liarsDice.init(['1', '2', '3'], ctx(5)));
  });

  it('parses only well-formed actions', () => {
    expect(liarsDice.parseAction({ type: 'bid', qty: 2, face: 3, evil: 1 })).toEqual({ type: 'bid', qty: 2, face: 3 });
    expect(liarsDice.parseAction({ type: 'call' })).toEqual({ type: 'call' });
    for (const bad of [null, 5, 'x', {}, { type: 'bid' }, { type: 'bid', qty: 0, face: 1 }, { type: 'bid', qty: 2, face: 7 }, { type: 'bid', qty: 2.5, face: 1 }, { type: 'bid', qty: '2', face: 1 }, { type: 'bid', qty: 99, face: 1 }, { type: 'raise', qty: 1, face: 1 }]) {
      expect(liarsDice.parseAction(bad)).toBeNull();
    }
  });

  it('enforces turn order, legal bids and calls only on a bid', () => {
    const s = table([[1, 2], [3, 4]], { turn: 0 });
    expect(apply(s, '2', { type: 'bid', qty: 1, face: 1 })).toEqual({ ok: false, error: 'not_your_turn' });
    expect(apply(s, '9', { type: 'call' })).toEqual({ ok: false, error: 'not_your_turn' });
    expect(apply(s, '1', { type: 'call' })).toEqual({ ok: false, error: 'no_bid' });
    expect(apply(s, '1', { type: 'bid', qty: 5, face: 1 })).toEqual({ ok: false, error: 'bad_bid' });

    const after = ok(apply(s, '1', { type: 'bid', qty: 2, face: 3 }));
    expect(after.turn).toBe(1);
    expect(after.bid).toEqual({ seat: 0, qty: 2, face: 3 });
    expect(apply(after, '2', { type: 'bid', qty: 2, face: 3 })).toEqual({ ok: false, error: 'bad_bid' });
    expect(apply(after, '2', { type: 'bid', qty: 2, face: 4 }).ok).toBe(true);
  });

  it('does not mutate the previous state', () => {
    const s = table([[1, 2], [3, 4]]);
    const snapshot = JSON.stringify(s);
    apply(s, '1', { type: 'bid', qty: 1, face: 2 });
    expect(JSON.stringify(s)).toBe(snapshot);
  });

  it('a true bid costs the caller a die, who then opens the next round', () => {
    // Three 3s on the table; the bid of two 3s is true.
    const s = table([[3, 3, 5], [3, 1, 2], [4, 4]], { turn: 1, bid: { seat: 0, qty: 2, face: 3 } });
    const next = ok(apply(s, '2', { type: 'call' }));
    expect(next.seats[1]!.dice).toHaveLength(2);
    expect(next.seats[0]!.dice).toHaveLength(3);
    expect(next.turn).toBe(1);
    expect(next.bid).toBeNull();
    expect(next.round).toBe(2);
    expect(next.previous).toMatchObject({ bidder: '1', caller: '2', qty: 2, face: 3, count: 3, loser: '2' });
    expect(next.previous?.dice).toEqual({ '1': [3, 3, 5], '2': [3, 1, 2], '3': [4, 4] });
  });

  it('a false bid costs the bidder a die', () => {
    const s = table([[1, 2, 5], [3, 1], [4, 4]], { turn: 1, bid: { seat: 0, qty: 3, face: 6 } });
    const next = ok(apply(s, '2', { type: 'call' }));
    expect(next.seats[0]!.dice).toHaveLength(2);
    expect(next.turn).toBe(0);
    expect(next.previous).toMatchObject({ count: 0, loser: '1' });
  });

  it('a bid of exactly the count is true', () => {
    const s = table([[6, 2], [6, 1]], { turn: 1, bid: { seat: 0, qty: 2, face: 6 } });
    expect(ok(apply(s, '2', { type: 'call' })).previous?.loser).toBe('2');
  });

  it('rerolls every die of the new round, keeping the counts', () => {
    const s = table([[3, 3, 3], [3, 3, 3]], { turn: 1, bid: { seat: 0, qty: 9, face: 1 } });
    const next = ok(apply(s, '2', { type: 'call' }, ctx(3)));
    expect(next.seats.map((x) => x.dice.length)).toEqual([2, 3]);
    expect(next.seats.flatMap((x) => x.dice).every((d) => d >= 1 && d <= FACES)).toBe(true);
  });

  it('a player who loses the last die is out; the next seat opens', () => {
    const s = table([[1], [2, 3], [4]], { turn: 2, bid: { seat: 0, qty: 3, face: 6 } });
    const next = ok(apply(s, '3', { type: 'call' })); // bid is false: seat 0 loses its only die
    expect(next.out).toEqual([0]);
    expect(next.seats[0]!.dice).toEqual([]);
    expect(next.turn).toBe(1);
    expect(next.phase).toBe('playing');
    expect(liarsDice.isSpectating!(next, '1')).toBe(true);
    expect(liarsDice.isSpectating!(next, '2')).toBe(false);
  });

  it('the last player standing wins and everybody is ranked once, latest out best', () => {
    // Seat 2 is already out; seats 0 and 1 have one die each.
    const s = table([[1], [2], []], { turn: 1, bid: { seat: 0, qty: 2, face: 5 }, out: [2] });
    const done = ok(apply(s, '2', { type: 'call' })); // false: seat 0 loses its die
    expect(done.phase).toBe('finished');
    expect(liarsDice.getTurn(done)).toEqual({ active: [], deadline: null });
    const outcome = liarsDice.getOutcome(done)!;
    expect(outcome.placements).toEqual([
      { playerId: '1', place: 2 },
      { playerId: '2', place: 1 },
      { playerId: '3', place: 3 },
    ]);
    expect(outcome.stats).toEqual({ '1': { diceLeft: 0 }, '2': { diceLeft: 1 }, '3': { diceLeft: 0 } });
    expect(apply(done, '2', { type: 'call' })).toEqual({ ok: false, error: 'match_finished' });
    expect(liarsDice.getView(done, '2').winner).toBe('2');
  });

  it('getOutcome is null while playing', () => {
    expect(liarsDice.getOutcome(table([[1], [2]]))).toBeNull();
  });

  it('shows a player only their own dice, and nobody a hidden die', () => {
    const s = table([[1, 2], [3, 4]], { turn: 1, bid: { seat: 0, qty: 1, face: 1 } });
    const v = liarsDice.getView(s, '1');
    expect(v.yourDice).toEqual([1, 2]);
    expect(v.seats).toEqual([
      { id: '1', dice: 2, out: false, left: false },
      { id: '2', dice: 2, out: false, left: false },
    ]);
    expect(v.bid).toEqual({ by: '1', qty: 1, face: 1 });
    expect(v.total).toBe(4);
    expect(v.turn).toBe('2');
    expect(JSON.stringify(liarsDice.getView(s, '2'))).not.toContain('"yourDice":[1,2]');
    const spectator = liarsDice.getView(s, null);
    expect(spectator.you).toBeNull();
    expect(spectator.yourDice).toEqual([]);
    expect(JSON.stringify(spectator)).not.toContain('[1,2]');
  });

  it('timeout: the smallest raise, or a call when none is left', () => {
    const open = table([[1, 2], [3, 4]], { turn: 0 });
    const raised = liarsDice.onTimeout(open, '1', ctx());
    expect(raised.bid).toEqual({ seat: 0, qty: 1, face: 1 });
    expect(raised.seats[0]!.idle).toBe(1);
    expect(raised.turn).toBe(1);

    const top = table([[1, 2], [3, 4]], { turn: 1, bid: { seat: 0, qty: 4, face: FACES } });
    const called = liarsDice.onTimeout(top, '2', ctx());
    expect(called.previous).toMatchObject({ caller: '2', loser: '1' }); // 0 sixes: the bid was false
  });

  it('timeout of someone who is not on turn changes nothing', () => {
    const s = table([[1, 2], [3, 4]], { turn: 0 });
    expect(liarsDice.onTimeout(s, '2', ctx())).toBe(s);
  });

  it(`${MAX_IDLE_TURNS} timeouts in a row count as leaving`, () => {
    let s = table([[1, 2], [3, 4], [5, 6]], { turn: 0, idle: [MAX_IDLE_TURNS - 1, 0, 0] });
    s = liarsDice.onTimeout(s, '1', ctx());
    expect(s.seats[0]!.left).toBe(true);
    expect(s.out).toEqual([0]);
    expect(s.turn).toBe(1);
    expect(s.bid).toBeNull();
  });

  it('an action resets the idle count', () => {
    const s = table([[1, 2], [3, 4]], { turn: 0, idle: [1, 0] });
    expect(ok(apply(s, '1', { type: 'bid', qty: 1, face: 2 })).seats[0]!.idle).toBe(0);
  });

  it('leaving ends the round: the others roll again with no bid, and the match ends with one left', () => {
    const s = table([[1, 2], [3, 4], [5, 6]], { turn: 1, bid: { seat: 0, qty: 1, face: 1 } });
    const left = liarsDice.onPlayerLeave(s, '1', ctx());
    expect(left.out).toEqual([0]);
    expect(left.bid).toBeNull();
    expect(left.turn).toBe(1);
    expect(left.seats.map((x) => x.dice.length)).toEqual([0, 2, 2]);

    const done = liarsDice.onPlayerLeave(left, '2', ctx());
    expect(done.phase).toBe('finished');
    expect(liarsDice.getOutcome(done)!.placements).toEqual([
      { playerId: '1', place: 3 },
      { playerId: '2', place: 2 },
      { playerId: '3', place: 1 },
    ]);
  });

  it('leaving twice, or after being knocked out, changes nothing', () => {
    const s = table([[1], [2, 3]], { turn: 1, out: [], bid: { seat: 0, qty: 1, face: 1 } });
    const left = liarsDice.onPlayerLeave(s, '1', ctx());
    expect(left.phase).toBe('finished');
    expect(liarsDice.onPlayerLeave(left, '1', ctx())).toBe(left);
    const out = table([[], [2, 3], [4]], { out: [0] });
    expect(liarsDice.onPlayerLeave(out, '1', ctx())).toBe(out);
    expect(liarsDice.onPlayerLeave(s, '404', ctx())).toBe(s);
  });

  it('a whole match of random legal play always ends with a full ranking', () => {
    for (let seed = 1; seed <= 25; seed++) {
      const n = 2 + (seed % 5);
      const players = Array.from({ length: n }, (_, i) => String(i + 1));
      const rng = createRng(seed * 7);
      let s = liarsDice.init(players, ctx(seed));
      for (let step = 0; step < 2000 && s.phase === 'playing'; step++) {
        const [id] = liarsDice.getTurn(s).active;
        const total = liarsDice.getView(s, null).total;
        const raise = lowestRaise(s.bid, total);
        const wantCall = s.bid !== null && (raise === null || rng.next() < 0.35);
        const action = wantCall ? { type: 'call' as const } : { type: 'bid' as const, ...raise! };
        s = ok(liarsDice.applyAction(s, id!, action, ctx(seed + step, 1000 + step)));
      }
      expect(s.phase).toBe('finished');
      const outcome = liarsDice.getOutcome(s)!;
      expect(outcome.placements.map((p) => p.playerId).sort()).toEqual(players);
      expect(outcome.placements.filter((p) => p.place === 1)).toHaveLength(1);
      expect(new Set(outcome.placements.map((p) => p.place)).size).toBe(n);
    }
  });
});
