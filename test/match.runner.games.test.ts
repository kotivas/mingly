import { beforeEach, describe, expect, it } from 'vitest';
import { TEST_DATABASE_URL } from './helpers/db.js';
import { until } from './helpers/runtime.js';
import { MatchRunner } from '../src/match/runner.js';
import { numberDuel } from './helpers/games.js';
import { id, join, makeRuntime, pick, registryOf, startMatch, useRunnerSuite, type Runtime } from './helpers/runner.js';

describe.skipIf(!TEST_DATABASE_URL)('MatchRunner: simultaneous turns and hidden information (postgres)', () => {
  const s = useRunnerSuite();

  // -------------------------------------------------------------------------
  describe('simultaneous turns and hidden information', () => {
    let duel: Runtime;
    beforeEach(() => {
      duel = makeRuntime(s.base, { games: registryOf(numberDuel), gameId: 'numberduel' });
    });

    it('lets every player act at once and hides picks until the reveal', async () => {
      const spectator = join(duel, 3);
      const [a, b, c] = await startMatch(duel, [0, 1, 2]);
      const [p0, p1, p2] = [id(duel, 0), id(duel, 1), id(duel, 2)];
      expect(a!.match.turn.active.sort()).toEqual([p0, p1, p2].sort());

      expect(await pick(duel, p0, 7)).toEqual({ ok: true });
      expect(a!.match.view.picks[p0]).toBe(7);
      expect(b!.match.view.picks[p0]).toBe('hidden');
      expect(spectator.match.view.picks[p0]).toBe('hidden');
      expect(b!.match.view.picks[p1]).toBeNull();
      expect(b!.match.turn.active.sort()).toEqual([p1, p2].sort());

      expect(await pick(duel, p0, 9)).toEqual({ ok: false, error: 'already_picked' });
      await pick(duel, p1, 7);
      await pick(duel, p2, 3);

      for (const conn of [a!, b!, c!, spectator]) {
        expect(conn.match.status).toBe('finished');
        expect(conn.match.view.picks).toEqual({ [p0]: 7, [p1]: 7, [p2]: 3 });
      }
      // Ties share a place and the next place follows directly.
      expect(duel.finished[0]!.placements).toEqual(
        expect.arrayContaining([
          { userId: p0, place: 1 }, { userId: p1, place: 1 }, { userId: p2, place: 2 },
        ]),
      );
      expect(duel.finished[0]!.stats).toEqual({
        [p0]: { pick: 7 }, [p1]: { pick: 7 }, [p2]: { pick: 3 },
      });
      expect((await s.matchRow()).outcome.stats[String(p2)]).toEqual({ pick: 3 });
    });

    it('stores the full state server-side even though clients only see their own view', async () => {
      await startMatch(duel, [0, 1]);
      await pick(duel, id(duel, 0), 8);
      expect((await s.matchRow()).state.picks[String(id(duel, 0))]).toBe(8);
    });

    it('times out every player who has not acted, in one step', async () => {
      const [a] = await startMatch(duel, [0, 1, 2]);
      const [p0, p1, p2] = [id(duel, 0), id(duel, 1), id(duel, 2)];
      await pick(duel, p0, 5);

      duel.clock.now += 30_000;
      duel.sched.fireAll();
      await until(() => duel.finished.length === 1, 'timeout');

      expect(a!.match.view.picks).toEqual({ [p0]: 5, [p1]: 0, [p2]: 0 });
      expect(duel.finished[0]!.placements).toEqual(
        expect.arrayContaining([
          { userId: p0, place: 1 }, { userId: p1, place: 2 }, { userId: p2, place: 2 },
        ]),
      );
    });

    it('lets one player resign while the others are still choosing', async () => {
      const [a] = await startMatch(duel, [0, 1, 2]);
      const [p0, p1, p2] = [id(duel, 0), id(duel, 1), id(duel, 2)];
      expect(await duel.runner.handleLeave(duel.groupId, p2)).toEqual({ ok: true });
      expect(a!.match.view.picks[p2]).toBe('hidden');
      expect(a!.match.turn.active.sort()).toEqual([p0, p1].sort());
      await pick(duel, p0, 2);
      await pick(duel, p1, 1);
      expect(duel.finished[0]!.placements).toEqual(
        expect.arrayContaining([
          { userId: p0, place: 1 }, { userId: p1, place: 2 }, { userId: p2, place: 3 },
        ]),
      );
    });
  });
});
