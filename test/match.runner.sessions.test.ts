import { describe, expect, it } from 'vitest';
import { TEST_DATABASE_URL } from './helpers/db.js';
import { FakeConn, until } from './helpers/runtime.js';
import { abortMatch, insertMatch } from '../src/db/matches.js';
import { MatchRunner } from '../src/match/runner.js';
import { numberDuel } from './helpers/games.js';
import { id, join, makeRuntime, move, registryOf, startMatch, useRunnerSuite, xo } from './helpers/runner.js';

describe.skipIf(!TEST_DATABASE_URL)('MatchRunner: reconnecting, restarts, shutdown and watchers (postgres)', () => {
  const s = useRunnerSuite();

  // -------------------------------------------------------------------------
  describe('reconnecting', () => {
    it('sends the current match view to a player who comes back', async () => {
      const [a] = await startMatch(s.rt);
      const { x, o } = xo(s.rt, a!);
      await move(s.rt, x, 4);
      await move(s.rt, o, 0);

      s.rt.hub.disconnect(a!);
      const fresh = new FakeConn();
      s.rt.hub.connect(s.rt.groupId, s.rt.users[0]!, fresh);

      expect(fresh.messages.map((m) => m.type)).toEqual(['welcome', 'state', 'match']);
      expect(fresh.match.version).toBe(2);
      expect(fresh.match.view.board.filter((c: unknown) => c !== null)).toHaveLength(2);
      expect(fresh.match.seat).not.toBeNull();
    });

    it('keeps a disconnected player in the match well past the lobby grace period', async () => {
      const [a, b] = await startMatch(s.rt);
      s.rt.hub.disconnect(a!);
      s.rt.clock.now += 10 * 60_000;
      s.rt.hub.sweep();
      expect(b!.lobby.players.map((p: any) => p.userId)).toContain(id(s.rt, 0));
      expect(s.rt.runner.activeCount()).toBe(1);
    });

    it('a late spectator sees the board without a seat', async () => {
      const [a] = await startMatch(s.rt);
      await move(s.rt, xo(s.rt, a!).x, 4);
      const late = join(s.rt, 3);
      expect(late.match.seat).toBeNull();
      expect(late.match.view.board[4]).toBe('X');
      expect(late.match.view.yourMark).toBeNull();
    });
  });

  // -------------------------------------------------------------------------
  describe('surviving a restart', () => {
    it('restores the match, the room phase and the turn timer', async () => {
      const [a] = await startMatch(s.rt);
      const { x, o } = xo(s.rt, a!);
      await move(s.rt, x, 4);
      await move(s.rt, o, 0);
      s.rt.runner.stop(); // the old process is gone

      const after = makeRuntime(s.base);
      expect(await after.runner.recover()).toBe(1);
      expect(after.sched.delays).toEqual([60_000]);

      const back = join(after, 0);
      expect(back.lobby.phase).toBe('playing');
      expect(back.lobby.match.players).toEqual([id(s.rt, 0), id(s.rt, 1)]);
      expect(back.match.version).toBe(2);
      expect(back.match.view.board.filter((c: unknown) => c !== null)).toHaveLength(2);

      // Play continues, and the room cannot start a second match meanwhile.
      expect(await after.runner.handleAction(after.groupId, x, { type: 'place', cell: 8 })).toEqual({ ok: true });
      const third = join(after, 2);
      expect(after.hub.setReady(third, true)).toBe('match_in_progress');
    });

    it('gives players a grace window when the deadline passed during downtime', async () => {
      const [a] = await startMatch(s.rt);
      const { x } = xo(s.rt, a!);
      s.rt.runner.stop();
      s.base.clock.now += 10 * 60_000; // server was down for ten minutes

      const after = makeRuntime(s.base);
      await after.runner.recover();
      expect(after.sched.delays).toEqual([30_000]); // not 0: nobody is forfeited instantly

      join(after, 0);
      join(after, 1);
      expect(await after.runner.handleAction(after.groupId, x, { type: 'place', cell: 4 })).toEqual({ ok: true });
      expect(after.finished).toHaveLength(0);
    });

    it('forfeits the player who does not return within the grace window', async () => {
      await startMatch(s.rt);
      s.rt.runner.stop();
      s.base.clock.now += 10 * 60_000;

      const after = makeRuntime(s.base);
      await after.runner.recover();
      after.sched.fireAll();
      await until(() => after.finished.length === 1, 'forfeit after grace');
    });

    it('aborts matches of games that no longer exist', async () => {
      await insertMatch(s.db.pool, {
        groupId: s.rt.groupId, gameId: 'retired', seed: 1, state: {}, deadlineMs: null,
        playerIds: [id(s.rt, 0), id(s.rt, 1)],
      });
      const after = makeRuntime(s.base);
      expect(await after.runner.recover()).toBe(0);
      expect(s.reason(await s.matchRow())).toBe('unknown_game');
      expect(after.runner.activeCount()).toBe(0);
    });

    it('aborts matches whose stored state the game cannot read', async () => {
      await insertMatch(s.db.pool, {
        groupId: s.rt.groupId, gameId: 'numberduel', seed: 1, state: null, deadlineMs: null,
        playerIds: [id(s.rt, 0), id(s.rt, 1)],
      });
      const after = makeRuntime(s.base, { games: registryOf(numberDuel), gameId: 'numberduel' });
      expect(await after.runner.recover()).toBe(0);
      expect(s.reason(await s.matchRow())).toBe('unreadable_state');
    });

    it('does nothing when no matches are running', async () => {
      expect(await makeRuntime(s.base).runner.recover()).toBe(0);
    });

    it('ignores finished and aborted matches', async () => {
      const matchId = await insertMatch(s.db.pool, {
        groupId: s.rt.groupId, gameId: 'tictactoe', seed: 1, state: {}, deadlineMs: null,
        playerIds: [id(s.rt, 0), id(s.rt, 1)],
      });
      await abortMatch(s.db.pool, matchId, 'test');
      expect(await makeRuntime(s.base).runner.recover()).toBe(0);
    });
  });

  // -------------------------------------------------------------------------
  describe('shutdown', () => {
    it('stop() clears timers and refuses new matches', async () => {
      await startMatch(s.rt);
      expect(s.rt.sched.pending).toBe(1);
      s.rt.runner.stop();
      expect(s.rt.sched.pending).toBe(0);

      await s.rt.runner.start(s.rt.groupId, [id(s.rt, 0), id(s.rt, 1)], 'tictactoe');
      expect((await s.db.pool.query('SELECT 1 FROM matches')).rowCount).toBe(1);
    });
  });

  // -------------------------------------------------------------------------
  describe('watchers', () => {
    const watching = (c: FakeConn) => c.ofType('state').at(-1).watching;

    it('are nobody while only the players are connected', async () => {
      const [a, b] = await startMatch(s.rt);
      expect(a!.match.watchers).toBe(0);
      expect(b!.match.watchers).toBe(0);
      expect(watching(a!)).toBe(0);
    });

    it('count everybody connected who does not play, each user once, and follow them leaving', async () => {
      const [a] = await startMatch(s.rt);
      const first = join(s.rt, 2);
      expect(first.match.watchers).toBe(1); // the newcomer's own match message already has the count
      expect(watching(a!)).toBe(1); // and the players hear of it through the lobby update

      // The same user in a second tab is still one watcher; another user makes two.
      const secondTab = new FakeConn();
      s.rt.hub.connect(s.rt.groupId, s.rt.users[2]!, secondTab);
      expect(watching(a!)).toBe(1);
      join(s.rt, 3);
      expect(watching(a!)).toBe(2);

      s.rt.hub.disconnect(secondTab);
      expect(watching(a!)).toBe(2); // the first tab of that user is still open
      s.rt.hub.disconnect(first);
      expect(watching(a!)).toBe(1);
    });

    it('include a player who left the match, and not one who merely lost the connection', async () => {
      s.rt = makeRuntime(s.base, { gameId: 'blackjack' });
      const [a, b] = await startMatch(s.rt, [0, 1, 2]);
      expect(b!.match.watchers).toBe(0);

      await s.rt.runner.handleLeave(s.rt.groupId, id(s.rt, 0));
      await until(() => b!.match.watchers === 1, 'the leaver to count as a watcher');
      expect(a!.match.watchers).toBe(1); // the leaver sees themselves among the spectators

      s.rt.hub.disconnect(b!);
      expect(watching(a!)).toBe(1); // only the leaver is left online, and they are watching
    });

    it('are zero outside a match', async () => {
      const a = join(s.rt, 0);
      expect(watching(a)).toBe(0);
    });
  });
});
