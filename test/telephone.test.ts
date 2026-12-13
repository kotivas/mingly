import { describe, expect, it } from 'vitest';
import {
  MAX_IDLE_STEPS,
  MAX_POINTS,
  MAX_STROKES,
  MAX_TEXT,
  REVEAL_MS,
  stepKind,
  telephone,
  parseStrokes,
  parseText,
  type State,
} from '../src/games/telephone/server.js';
import { createRng } from '../src/match/rng.js';

const ctx = (seed = 1, now = 1000) => ({ rng: createRng(seed), now });
const line = { c: 0, w: 1, p: [10, 10, 20, 20] };

function start(n = 3, seed = 1): State {
  return telephone.init(Array.from({ length: n }, (_, i) => String(i + 1)), ctx(seed));
}

const act = (s: State, id: string, raw: unknown, c = ctx()) => {
  const a = telephone.parseAction(raw);
  if (!a) throw new Error('unparsable');
  return telephone.applyAction(s, id, a, c);
};
const ok = (r: ReturnType<typeof act>): State => {
  if (!r.ok) throw new Error(`rejected: ${r.error}`);
  return r.state;
};

/** Everybody hands in the right kind of content for the current step. */
function playStep(s: State, c = ctx()): State {
  const kind = stepKind(s.step);
  for (const seat of s.seats) {
    if (seat.left) continue;
    s = ok(act(s, seat.id, kind === 'text' ? { type: 'text', text: `p${seat.id} s${s.step}` } : { type: 'draw', strokes: [line] }, c));
  }
  return s;
}

function toReveal(n = 3): State {
  let s = start(n);
  for (let i = 0; i < n; i++) s = playStep(s);
  return s;
}

describe('input', () => {
  it('accepts clean text and normalises whitespace', () => {
    expect(parseText('  a   cat \n on a roof ')).toBe('a cat on a roof');
    expect(parseText('')).toBeNull();
    expect(parseText('   ')).toBeNull();
    expect(parseText(5)).toBeNull();
    expect(parseText('a\u0000b')).toBeNull();
    expect(parseText('x'.repeat(MAX_TEXT))).not.toBeNull();
    expect(parseText('x'.repeat(MAX_TEXT + 1))).toBeNull();
  });

  it('validates strokes', () => {
    expect(parseStrokes([])).toEqual([]);
    expect(parseStrokes([line])).toEqual([line]);
    const bad: unknown[] = [
      'x',
      [null],
      [{ ...line, c: 8 }],
      [{ ...line, w: 16 }],
      [{ ...line, c: 1.5 }],
      [{ ...line, p: [1, 2, 3] }],
      [{ ...line, p: [1] }],
      [{ ...line, p: [] }],
      [{ ...line, p: [1, 2, 256, 4] }],
      [{ ...line, p: [1, 2, -1, 4] }],
      [{ ...line, p: [1, 2, '3', 4] }],
      Array.from({ length: MAX_STROKES + 1 }, () => line),
      [{ ...line, p: Array<number>(MAX_POINTS * 2 + 2).fill(5) }],
    ];
    for (const b of bad) expect(parseStrokes(b)).toBeNull();
    expect(parseStrokes([{ ...line, p: Array<number>(MAX_POINTS * 2).fill(5) }])).not.toBeNull();
  });

  it('parses actions', () => {
    expect(telephone.parseAction({ type: 'text', text: ' hi ' })).toEqual({ type: 'text', text: 'hi' });
    expect(telephone.parseAction({ type: 'draw', strokes: [line] })).toEqual({ type: 'draw', strokes: [line] });
    expect(telephone.parseAction({ type: 'vote', chain: 1, step: 2 })).toEqual({ type: 'vote', chain: 1, step: 2 });
    expect(telephone.parseAction({ type: 'skip' })).toEqual({ type: 'skip' });
    for (const bad of [null, {}, { type: 'text' }, { type: 'vote', chain: -1, step: 0 }, { type: 'vote', chain: 1 }, { type: 'x' }]) {
      expect(telephone.parseAction(bad)).toBeNull();
    }
  });
});

describe('telephone', () => {
  it('starts with a shuffled table and everybody to act', () => {
    const s = start(4);
    expect(s.seats.map((x) => x.id).sort()).toEqual(['1', '2', '3', '4']);
    expect(telephone.getTurn(s).active.sort()).toEqual(['1', '2', '3', '4']);
    expect(telephone.getTurn(s).deadline).toBeGreaterThan(1000);
    expect(start(4, 9)).toEqual(start(4, 9));
  });

  it('alternates phrase, drawing, description', () => {
    expect([0, 1, 2, 3].map(stepKind)).toEqual(['text', 'draw', 'text', 'draw']);
  });

  it('rejects the wrong kind of content, repeats, and outsiders', () => {
    const s = start();
    expect(act(s, '1', { type: 'draw', strokes: [] })).toEqual({ ok: false, error: 'wrong_kind' });
    expect(act(s, '1', { type: 'vote', chain: 0, step: 0 })).toEqual({ ok: false, error: 'wrong_phase' });
    expect(act(s, '9', { type: 'text', text: 'x' })).toEqual({ ok: false, error: 'not_in_match' });
    const one = ok(act(s, '1', { type: 'text', text: 'x' }));
    expect(act(one, '1', { type: 'text', text: 'y' })).toEqual({ ok: false, error: 'already_done' });
    expect(telephone.getTurn(one).active).not.toContain('1');
  });

  it('does not mutate the previous state', () => {
    const s = start();
    const snapshot = JSON.stringify(s);
    act(s, '1', { type: 'text', text: 'x' });
    expect(JSON.stringify(s)).toBe(snapshot);
  });

  it('moves on when everybody has handed in, and each player sees only the previous entry of their chain', () => {
    let s = start(3);
    s = playStep(s);
    expect(s.step).toBe(1);
    expect(s.phase).toBe('write');
    for (const seat of s.seats) {
      const v = telephone.getView(s, seat.id);
      expect(v.kind).toBe('draw');
      expect(v.submitted).toBe(false);
      // The previous author is the seat before: it started the chain this seat now holds.
      const i = s.seats.findIndex((x) => x.id === seat.id);
      const prevSeat = s.seats[(i + 2) % 3]!;
      expect(v.prompt).toMatchObject({ kind: 'text', text: `p${prevSeat.id} s0`, by: null, mine: false });
      expect(v.chains).toBeNull();
    }
    // Entries of other chains and earlier steps do not leak into the view.
    const json = JSON.stringify(telephone.getView(s, s.seats[0]!.id));
    expect(json.match(/ s0/g)).toHaveLength(1);
  });

  it('every chain passes through every player once', () => {
    const s = toReveal(4);
    for (const chain of s.chains) {
      expect(chain.every((e) => e !== null)).toBe(true);
      expect(new Set(chain.map((e) => e!.by)).size).toBe(4);
    }
    expect(s.phase).toBe('reveal');
    expect(s.deadline).toBe(1000 + REVEAL_MS);
  });

  it('a spectator sees nothing of the running chains', () => {
    const s = playStep(start(3));
    const v = telephone.getView(s, null);
    expect(v.prompt).toBeNull();
    expect(v.you).toBeNull();
    expect(v.chains).toBeNull();
    expect(JSON.stringify(v)).not.toContain('s0');
  });

  it('timeout leaves a blank entry; two in a row count as leaving and the step does not stall', () => {
    let s = start(3);
    const [a, b, c] = s.seats.map((x) => x.id) as [string, string, string];
    s = ok(act(s, a, { type: 'text', text: 'x' }));
    s = telephone.onTimeout(s, b, ctx());
    expect(s.seats[1]!.idle).toBe(1);
    expect(s.step).toBe(0);
    s = telephone.onTimeout(s, c, ctx(1, 5000));
    expect(s.step).toBe(1);
    expect(s.chains[1]![0]).toMatchObject({ by: b, auto: true });
    // timing out for a player who has already handed in changes nothing
    expect(telephone.onTimeout(s, a, ctx())).not.toBe(undefined);

    // Step 1: a draws, b and c time out again: both gone, a alone => finished.
    s = ok(act(s, a, { type: 'draw', strokes: [] }));
    s = telephone.onTimeout(s, b, ctx());
    expect(s.seats[1]!.left).toBe(MAX_IDLE_STEPS <= 2);
    s = telephone.onTimeout(s, c, ctx());
    expect(s.phase).toBe('finished');
    expect(telephone.isSpectating!(s, b)).toBe(true);
    expect(telephone.getOutcome(s)!.placements.map((p) => p.playerId).sort()).toEqual(['1', '2', '3']);
  });

  it('timeout of a submitted or unknown player changes nothing', () => {
    let s = start(3);
    s = ok(act(s, '1', { type: 'text', text: 'x' }));
    expect(telephone.onTimeout(s, '1', ctx())).toBe(s);
    expect(telephone.onTimeout(s, '77', ctx())).toBe(s);
  });

  it('a player who leaves gets blank entries and the others carry on', () => {
    let s = start(4);
    s = telephone.onPlayerLeave(s, '4', ctx());
    expect(s.seats.find((x) => x.id === '4')!.left).toBe(true);
    expect(telephone.getTurn(s).active).not.toContain('4');
    s = playStep(s);
    expect(s.step).toBe(1);
    expect(telephone.getTurn(s).active.sort()).toEqual(['1', '2', '3']);
    expect(telephone.onPlayerLeave(s, '4', ctx())).toBe(s);
    expect(telephone.getView(s, '4').you).toBeNull();
  });

  it('too few players left ends the match', () => {
    let s = start(3);
    s = telephone.onPlayerLeave(s, '1', ctx());
    s = telephone.onPlayerLeave(s, '2', ctx());
    expect(s.phase).toBe('finished');
  });

  describe('reveal', () => {
    it('shows every chain to everybody', () => {
      const s = toReveal(3);
      const v = telephone.getView(s, null);
      expect(v.chains).toHaveLength(3);
      expect(v.chains![0]).toHaveLength(3);
      expect(v.tally).toBeNull();
    });

    it('keeps the authors hidden in the view until the match is over', () => {
      const s = toReveal(3);
      const me = s.seats[0]!.id;
      const v = telephone.getView(s, me);
      const flat = v.chains!.flat();
      expect(flat.every((e) => e !== null && e.by === null)).toBe(true);
      expect(flat.filter((e) => e!.mine)).toHaveLength(3);
      expect(JSON.stringify(v)).not.toContain('"by":"');
      let done = s;
      for (const seat of done.seats) done = ok(act(done, seat.id, { type: 'skip' }));
      expect(telephone.getView(done, me).chains!.flat().every((e) => e!.by !== null)).toBe(true);
    });

    it('rejects votes for own, blank or missing entries and writing in the reveal', () => {
      const s = toReveal(3);
      const own = s.chains[0]![0]!.by;
      expect(act(s, own, { type: 'vote', chain: 0, step: 0 })).toEqual({ ok: false, error: 'own_entry' });
      expect(act(s, own, { type: 'text', text: 'x' })).toEqual({ ok: false, error: 'wrong_phase' });
      expect(act(s, own, { type: 'vote', chain: 5, step: 0 })).toEqual({ ok: false, error: 'bad_vote' });
      const blanked = structuredClone(s);
      blanked.chains[0]![0] = { kind: 'text', text: '', by: s.chains[0]![0]!.by, auto: true };
      const other = s.seats.find((x) => x.id !== blanked.chains[0]![0]!.by)!.id;
      expect(act(blanked, other, { type: 'vote', chain: 0, step: 0 })).toEqual({ ok: false, error: 'bad_vote' });
    });

    it('ends when everybody has voted or skipped, and ranks by votes received with shared places', () => {
      let s = toReveal(4);
      const [p1, p2, p3, p4] = s.seats.map((x) => x.id) as [string, string, string, string];
      const entryBy = (id: string) => {
        for (let c = 0; c < 4; c++) for (let st = 0; st < 4; st++) if (s.chains[c]![st]!.by === id) return { chain: c, step: st };
        throw new Error('no entry');
      };
      // p2, p3 and p4 vote for p1; p1 skips.
      s = ok(act(s, p2, { type: 'vote', ...entryBy(p1) }));
      expect(act(s, p2, { type: 'skip' })).toEqual({ ok: false, error: 'already_done' });
      s = ok(act(s, p3, { type: 'vote', ...entryBy(p1) }));
      s = ok(act(s, p4, { type: 'vote', ...entryBy(p2) }));
      expect(s.phase).toBe('reveal');
      s = ok(act(s, p1, { type: 'skip' }));
      expect(s.phase).toBe('finished');
      expect(telephone.getView(s, p1).tally).toEqual({ [p1]: 2, [p2]: 1, [p3]: 0, [p4]: 0 });
      const out = telephone.getOutcome(s)!;
      const place = Object.fromEntries(out.placements.map((p) => [p.playerId, p.place]));
      expect(place).toEqual({ [p1]: 1, [p2]: 2, [p3]: 3, [p4]: 3 });
      expect(out.stats![p1]).toEqual({ votes: 2 });
    });

    it('no votes at all: everybody shares first place', () => {
      let s = toReveal(3);
      for (const seat of s.seats) s = ok(act(s, seat.id, { type: 'skip' }));
      expect(telephone.getOutcome(s)!.placements.every((p) => p.place === 1)).toBe(true);
    });

    it('timeout counts as skipping and finishes the match', () => {
      let s = toReveal(3);
      for (const seat of s.seats) s = telephone.onTimeout(s, seat.id, ctx());
      expect(s.phase).toBe('finished');
      expect(telephone.getTurn(s)).toEqual({ active: [], deadline: null });
      expect(act(s, '1', { type: 'skip' })).toEqual({ ok: false, error: 'match_finished' });
    });

    it('a player leaving in the reveal counts as done', () => {
      let s = toReveal(3);
      s = ok(act(s, '1', { type: 'skip' }));
      s = ok(act(s, '2', { type: 'skip' }));
      s = telephone.onPlayerLeave(s, '3', ctx());
      expect(s.phase).toBe('finished');
    });
  });

  it('plays full matches for every table size with a complete ranking', () => {
    for (let n = 3; n <= 8; n++) {
      const s0 = toReveal(n);
      let s = s0;
      for (const seat of s.seats) s = ok(act(s, seat.id, { type: 'skip' }));
      const out = telephone.getOutcome(s)!;
      expect(out.placements.map((p) => p.playerId).sort()).toEqual(s.seats.map((x) => x.id).sort());
    }
  });

  it('getOutcome is null before the end', () => {
    expect(telephone.getOutcome(start())).toBeNull();
    expect(telephone.getOutcome(toReveal())).toBeNull();
  });
});
