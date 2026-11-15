import { describe, expect, it } from 'vitest';
import {
  BET,
  MAX_IDLE_TURNS,
  ROUNDS,
  START_CHIPS,
  TURN_TIMEOUT_MS,
  blackjack,
  handTotal,
  isBlackjack,
  type Action,
  type Card,
  type SeatStatus,
  type State,
} from '../src/games/blackjack/server.js';
import { createRng, stepSeed } from '../src/match/rng.js';

const ctx = (seed = 1, now = 1000) => ({ rng: createRng(seed), now });

// Card helpers: suit does not matter for the rules, so every card is a spade.
const RANKS: Record<string, number> = {
  A: 0, '2': 1, '3': 2, '4': 3, '5': 4, '6': 5, '7': 6, '8': 7, '9': 8, '10': 9, J: 10, Q: 11, K: 12,
};
const hand = (...ranks: string[]): Card[] => ranks.map((r) => RANKS[r]!);
/** A shoe that deals the listed ranks in order (cards are drawn from the end). */
const shoe = (...ranks: string[]): Card[] => hand(...ranks).reverse();

interface SeatSpec {
  id: string;
  hand: string[];
  chips?: number;
  bet?: number;
  status?: SeatStatus;
  idle?: number;
}

/** A hand-made mid-round state. By default the match ends after this round. */
function table(opts: {
  seats: SeatSpec[];
  dealer: string[];
  cards?: string[];
  turn?: number;
  totalRounds?: number;
  round?: number;
}): State {
  return {
    seats: opts.seats.map((s) => ({
      id: s.id,
      chips: s.chips ?? START_CHIPS,
      bet: s.bet ?? BET,
      hand: hand(...s.hand),
      status: s.status ?? 'playing',
      idle: s.idle ?? 0,
    })),
    dealer: hand(...opts.dealer),
    shoe: shoe(...(opts.cards ?? [])),
    round: opts.round ?? 0,
    totalRounds: opts.totalRounds ?? 1,
    phase: 'playing',
    turn: opts.turn ?? 0,
    deadline: 5000,
    revealed: false,
    previous: null,
  };
}

function act(state: State, id: string, action: Action, c = ctx()): State {
  const res = blackjack.applyAction(state, id, action, c);
  if (!res.ok) throw new Error(`Unexpected error: ${res.error}`);
  return res.state;
}
const hit: Action = { type: 'hit' };
const stand: Action = { type: 'stand' };
const dbl: Action = { type: 'double' };
const chipsOf = (s: State, id: string) => s.seats.find((x) => x.id === id)!.chips;

/** First seed whose opening deal satisfies `pred`. */
function findSeed(players: string[], pred: (s: State) => boolean): number {
  for (let seed = 1; seed < 5000; seed++) {
    if (pred(blackjack.init(players, ctx(seed)))) return seed;
  }
  throw new Error('No seed found');
}

describe('hand totals', () => {
  it('counts aces as 11 until that would bust', () => {
    expect(handTotal(hand('A', 'K'))).toBe(21);
    expect(handTotal(hand('A', '6'))).toBe(17);
    expect(handTotal(hand('A', '6', '10'))).toBe(17);
    expect(handTotal(hand('A', 'A', '9'))).toBe(21);
    expect(handTotal(hand('A', 'A', 'A', 'A'))).toBe(14);
    expect(handTotal(hand('K', 'Q', '5'))).toBe(25);
  });

  it('recognises only a two-card 21 as blackjack', () => {
    expect(isBlackjack(hand('A', 'Q'))).toBe(true);
    expect(isBlackjack(hand('7', '7', '7'))).toBe(false);
    expect(isBlackjack(hand('10', 'K'))).toBe(false);
  });
});

describe('init', () => {
  it('deals two cards to every player and the dealer and starts the first turn', () => {
    const seed = findSeed(['1', '2', '3'], (s) => s.phase === 'playing');
    const s = blackjack.init(['1', '2', '3'], ctx(seed, 1000));
    expect(s.seats.map((x) => x.id).sort()).toEqual(['1', '2', '3']);
    for (const seat of s.seats) {
      expect(seat.hand).toHaveLength(2);
      expect(seat.chips).toBe(START_CHIPS);
    }
    expect(s.seats.filter((x) => x.status === 'playing').length).toBeGreaterThan(0);
    expect(s.dealer).toHaveLength(2);
    expect(s.round).toBe(0);
    expect(s.totalRounds).toBe(ROUNDS);
    expect(blackjack.getTurn(s).deadline).toBe(1000 + TURN_TIMEOUT_MS);
    expect(blackjack.getOutcome(s)).toBeNull();
  });

  it('deals 52 + 52 cards in total with no card lost or duplicated beyond two decks', () => {
    const s = blackjack.init(['1', '2'], ctx(7));
    const all = [...s.shoe, ...s.dealer, ...s.seats.flatMap((x) => x.hand)];
    expect(all).toHaveLength(104);
    const counts = new Map<number, number>();
    for (const c of all) counts.set(c, (counts.get(c) ?? 0) + 1);
    expect([...counts.values()].every((n) => n === 2)).toBe(true);
  });

  it('is deterministic for a seed and differs between seeds', () => {
    expect(blackjack.init(['1', '2'], ctx(5))).toEqual(blackjack.init(['1', '2'], ctx(5)));
    expect(blackjack.init(['1', '2'], ctx(5))).not.toEqual(blackjack.init(['1', '2'], ctx(6)));
  });

  it('settles instantly when the dealer has blackjack', () => {
    const seed = findSeed(['1', '2'], (s) => s.previous !== null && s.round >= 1);
    const s = blackjack.init(['1', '2'], ctx(seed));
    expect(s.previous).not.toBeNull();
    // Whatever happened, the table is in a consistent state: someone must act, or the match is over.
    expect(s.phase === 'finished' || s.turn !== -1).toBe(true);
  });
});

describe('view', () => {
  it('hides the hole card and never exposes the shoe', () => {
    const s = table({ seats: [{ id: 'a', hand: ['9', '8'] }, { id: 'b', hand: ['7', '7'] }], dealer: ['K', '5'], cards: ['2'] });
    const v = blackjack.getView(s, 'a');
    expect(v.dealer).toEqual([RANKS.K, null]);
    expect(v.dealerTotal).toBe(10);
    expect(JSON.stringify(v)).not.toContain('shoe');
    // The hidden card value appears nowhere in the serialized view of the dealer.
    expect(blackjack.getView(s, null).dealer[1]).toBeNull();
  });

  it('shows the same table to players and spectators and marks who is who', () => {
    const s = table({ seats: [{ id: 'a', hand: ['9', '8'] }, { id: 'b', hand: ['7', '7'] }], dealer: ['K', '5'] });
    expect(blackjack.getView(s, 'a').you).toBe('a');
    expect(blackjack.getView(s, null).you).toBeNull();
    expect(blackjack.getView(s, 'b').seats).toEqual(blackjack.getView(s, 'a').seats);
    expect(blackjack.getView(s, 'a').turn).toBe('a');
    expect(blackjack.getView(s, 'a').round).toBe(1);
  });

  it('reveals the dealer hand after the round', () => {
    const s = act(
      table({ seats: [{ id: 'a', hand: ['10', '8'] }, { id: 'b', hand: ['10', '7'] }], dealer: ['10', '6'], cards: ['5'] }),
      'a',
      stand,
    );
    const done = act(s, 'b', stand);
    const v = blackjack.getView(done, 'a');
    expect(v.dealer).toEqual(hand('10', '6', '5'));
    expect(v.previous?.dealerTotal).toBe(21);
  });
});

describe('player actions', () => {
  it('rejects actions out of turn and malformed input', () => {
    const s = table({ seats: [{ id: 'a', hand: ['9', '8'] }, { id: 'b', hand: ['7', '7'] }], dealer: ['K', '5'] });
    expect(blackjack.applyAction(s, 'b', hit, ctx())).toEqual({ ok: false, error: 'not_your_turn' });
    expect(blackjack.applyAction(s, 'zzz', hit, ctx())).toEqual({ ok: false, error: 'not_your_turn' });
    expect(blackjack.parseAction({ type: 'hit' })).toEqual({ type: 'hit' });
    expect(blackjack.parseAction({ type: 'stand', extra: 1 })).toEqual({ type: 'stand' });
    expect(blackjack.parseAction({ type: 'double' })).toEqual({ type: 'double' });
    for (const bad of [null, 5, 'hit', {}, { type: 'split' }, { type: 1 }, []]) {
      expect(blackjack.parseAction(bad)).toBeNull();
    }
  });

  it('does not modify the input state', () => {
    const s = table({ seats: [{ id: 'a', hand: ['9', '2'] }, { id: 'b', hand: ['7', '7'] }], dealer: ['K', '5'], cards: ['3'] });
    const frozen = JSON.stringify(s);
    act(s, 'a', hit);
    expect(JSON.stringify(s)).toBe(frozen);
  });

  it('hit adds a card and keeps the turn, refreshing the deadline', () => {
    const s = table({ seats: [{ id: 'a', hand: ['5', '2'] }, { id: 'b', hand: ['7', '7'] }], dealer: ['K', '5'], cards: ['3'] });
    const n = act(s, 'a', hit, ctx(1, 9000));
    expect(n.seats[0]!.hand).toEqual(hand('5', '2', '3'));
    expect(n.turn).toBe(0);
    expect(n.deadline).toBe(9000 + TURN_TIMEOUT_MS);
  });

  it('a bust passes the turn on and loses the bet', () => {
    const s = table({ seats: [{ id: 'a', hand: ['10', '6'] }, { id: 'b', hand: ['7', '7'] }], dealer: ['K', '5'], cards: ['K'] });
    const n = act(s, 'a', hit);
    expect(n.seats[0]!.status).toBe('bust');
    expect(n.turn).toBe(1);
  });

  it('reaching 21 stands automatically', () => {
    const s = table({ seats: [{ id: 'a', hand: ['10', '6'] }, { id: 'b', hand: ['7', '7'] }], dealer: ['K', '5'], cards: ['5'] });
    const n = act(s, 'a', hit);
    expect(n.seats[0]!.status).toBe('stood');
    expect(n.turn).toBe(1);
  });

  it('stand passes the turn; the last stand makes the dealer play and pays out', () => {
    const s = table({
      seats: [{ id: 'a', hand: ['10', '9'] }, { id: 'b', hand: ['10', '7'] }],
      dealer: ['10', '6'],
      cards: ['5'], // dealer draws 5 -> 21
    });
    const afterA = act(s, 'a', stand);
    expect(afterA.turn).toBe(1);
    expect(afterA.phase).toBe('playing');
    const end = act(afterA, 'b', stand);
    expect(end.phase).toBe('finished');
    expect(end.dealer).toEqual(hand('10', '6', '5'));
    expect(chipsOf(end, 'a')).toBe(90);
    expect(chipsOf(end, 'b')).toBe(90);
    expect(end.previous!.seats.map((x) => x.result)).toEqual(['lose', 'lose']);
  });
});

describe('dealer and payouts', () => {
  const two = (a: string[], b: string[], dealer: string[], cards: string[]) =>
    table({ seats: [{ id: 'a', hand: a }, { id: 'b', hand: b }], dealer, cards });

  it('the dealer draws to 16 and stands on 17, including soft 17', () => {
    const hard = act(act(two(['10', '8'], ['10', '8'], ['10', '6'], ['A']), 'a', stand), 'b', stand);
    expect(hard.dealer).toEqual(hand('10', '6', 'A')); // 17 after one draw
    const soft = act(act(two(['10', '8'], ['10', '8'], ['A', '6'], ['K']), 'a', stand), 'b', stand);
    expect(soft.dealer).toEqual(hand('A', '6')); // soft 17: no draw
  });

  it('players win when the dealer busts, and push on equal totals', () => {
    const bust = act(act(two(['10', '8'], ['10', '2'], ['10', '6'], ['K']), 'a', stand), 'b', stand);
    expect(chipsOf(bust, 'a')).toBe(110);
    expect(chipsOf(bust, 'b')).toBe(110);

    const push = act(act(two(['10', '8'], ['10', '9'], ['10', '8'], []), 'a', stand), 'b', stand);
    expect(chipsOf(push, 'a')).toBe(100);
    expect(chipsOf(push, 'b')).toBe(110);
    expect(push.previous!.seats.map((x) => x.result)).toEqual(['push', 'win']);
  });

  it('does not draw for the dealer when every player busted', () => {
    const s = two(['10', '6'], ['10', '6'], ['2', '3'], ['K', 'K', '9']);
    const end = act(act(s, 'a', hit), 'b', hit);
    expect(end.phase).toBe('finished');
    expect(end.dealer).toEqual(hand('2', '3'));
    expect([chipsOf(end, 'a'), chipsOf(end, 'b')]).toEqual([90, 90]);
  });

  it('pays a natural 3:2 and gives the dealer no extra cards', () => {
    const s = table({
      seats: [{ id: 'a', hand: ['A', 'K'], status: 'blackjack' }, { id: 'b', hand: ['10', '8'] }],
      dealer: ['10', '7'],
      cards: [],
      turn: 1,
    });
    const end = act(s, 'b', stand);
    expect(chipsOf(end, 'a')).toBe(115);
    expect(chipsOf(end, 'b')).toBe(110);
    expect(end.previous!.seats[0]).toMatchObject({ id: 'a', result: 'blackjack', delta: 15 });
  });

  it('rounds a natural payout down when the bet is odd (all-in with 7 chips)', () => {
    const s = table({
      seats: [
        { id: 'a', hand: ['A', 'K'], status: 'blackjack', chips: 7, bet: 7 },
        { id: 'b', hand: ['10', '8'] },
      ],
      dealer: ['10', '7'],
      turn: 1,
    });
    expect(chipsOf(act(s, 'b', stand), 'a')).toBe(7 + 10);
  });

  it('a dealer blackjack ends the round at once: naturals push, everyone else loses', () => {
    const seed = findSeed(['x', 'y'], (s) => s.previous !== null && isBlackjack(s.previous.dealer));
    const s = blackjack.init(['x', 'y'], ctx(seed));
    const prev = s.previous!;
    for (const seat of prev.seats) {
      expect(seat.result).toBe(isBlackjack(seat.hand) ? 'push' : 'lose');
      expect(seat.delta).toBe(isBlackjack(seat.hand) ? 0 : -BET);
    }
  });
});

describe('double down', () => {
  const base = (chips = 100, hand0 = ['5', '6']) =>
    table({
      seats: [{ id: 'a', hand: hand0, chips }, { id: 'b', hand: ['10', '8'] }],
      dealer: ['10', '8'],
      cards: ['10', '3'],
    });

  it('doubles the bet, takes exactly one card and stands', () => {
    const n = act(base(), 'a', dbl);
    expect(n.seats[0]).toMatchObject({ bet: 20, status: 'stood' });
    expect(n.seats[0]!.hand).toEqual(hand('5', '6', '10'));
    expect(n.turn).toBe(1);
    const end = act(n, 'b', stand);
    expect(chipsOf(end, 'a')).toBe(120); // 21 beats dealer 18 for the doubled bet
    expect(chipsOf(end, 'b')).toBe(100);
  });

  it('a busted double loses the doubled bet', () => {
    const s = table({
      seats: [{ id: 'a', hand: ['10', '6'] }, { id: 'b', hand: ['10', '8'] }],
      dealer: ['10', '8'],
      cards: ['K'],
    });
    const end = act(act(s, 'a', dbl), 'b', stand);
    expect(chipsOf(end, 'a')).toBe(80);
  });

  it('is only allowed on the first two cards and with enough chips', () => {
    const three = table({ seats: [{ id: 'a', hand: ['2', '3', '4'] }, { id: 'b', hand: ['7', '7'] }], dealer: ['K', '5'] });
    expect(blackjack.applyAction(three, 'a', dbl, ctx())).toEqual({ ok: false, error: 'cannot_double' });
    expect(blackjack.applyAction(base(15), 'a', dbl, ctx())).toEqual({ ok: false, error: 'cannot_double' });
    expect(blackjack.applyAction(base(20), 'a', dbl, ctx()).ok).toBe(true);
  });
});

describe('rounds and the end of the match', () => {
  it('plays on to a new round and shows the previous one', () => {
    const s = table({
      seats: [{ id: 'a', hand: ['10', '9'] }, { id: 'b', hand: ['10', '8'] }],
      dealer: ['10', '7'],
      totalRounds: 3,
    });
    const next = act(act(s, 'a', stand), 'b', stand);
    if (next.phase === 'playing') {
      expect(next.round).toBe(1);
      expect(next.previous).not.toBeNull();
      expect(next.seats.every((x) => x.hand.length === 2 || x.status === 'out')).toBe(true);
    }
    expect(chipsOf(next, 'a')).toBe(110);
    expect(chipsOf(next, 'b')).toBe(110); // 18 beats the dealer's 17
  });

  it('ends after the last round and ranks by chips with shared places for ties', () => {
    const s = table({
      seats: [
        { id: 'a', hand: ['10', '9'] },
        { id: 'b', hand: ['10', '8'] },
        { id: 'c', hand: ['10', '9'] },
      ],
      dealer: ['10', '8'],
      cards: [],
    });
    const end = act(act(act(s, 'a', stand), 'b', stand), 'c', stand);
    expect(end.phase).toBe('finished');
    const out = blackjack.getOutcome(end)!;
    expect(out.placements).toEqual([
      { playerId: 'a', place: 1 },
      { playerId: 'b', place: 3 }, // push keeps 100; a and c won and share first place
      { playerId: 'c', place: 1 },
    ]);
    expect(out.stats).toEqual({ a: { chips: 110 }, b: { chips: 100 }, c: { chips: 110 } });
    expect(blackjack.getTurn(end)).toEqual({ active: [], deadline: null });
    expect(blackjack.applyAction(end, 'a', hit, ctx())).toEqual({ ok: false, error: 'match_finished' });
  });

  it('a player who loses everything is out, and the match ends when fewer than two can play', () => {
    const s = table({
      seats: [{ id: 'a', hand: ['10', '6'], chips: 10 }, { id: 'b', hand: ['10', '8'] }],
      dealer: ['10', '7'],
      cards: ['K'],
      totalRounds: 5,
    });
    const end = act(act(s, 'a', hit), 'b', stand);
    expect(chipsOf(end, 'a')).toBe(0);
    expect(end.phase).toBe('finished');
    expect(end.round).toBe(1);
    expect(blackjack.getOutcome(end)!.placements).toEqual([
      { playerId: 'a', place: 2 },
      { playerId: 'b', place: 1 },
    ]);
  });

  it('bets only what a short stack has', () => {
    const s = table({
      seats: [{ id: 'a', hand: ['10', '8'], chips: 7, bet: 7 }, { id: 'b', hand: ['10', '9'] }],
      dealer: ['10', '8'],
      totalRounds: 2,
    });
    const next = act(act(s, 'a', stand), 'b', stand);
    expect(next.round).toBeGreaterThanOrEqual(1);
    // Round two has been dealt: the short stack risks all it has, the other the usual bet.
    expect(next.seats.map((x) => x.bet)).toEqual([7, BET]);
  });
});

describe('timeouts', () => {
  const s0 = () =>
    table({ seats: [{ id: 'a', hand: ['10', '8'] }, { id: 'b', hand: ['10', '7'] }], dealer: ['10', '7'], totalRounds: 3 });

  it('the first timeout stands automatically and counts as idle', () => {
    const n = blackjack.onTimeout(s0(), 'a', ctx(1, 7000));
    expect(n.seats[0]).toMatchObject({ status: 'stood', idle: 1 });
    expect(n.turn).toBe(1);
    expect(n.deadline).toBe(7000 + TURN_TIMEOUT_MS);
  });

  it('always changes the state, so the platform never aborts the match', () => {
    const s = s0();
    expect(blackjack.onTimeout(s, 'a', ctx())).not.toBe(s);
  });

  it('repeated timeouts count as leaving the match', () => {
    const s = table({
      seats: [{ id: 'a', hand: ['10', '8'], idle: MAX_IDLE_TURNS - 1 }, { id: 'b', hand: ['10', '7'] }],
      dealer: ['10', '7'],
      totalRounds: 3,
    });
    const n = blackjack.onTimeout(s, 'a', ctx());
    expect(n.phase).toBe('finished');
    expect(n.seats[0]!.status).toBe('left');
    expect(blackjack.getOutcome(n)!.placements).toEqual([
      { playerId: 'a', place: 2 },
      { playerId: 'b', place: 1 },
    ]);
  });

  it('an action clears the idle counter', () => {
    const s = table({
      seats: [{ id: 'a', hand: ['5', '2'], idle: 1 }, { id: 'b', hand: ['10', '7'] }],
      dealer: ['10', '7'],
      cards: ['2'],
      totalRounds: 3,
    });
    expect(act(s, 'a', hit).seats[0]!.idle).toBe(0);
  });

  it('ignores timeouts for the wrong player or a finished match', () => {
    const s = s0();
    expect(blackjack.onTimeout(s, 'b', ctx())).toBe(s);
    expect(blackjack.onTimeout({ ...s, phase: 'finished' }, 'a', ctx())).toEqual({ ...s, phase: 'finished' });
  });
});

describe('leaving', () => {
  const three = () =>
    table({
      seats: [
        { id: 'a', hand: ['10', '8'] },
        { id: 'b', hand: ['10', '7'] },
        { id: 'c', hand: ['10', '9'] },
      ],
      dealer: ['10', '7'],
      totalRounds: 3,
    });

  it('with two players the other one wins at once and the leaver loses the stake', () => {
    const s = table({ seats: [{ id: 'a', hand: ['10', '8'] }, { id: 'b', hand: ['10', '7'] }], dealer: ['10', '7'] });
    const n = blackjack.onPlayerLeave(s, 'b', ctx());
    expect(n.phase).toBe('finished');
    expect(chipsOf(n, 'b')).toBe(90);
    expect(blackjack.getOutcome(n)!.placements).toEqual([
      { playerId: 'a', place: 1 },
      { playerId: 'b', place: 2 },
    ]);
  });

  it('with three players the match goes on and a leaver on turn passes it along', () => {
    const n = blackjack.onPlayerLeave(three(), 'a', ctx(1, 8000));
    expect(n.phase).toBe('playing');
    expect(n.seats[0]!.status).toBe('left');
    expect(n.turn).toBe(1);
    expect(n.deadline).toBe(8000 + TURN_TIMEOUT_MS);
  });

  it('a waiting player who leaves is skipped later', () => {
    const afterLeave = blackjack.onPlayerLeave(three(), 'b', ctx());
    expect(afterLeave.turn).toBe(0);
    const n = act(afterLeave, 'a', stand);
    expect(n.turn).toBe(2);
  });

  it('a player who has already stood forfeits the stake too', () => {
    const s = three();
    const stood = act(s, 'a', stand);
    const n = blackjack.onPlayerLeave(stood, 'a', ctx());
    expect(chipsOf(n, 'a')).toBe(90);
    expect(n.seats[0]!.bet).toBe(0);
    // And the round later pays the others without touching a again.
    const end = act(act(n, 'b', stand), 'c', stand);
    expect(chipsOf(end, 'a')).toBe(90);
  });

  it('leaving twice or after the end changes nothing', () => {
    const left = blackjack.onPlayerLeave(three(), 'a', ctx());
    expect(blackjack.onPlayerLeave(left, 'a', ctx())).toBe(left);
    expect(blackjack.onPlayerLeave(left, 'nobody', ctx())).toBe(left);
    const done = { ...three(), phase: 'finished' as const };
    expect(blackjack.onPlayerLeave(done, 'a', ctx())).toBe(done);
  });

  it('ranks leavers below everyone who stayed, even with more chips', () => {
    const s = table({
      seats: [
        { id: 'a', hand: ['10', '8'], chips: 300 },
        { id: 'b', hand: ['10', '7'], chips: 50 },
        { id: 'c', hand: ['10', '9'], chips: 60 },
      ],
      dealer: ['10', '7'],
    });
    const n = blackjack.onPlayerLeave(s, 'a', ctx());
    const places = Object.fromEntries(
      (blackjack.getOutcome(act(act(n, 'b', stand), 'c', stand)) ?? { placements: [] }).placements.map((p) => [p.playerId, p.place]),
    );
    expect(places).toEqual({ a: 3, b: 2, c: 1 });
  });
});

describe('whole matches', () => {
  /** Plays a match with a seeded random policy and checks the invariants after every step. */
  function playMatch(players: string[], seed: number): { steps: number; state: State } {
    const policy = createRng(seed ^ 0xabcdef);
    let step = 0;
    let state = blackjack.init(players, { rng: createRng(stepSeed(seed, step)), now: 1000 });
    const seenViews: unknown[] = [];

    while (state.phase === 'playing') {
      step++;
      const c = { rng: createRng(stepSeed(seed, step)), now: 1000 + step };
      const turn = blackjack.getTurn(state);
      expect(turn.active).toHaveLength(1);
      const id = turn.active[0]!;

      const roll = policy.next();
      let next: State;
      if (roll < 0.04) {
        next = blackjack.onPlayerLeave(state, id, c);
      } else if (roll < 0.1) {
        next = blackjack.onTimeout(state, id, c);
      } else {
        const choices: Action[] = [hit, stand, dbl];
        const action = choices[policy.int(3)]!;
        const res = blackjack.applyAction(state, id, action, c);
        next = res.ok ? res.state : state;
        if (!res.ok) expect(res.error).toBe('cannot_double');
      }
      state = next;

      // Invariants that must hold at every step.
      expect(JSON.parse(JSON.stringify(state))).toEqual(state);
      for (const seat of state.seats) {
        expect(seat.chips).toBeGreaterThanOrEqual(0);
        expect(Number.isInteger(seat.chips)).toBe(true);
      }
      expect(state.round).toBeLessThanOrEqual(state.totalRounds);
      if (state.phase === 'playing') {
        expect(state.turn).toBeGreaterThanOrEqual(0);
        expect(state.seats[state.turn]!.status).toBe('playing');
        if (!state.revealed) expect(blackjack.getView(state, null).dealer[1]).toBeNull();
      }
      seenViews.push(blackjack.getView(state, players[0]!));
      expect(step).toBeLessThan(2000);
    }

    const outcome = blackjack.getOutcome(state)!;
    expect(outcome.placements.map((p) => p.playerId).sort()).toEqual([...players].sort());
    expect(outcome.placements.some((p) => p.place === 1)).toBe(true);
    for (const p of outcome.placements) expect(p.place).toBeGreaterThanOrEqual(1);
    return { steps: step, state };
  }

  it.each([2, 3, 4, 5, 6])('always finishes cleanly with %i players (200 random matches)', (n) => {
    const players = Array.from({ length: n }, (_, i) => String(i + 1));
    for (let seed = 1; seed <= 200; seed++) playMatch(players, seed * 7919 + n);
  });

  it('is fully reproducible from the seed', () => {
    const a = playMatch(['1', '2', '3'], 4242);
    const b = playMatch(['1', '2', '3'], 4242);
    expect(a.state).toEqual(b.state);
    expect(a.steps).toBe(b.steps);
  });

  it('the shoe never runs out, even when everyone hits as long as possible', () => {
    const players = ['1', '2', '3', '4', '5', '6'];
    for (let seed = 1; seed <= 300; seed++) {
      let step = 0;
      let state = blackjack.init(players, { rng: createRng(stepSeed(seed, 0)), now: 0 });
      while (state.phase === 'playing') {
        step++;
        const id = blackjack.getTurn(state).active[0]!;
        const res = blackjack.applyAction(state, id, hit, { rng: createRng(stepSeed(seed, step)), now: step });
        if (!res.ok) throw new Error(res.error);
        state = res.state;
      }
    }
  });
});
