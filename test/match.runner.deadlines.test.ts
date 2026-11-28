import { describe, expect, it } from 'vitest';
import { TEST_DATABASE_URL } from './helpers/db.js';
import { tick, until } from './helpers/runtime.js';
import { MatchRunner } from '../src/match/runner.js';
import { brokenGame, numberDuel } from './helpers/games.js';
import { id, makeRuntime, move, pick, registryOf, startMatch, useRunnerSuite, xo } from './helpers/runner.js';

describe.skipIf(!TEST_DATABASE_URL)('MatchRunner: turn deadlines and resigning (postgres)', () => {
  const s = useRunnerSuite();

  // -------------------------------------------------------------------------
  describe('turn deadlines', () => {
    it('forfeits the player whose time ran out', async () => {
      const [a, b] = await startMatch(s.rt);
      const { x, o } = xo(s.rt, a!);

      s.rt.clock.now += 60_000;
      s.rt.sched.fireAll();
      await until(() => s.rt.finished.length === 1, 'timeout to finish the match');

      expect(s.rt.finished[0]!.placements).toEqual(
        expect.arrayContaining([{ userId: o, place: 1 }, { userId: x, place: 2 }]),
      );
      expect((await s.matchRow()).status).toBe('finished');
      expect(b!.match.status).toBe('finished');
      await until(() => a!.lobby.phase === 'lobby', 'lobby');
    });

    it('ignores a stale timer whose move already happened', async () => {
      const [a] = await startMatch(s.rt);
      const { x } = xo(s.rt, a!);
      const stale = s.rt.sched.history[0]!.fn;

      await move(s.rt, x, 4);
      stale();
      await tick();

      expect(s.rt.runner.activeCount()).toBe(1);
      expect((await s.matchRow()).status).toBe('active');
      expect((await s.matchRow()).version).toBe(1);
    });

    it('a move that arrives just before the deadline callback wins the race', async () => {
      const [a] = await startMatch(s.rt);
      const { x } = xo(s.rt, a!);
      s.rt.clock.now += 60_000;

      const timeout = s.rt.sched.history[0]!.fn;
      const moving = move(s.rt, x, 4); // queued first
      timeout(); // fires while the move is still being committed
      await moving;
      await tick();

      expect(s.rt.finished).toHaveLength(0);
      expect((await s.matchRow()).status).toBe('active');
    });

    it('retries after a transient database failure instead of freezing the match', async () => {
      await startMatch(s.rt);
      await s.db.pool.query('ALTER TABLE matches RENAME TO matches_off');
      s.rt.clock.now += 60_000;
      s.rt.sched.fireAll();
      await until(() => s.rt.sched.pending === 1, 'retry timer');
      expect(s.rt.sched.delays[0]).toBeGreaterThanOrEqual(5_000);
      expect(s.rt.finished).toHaveLength(0);

      await s.db.pool.query('ALTER TABLE matches_off RENAME TO matches');
      s.rt.sched.fireAll();
      await until(() => s.rt.finished.length === 1, 'forfeit after retry');
    });

    it('splits waits longer than the timer maximum instead of forfeiting instantly', async () => {
      const DAY = 86_400_000;
      const MAX = 2 ** 31 - 1; // setTimeout turns anything larger into 1 ms
      const games = registryOf(
        brokenGame('slow', {
          init: (players: string[], ctx: { now: number }) => ({
            ...numberDuel.init(players, ctx as never),
            deadline: ctx.now + 60 * DAY,
          }),
        }),
      );
      s.rt = makeRuntime(s.base, { games, gameId: 'slow' });
      const [a] = await startMatch(s.rt);
      expect(s.rt.sched.delays).toEqual([MAX]);

      // Two timers fire with the real deadline still ahead: nothing may happen except re-arming.
      s.rt.clock.now += MAX;
      s.rt.sched.fireAll();
      await until(() => s.rt.sched.pending === 1, 're-armed timer');
      expect(s.rt.sched.delays).toEqual([MAX]);

      s.rt.clock.now += MAX;
      s.rt.sched.fireAll();
      await until(() => s.rt.sched.pending === 1, 're-armed timer');
      expect(s.rt.sched.delays).toEqual([60 * DAY - 2 * MAX]);
      expect(s.rt.runner.activeCount()).toBe(1);
      expect(s.rt.finished).toHaveLength(0);

      s.rt.clock.now += 60 * DAY - 2 * MAX;
      s.rt.sched.fireAll();
      await until(() => s.rt.finished.length === 1, 'timeout at the real deadline');
      expect(a!.match.status).toBe('finished');
    });

    it('re-arms instead of forfeiting when a timer fires before the real deadline', async () => {
      await startMatch(s.rt);
      s.rt.clock.now += 59_999;
      s.rt.sched.fireAll();
      await until(() => s.rt.sched.pending === 1, 're-armed timer');
      expect(s.rt.finished).toHaveLength(0);
      expect(s.rt.runner.activeCount()).toBe(1);
      expect(s.rt.sched.delays).toEqual([250]);

      s.rt.clock.now += 1;
      s.rt.sched.fireAll();
      await until(() => s.rt.finished.length === 1, 'forfeit at the deadline');
    });

    it('aborts the match when a game ignores the timeout', async () => {
      const games = registryOf(brokenGame('noop', { onTimeout: (s: unknown) => s }));
      s.rt = makeRuntime(s.base, { games, gameId: 'noop' });
      const [a] = await startMatch(s.rt);
      s.rt.clock.now += 30_000;
      s.rt.sched.fireAll();
      await until(() => a!.match.status === 'aborted', 'abort');

      expect(s.reason(await s.matchRow())).toBe('timeout_no_progress');
      expect((await s.matchRow()).status).toBe('aborted');
      expect(s.rt.finished).toHaveLength(0);
      await until(() => a!.lobby.phase === 'lobby', 'lobby');
    });

    it('aborts the match when a game throws in onTimeout', async () => {
      const games = registryOf(brokenGame('thrower2', { onTimeout: () => { throw new Error('boom'); } }));
      s.rt = makeRuntime(s.base, { games, gameId: 'thrower2' });
      const [a] = await startMatch(s.rt);
      s.rt.clock.now += 30_000;
      s.rt.sched.fireAll();
      await until(() => a!.match.status === 'aborted', 'abort');
      expect(s.reason(await s.matchRow())).toBe('timeout_error');
    });

    it('aborts instead of recording a result when a game returns an invalid outcome', async () => {
      const games = registryOf(
        brokenGame('badoutcome', {
          getOutcome: (s: any) => (s.done ? { placements: [{ playerId: Object.keys(s.picks)[0]!, place: 1 }] } : null),
        }),
      );
      s.rt = makeRuntime(s.base, { games, gameId: 'badoutcome' });
      const [a] = await startMatch(s.rt);
      await pick(s.rt, id(s.rt, 0), 5);
      expect(await pick(s.rt, id(s.rt, 1), 6)).toEqual({ ok: false, error: 'match_aborted' });

      expect(s.reason(await s.matchRow())).toBe('invalid_outcome');
      expect(s.rt.finished).toHaveLength(0);
      await until(() => a!.lobby.phase === 'lobby', 'lobby');
      expect((await s.db.pool.query('SELECT place FROM match_players WHERE place IS NOT NULL')).rowCount).toBe(0);
    });
  });

  // -------------------------------------------------------------------------
  describe('resigning', () => {
    it('counts leaving as a loss', async () => {
      const [a, b] = await startMatch(s.rt);
      const { x, o } = xo(s.rt, a!);

      expect(await s.rt.runner.handleLeave(s.rt.groupId, o)).toEqual({ ok: true });
      expect(s.rt.finished[0]!.placements).toEqual(
        expect.arrayContaining([{ userId: x, place: 1 }, { userId: o, place: 2 }]),
      );
      expect(b!.match.status).toBe('finished');
    });

    it('rejects leaving for non-players and when there is no match', async () => {
      await startMatch(s.rt);
      expect(await s.rt.runner.handleLeave(s.rt.groupId, id(s.rt, 3))).toEqual({ ok: false, error: 'not_a_player' });
      expect(await s.rt.runner.handleLeave(4242, id(s.rt, 0))).toEqual({ ok: false, error: 'no_match' });
    });

    it('turns a player who has left into a real spectator: no seat, the public view, no actions', async () => {
      s.rt = makeRuntime(s.base, { gameId: 'blackjack' });
      const [a, b] = await startMatch(s.rt, [0, 1, 2]);
      const leaver = id(s.rt, 0);
      expect(typeof a!.match.seat).toBe('number');
      expect(a!.match.view.you).toBe(String(leaver));

      expect(await s.rt.runner.handleLeave(s.rt.groupId, leaver)).toEqual({ ok: true });
      await until(() => a!.match.seat === null, 'the leaver to become a spectator');
      expect(a!.match.view.you).toBeNull();
      expect(a!.match.players).toContain(leaver); // still in the match for the result
      expect(await s.rt.runner.handleAction(s.rt.groupId, leaver, { type: 'stand' })).toEqual({ ok: false, error: 'not_a_player' });

      // The others are still players.
      expect(typeof b!.match.seat).toBe('number');
      expect(b!.match.view.you).toBe(String(id(s.rt, 1)));
    });

    it('leaving twice is harmless', async () => {
      const [a] = await startMatch(s.rt);
      const { o } = xo(s.rt, a!);
      await s.rt.runner.handleLeave(s.rt.groupId, o);
      expect(await s.rt.runner.handleLeave(s.rt.groupId, o)).toEqual({ ok: false, error: 'no_match' });
      expect(s.rt.finished).toHaveLength(1);
    });
  });
});
