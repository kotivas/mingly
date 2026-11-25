import { describe, expect, it } from 'vitest';
import { ultimo, type State } from '../src/games/ultimo/server.js';
import { createRng } from '../src/match/rng.js';

const ctx = () => ({ rng: createRng(7), now: 1000 });
/** colour 0..3 (red, yellow, green, blue), kind 0..9 digits, 10 skip, 11 reverse, 12 +2 */
const card = (color: number, kind: number) => color * 13 + kind;
const R = (kind: number) => card(0, kind);
const Y = (kind: number) => card(1, kind);
const G = (kind: number) => card(2, kind);

/** A running match on a red 5 with the given hands; player ids are 'a', 'b', ... */
function table(hands: number[][], over: Partial<State> = {}): State {
  const players = hands.map((_, i) => String.fromCharCode(97 + i));
  return {
    players,
    hands: hands.map((h) => [...h]),
    deck: [Y(1), Y(2), Y(3), Y(4), Y(5), Y(6)],
    discard: [R(5)],
    color: 0,
    dir: 1,
    turn: 0,
    drawn: null,
    idle: players.map(() => 0),
    left: [],
    done: [],
    status: 'playing',
    winner: null,
    deadline: 5000,
    ...over,
  };
}

function play(state: State, who: string, c: number, color?: number): State {
  const res = ultimo.applyAction(state, who, color === undefined ? { type: 'play', card: c } : { type: 'play', card: c, color }, ctx());
  if (!res.ok) throw new Error(`${who} could not play ${c}: ${res.error}`);
  return res.state;
}

const places = (s: State) => ultimo.getOutcome(s)!.placements.map((p) => `${p.playerId}:${p.place}`);

describe('Ultimo: the match goes on after a player finishes', () => {
  it('does not end when a player empties their hand while others still hold cards', () => {
    const s = play(table([[R(3)], [R(7), Y(2)], [G(4), G(5)]]), 'a', R(3));
    expect(s.status).toBe('playing');
    expect(s.done).toEqual([0]);
    expect(s.turn).toBe(1);
    expect(ultimo.getOutcome(s)).toBeNull();
    expect(ultimo.getTurn(s).active).toEqual(['b']);
    expect(ultimo.getView(s, 'a').places).toEqual([1, null, null]);
  });

  it('skips a finished player from then on', () => {
    // a finishes, b plays a card, c plays: the turn goes back to b, not to a
    let s = play(table([[R(3)], [R(7), R(8), Y(2)], [R(9), R(1), G(4)]]), 'a', R(3));
    s = play(s, 'b', R(7));
    s = play(s, 'c', R(9));
    expect(s.turn).toBe(1);
    expect(s.status).toBe('playing');
  });

  it('refuses moves from a player who has finished', () => {
    const s = play(table([[R(3)], [R(7), Y(2)], [G(4), G(5)]]), 'a', R(3));
    const res = ultimo.applyAction(s, 'a', { type: 'draw' }, ctx());
    expect(res).toEqual({ ok: false, error: 'not_your_turn' });
  });

  it('ends when only one player still holds cards, who takes the last place', () => {
    let s = play(table([[R(3)], [R(7)], [R(9), Y(1)]]), 'a', R(3));
    s = play(s, 'b', R(7));
    expect(s.status).toBe('finished');
    expect(ultimo.getTurn(s)).toEqual({ active: [], deadline: null });
    expect(ultimo.getView(s, 'c').winner).toBe('a');
    expect(places(s)).toEqual(['a:1', 'b:2', 'c:3']);
    expect(ultimo.getView(s, 'c').places).toEqual([1, 2, 3]);
  });

  it('plays on with four players until three have finished', () => {
    let s = play(table([[R(3)], [R(7)], [R(9)], [G(1), G(2)]]), 'a', R(3));
    s = play(s, 'b', R(7));
    expect(s.status).toBe('playing');
    s = play(s, 'c', R(9));
    expect(s.status).toBe('finished');
    expect(places(s)).toEqual(['a:1', 'b:2', 'c:3', 'd:4']);
  });

  it('a skip as the last card still skips the next player', () => {
    const s = play(table([[R(10)], [R(7), Y(2)], [R(9), Y(1)]]), 'a', R(10));
    expect(s.status).toBe('playing');
    expect(s.turn).toBe(2);
  });

  it('a +2 as the last card still makes the next player draw, even if that ends the match', () => {
    const s = play(table([[R(12)], [G(4), G(5)]]), 'a', R(12));
    expect(s.status).toBe('finished');
    expect(s.hands[1]!.length).toBe(4);
    expect(places(s)).toEqual(['a:1', 'b:2']);
  });

  it('a reverse as the last card hands the turn to the other side', () => {
    const s = play(table([[R(11)], [R(7), Y(2)], [R(9), Y(1)]]), 'a', R(11));
    expect(s.status).toBe('playing');
    expect(s.dir).toBe(-1);
    expect(s.turn).toBe(2);
  });
});

describe('Ultimo: leaving', () => {
  it('a player who has finished keeps the place when they leave', () => {
    const s = play(table([[R(3)], [R(7), Y(2)], [G(4), G(5)]]), 'a', R(3));
    expect(ultimo.onPlayerLeave(s, 'a', ctx())).toBe(s);
  });

  it('leavers rank below everybody who stayed', () => {
    // a finishes; b leaves; c finishes; d is left with cards
    let s = play(table([[R(3)], [R(7), R(8)], [R(9)], [G(1), G(2)]]), 'a', R(3));
    s = ultimo.onPlayerLeave(s, 'b', ctx());
    expect(s.status).toBe('playing');
    expect(s.turn).toBe(2);
    s = play(s, 'c', R(9));
    expect(s.status).toBe('finished');
    expect(places(s)).toEqual(['a:1', 'b:4', 'c:2', 'd:3']);
  });

  it('the last player standing wins when nobody has finished', () => {
    let s = table([[R(3), R(4)], [R(7), R(8)], [G(1), G(2)]]);
    s = ultimo.onPlayerLeave(s, 'b', ctx());
    s = ultimo.onPlayerLeave(s, 'c', ctx());
    expect(s.status).toBe('finished');
    expect(places(s)).toEqual(['a:1', 'b:3', 'c:2']);
  });

  it('a timeout of the second in a row removes the player and the match goes on', () => {
    let s = table([[R(3), R(4)], [R(7), R(8)], [G(1), G(2)]]);
    s.idle[0] = 1;
    s = ultimo.onTimeout(s, 'a', ctx());
    expect(s.left).toEqual([0]);
    expect(s.status).toBe('playing');
    expect(s.turn).toBe(1);
  });
});

describe('Ultimo: saved matches', () => {
  it('still work when they were saved before `done` existed', () => {
    const old = table([[R(3), R(4)], [R(7), Y(2)]]) as Partial<State>;
    delete old.done;
    const s = play(old as State, 'a', R(3));
    expect(s.status).toBe('playing');
    expect(ultimo.getView(s, 'b').places).toEqual([null, null]);
  });
});

describe('Ultimo: watching', () => {
  it('a player who finished or left only watches, the others do not', () => {
    let s = play(table([[R(3)], [R(7), R(8)], [G(4), G(5)]]), 'a', R(3));
    expect(ultimo.isSpectating!(s, 'a')).toBe(true);
    expect(ultimo.isSpectating!(s, 'b')).toBe(false);
    s = ultimo.onPlayerLeave(s, 'b', ctx());
    expect(ultimo.isSpectating!(s, 'b')).toBe(true);
    expect(ultimo.isSpectating!(s, 'c')).toBe(false);
    expect(ultimo.isSpectating!(s, 'nobody')).toBe(false);
  });
});

describe('Ultimo: drawing', () => {
  it('a player holding a playable card may still draw, then play the drawn card or pass', () => {
    const s = table([[R(3), Y(7)], [R(8)], [G(4)]]);
    expect(ultimo.getView(s, 'a').canDraw).toBe(true);
    const res = ultimo.applyAction(s, 'a', { type: 'draw' }, ctx());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.state.hands[0]).toHaveLength(3);
    expect(ultimo.getView(res.state, 'a').canDraw).toBe(false);
    expect(ultimo.getView(res.state, 'a').canPass).toBe(true);
    const again = ultimo.applyAction(res.state, 'a', { type: 'draw' }, ctx());
    expect(again.ok).toBe(false);
  });
});
