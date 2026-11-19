import { describe, expect, it } from 'vitest';
import { blackjack } from '../src/games/blackjack/server.js';
import { tictactoe } from '../src/games/tictactoe/server.js';
import { createRng } from '../src/match/rng.js';

const ctx = () => ({ rng: createRng(3), now: 1000 });

describe('spectating', () => {
  it('a blackjack player who left only watches', () => {
    const s0 = blackjack.init(['a', 'b', 'c'], ctx());
    expect(['a', 'b', 'c'].map((id) => blackjack.isSpectating!(s0, id))).toEqual([false, false, false]);
    const s1 = blackjack.onPlayerLeave(s0, 'a', ctx());
    expect(blackjack.isSpectating!(s1, 'a')).toBe(true);
    expect(blackjack.isSpectating!(s1, 'b')).toBe(false);
    expect(blackjack.isSpectating!(s1, 'stranger')).toBe(false);
  });

  it('games that do not say anything leave everybody a player', () => {
    expect(tictactoe.isSpectating === undefined).toBe(true);
  });
});
