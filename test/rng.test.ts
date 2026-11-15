import { describe, expect, it } from 'vitest';
import { createRng, stepSeed } from '../src/match/rng.js';

describe('createRng', () => {
  it('is deterministic for the same seed', () => {
    const a = createRng(12345);
    const b = createRng(12345);
    expect(Array.from({ length: 20 }, () => a.next())).toEqual(Array.from({ length: 20 }, () => b.next()));
  });

  it('differs between seeds', () => {
    expect(createRng(1).next()).not.toBe(createRng(2).next());
  });

  it('stays within [0, 1)', () => {
    const rng = createRng(7);
    for (let i = 0; i < 10_000; i++) {
      const v = rng.next();
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
  });

  it('int respects its bounds and reaches every value', () => {
    const rng = createRng(99);
    const seen = new Set<number>();
    for (let i = 0; i < 1000; i++) {
      const v = rng.int(6);
      expect(Number.isInteger(v)).toBe(true);
      seen.add(v);
    }
    expect([...seen].sort()).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('int rejects invalid bounds', () => {
    const rng = createRng(1);
    for (const bad of [0, -1, 1.5, NaN, Infinity]) expect(() => rng.int(bad)).toThrow(RangeError);
  });

  it('shuffle returns a permutation and does not mutate its input', () => {
    const rng = createRng(5);
    const input = [1, 2, 3, 4, 5, 6, 7, 8];
    const out = rng.shuffle(input);
    expect(input).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect([...out].sort()).toEqual(input);
    expect(out).not.toBe(input);
  });

  it('shuffle is deterministic per seed', () => {
    const input = ['a', 'b', 'c', 'd', 'e'];
    expect(createRng(42).shuffle(input)).toEqual(createRng(42).shuffle(input));
  });

  it('shuffle is roughly uniform over all permutations of three items', () => {
    const counts = new Map<string, number>();
    for (let seed = 0; seed < 6000; seed++) {
      const key = createRng(stepSeed(1, seed)).shuffle(['a', 'b', 'c']).join('');
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    expect(counts.size).toBe(6);
    // Expected 1000 each; allow generous slack, this only catches a broken shuffle.
    for (const n of counts.values()) {
      expect(n).toBeGreaterThan(800);
      expect(n).toBeLessThan(1200);
    }
  });

  it('shuffle handles empty and single-item lists', () => {
    expect(createRng(1).shuffle([])).toEqual([]);
    expect(createRng(1).shuffle(['x'])).toEqual(['x']);
  });
});

describe('stepSeed', () => {
  it('is stable for the same inputs', () => {
    expect(stepSeed(10, 3)).toBe(stepSeed(10, 3));
  });

  it('gives different seeds for different steps and different matches', () => {
    const seeds = new Set<number>();
    for (let step = 0; step < 200; step++) seeds.add(stepSeed(77, step));
    expect(seeds.size).toBe(200);
    expect(stepSeed(1, 0)).not.toBe(stepSeed(2, 0));
  });

  it('always yields an unsigned 32-bit integer', () => {
    for (const seed of [0, 1, 2 ** 31 - 1]) {
      for (const step of [0, 1, 1000]) {
        const s = stepSeed(seed, step);
        expect(Number.isInteger(s)).toBe(true);
        expect(s).toBeGreaterThanOrEqual(0);
        expect(s).toBeLessThan(2 ** 32);
      }
    }
  });
});
