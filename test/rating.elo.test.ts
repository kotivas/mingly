import { describe, expect, it } from 'vitest';
import { computeRatings, expectedScore } from '../src/rating/elo.js';

const duel = (a: number, b: number, placeA: number, placeB: number, weight = 1) =>
  computeRatings(
    [
      { userId: 1, rating: a, place: placeA },
      { userId: 2, rating: b, place: placeB },
    ],
    weight,
  );

describe('expectedScore', () => {
  it('is 0.5 for equal ratings and symmetric otherwise', () => {
    expect(expectedScore(1000, 1000)).toBe(0.5);
    expect(expectedScore(1200, 1000) + expectedScore(1000, 1200)).toBeCloseTo(1, 10);
    expect(expectedScore(1400, 1000)).toBeGreaterThan(0.9);
  });
});

describe('computeRatings', () => {
  it('moves equal players by half of K', () => {
    expect(duel(1000, 1000, 1, 2)).toEqual([
      { userId: 1, before: 1000, after: 1016 },
      { userId: 2, before: 1000, after: 984 },
    ]);
  });

  it('rewards an upset more than an expected win', () => {
    const upset = duel(1000, 1400, 1, 2)[0]!;
    const expected = duel(1400, 1000, 1, 2)[0]!;
    expect(upset.after - upset.before).toBeGreaterThan(expected.after - expected.before);
    expect(expected.after - expected.before).toBeGreaterThanOrEqual(1);
  });

  it('is zero-sum for a duel', () => {
    const [w, l] = duel(1137, 986, 2, 1);
    expect(w!.after - w!.before + (l!.after - l!.before)).toBe(0);
  });

  it('leaves equal players unchanged on a draw and pulls the stronger one down', () => {
    expect(duel(1000, 1000, 1, 1).map((c) => c.after)).toEqual([1000, 1000]);
    const [strong, weak] = duel(1200, 1000, 1, 1);
    expect(strong!.after).toBeLessThan(1200);
    expect(weak!.after).toBeGreaterThan(1000);
  });

  it('scales the change by the game weight', () => {
    expect(duel(1000, 1000, 1, 2, 0.5)[0]!.after).toBe(1008);
    expect(duel(1000, 1000, 1, 2, 0)[0]!.after).toBe(1000);
  });

  it('never goes below zero', () => {
    expect(duel(5, 5, 2, 1)[0]!.after).toBe(0);
  });

  it('handles free-for-all: ordering by place, winner gains, last loses', () => {
    const out = computeRatings(
      [
        { userId: 1, rating: 1000, place: 2 },
        { userId: 2, rating: 1000, place: 1 },
        { userId: 3, rating: 1000, place: 3 },
      ],
      1,
    );
    const delta = (id: number) => out.find((c) => c.userId === id)!.after - 1000;
    expect(delta(2)).toBeGreaterThan(0);
    expect(delta(1)).toBe(0);
    expect(delta(3)).toBeLessThan(0);
    expect(delta(2)).toBe(-delta(3));
  });

  it('does nothing for a single player', () => {
    expect(computeRatings([{ userId: 1, rating: 1000, place: 1 }], 1)).toEqual([
      { userId: 1, before: 1000, after: 1000 },
    ]);
  });
});
