import { describe, expect, it } from 'vitest';
import { TEST_DATABASE_URL } from './helpers/db.js';
import { FakeConn, tick, until } from './helpers/runtime.js';
import { insertMatch } from '../src/db/matches.js';
import { MatchRunner } from '../src/match/runner.js';
import { brokenGame } from './helpers/games.js';
import { id, join, makeRuntime, move, pick, registryOf, startMatch, useRunnerSuite, xo, T0 } from './helpers/runner.js';

describe.skipIf(!TEST_DATABASE_URL)('MatchRunner: starting, actions and finishing (postgres)', () => {
  const s = useRunnerSuite();

  // -------------------------------------------------------------------------
  describe('starting a match', () => {
    it('waits after a vote, so that the clients can show the chosen game, and not otherwise', async () => {
      s.rt = makeRuntime(s.base, { startDelayMs: 1000 });
      const conns = [join(s.rt, 0), join(s.rt, 1)];
      const players = [id(s.rt, 0), id(s.rt, 1)];

      const voted = s.rt.runner.start(s.rt.groupId, players, 'tictactoe', true);
      await tick();
      expect(s.rt.runner.activeCount()).toBe(0);
      expect(s.rt.sched.delays).toEqual([1000]);
      s.rt.sched.fireAll();
      await voted;
      expect(s.rt.runner.activeCount()).toBe(1);
      expect(conns[0]!.match.gameId).toBe('tictactoe');
    });

    it('starts at once when the game was not voted for', async () => {
      s.rt = makeRuntime(s.base, { startDelayMs: 1000 });
      join(s.rt, 0);
      join(s.rt, 1);
      await s.rt.runner.start(s.rt.groupId, [id(s.rt, 0), id(s.rt, 1)], 'tictactoe', false);
      expect(s.rt.runner.activeCount()).toBe(1);
      expect(s.rt.sched.delays).not.toContain(1000);
    });

    it('persists the match, seats players in Ready order and sends each viewer their view', async () => {
      const spectator = join(s.rt, 2);
      const [a, b] = await startMatch(s.rt, [1, 0]); // user 1 pressed Ready first

      const row = await s.matchRow();
      expect(row).toMatchObject({ group_id: s.rt.groupId, game_id: 'tictactoe', status: 'active', version: 0 });
      expect(Number.isInteger(row.seed)).toBe(true);
      expect(row.state.status).toBe('playing');

      const seats = await s.db.pool.query('SELECT user_id, seat, place FROM match_players ORDER BY seat');
      expect(seats.rows).toEqual([
        { user_id: id(s.rt, 1), seat: 0, place: null },
        { user_id: id(s.rt, 0), seat: 1, place: null },
      ]);

      expect(a!.match).toMatchObject({
        gameId: 'tictactoe',
        status: 'active',
        version: 0,
        players: [id(s.rt, 1), id(s.rt, 0)],
        seat: 0,
        serverTime: T0,
      });
      expect(b!.match.seat).toBe(1);
      expect(['X', 'O']).toContain(a!.match.view.yourMark);
      expect(a!.match.view.yourMark).not.toBe(b!.match.view.yourMark);
      expect(a!.match.turn.deadline).toBe(T0 + 60_000);
      expect(a!.match.turn.timeoutMs).toBe(60_000);
      expect(a!.match.turn.active).toHaveLength(1);

      expect(spectator.match.seat).toBeNull();
      expect(spectator.match.view.yourMark).toBeNull();
      expect(s.rt.sched.delays).toEqual([60_000]);
    });

    it('seeds the first-mover choice from the stored match seed', async () => {
      const [a] = await startMatch(s.rt);
      const row = await s.matchRow();
      const stored = row.state.players[0];
      expect(String(a!.match.turn.active[0])).toBe(stored);
    });

    it('returns the room to the lobby and tells players when the game cannot start', async () => {
      const games = registryOf(brokenGame('explodes', { init: () => { throw new Error('boom'); } }));
      s.rt = makeRuntime(s.base, { games, gameId: 'explodes' });
      const conns = [join(s.rt, 0), join(s.rt, 1)];
      for (const c of conns) s.rt.hub.setReady(c, true);
      await until(() => conns.every((c) => c.errors.includes('match_failed')), 'match_failed');

      expect(conns[0]!.lobby.phase).toBe('lobby');
      expect((await s.db.pool.query('SELECT 1 FROM matches')).rowCount).toBe(0);
      expect(s.rt.errors.length).toBeGreaterThan(0);
      expect(s.rt.runner.activeCount()).toBe(0);
    });

    it('refuses a player count the game does not support', async () => {
      // Hub allows 2-3 players, tic-tac-toe only 2: three ready players must not start.
      s.rt = makeRuntime(s.base, { limits: { min: 2, max: 3 } });
      const conns = [join(s.rt, 0), join(s.rt, 1), join(s.rt, 2)];
      for (const c of conns) s.rt.hub.setReady(c, true);
      await until(() => conns.every((c) => c.errors.includes('match_failed')), 'match_failed');
      expect(conns[0]!.lobby.phase).toBe('lobby');
    });

    it('survives a database failure on start and works again afterwards', async () => {
      await s.db.pool.query('ALTER TABLE matches RENAME TO matches_off');
      const conns = [join(s.rt, 0), join(s.rt, 1)];
      for (const c of conns) s.rt.hub.setReady(c, true);
      await until(() => conns.every((c) => c.errors.includes('match_failed')), 'match_failed');
      expect(conns[0]!.lobby.phase).toBe('lobby');
      await s.db.pool.query('ALTER TABLE matches_off RENAME TO matches');

      for (const c of conns) s.rt.hub.setReady(c, true);
      await until(() => s.rt.runner.activeCount() === 1, 'second attempt to start');
    });

    it('allows only one active match per group at the database level', async () => {
      const args = { groupId: s.rt.groupId, gameId: 'tictactoe', seed: 1, state: {}, deadlineMs: null, playerIds: [id(s.rt, 0), id(s.rt, 1)] };
      await insertMatch(s.db.pool, args);
      await expect(insertMatch(s.db.pool, args)).rejects.toMatchObject({ code: '23505' });
    });
  });

  // -------------------------------------------------------------------------
  describe('actions', () => {
    it('applies a move, persists it, bumps the version and shows both players the new board', async () => {
      const [a, b] = await startMatch(s.rt);
      const { x, o } = xo(s.rt, a!);
      s.rt.clock.now += 5_000;

      expect(await move(s.rt, x, 4)).toEqual({ ok: true });

      const row = await s.matchRow();
      expect(row.version).toBe(1);
      expect(row.state.board[4]).toBe(0);
      for (const c of [a!, b!]) {
        expect(c.match.version).toBe(1);
        expect(c.match.view.board[4]).toBe('X');
        expect(c.match.turn.active).toEqual([o]);
        expect(c.match.turn.deadline).toBe(T0 + 5_000 + 60_000);
      }
    });

    it('re-arms the deadline timer after every move and drops the old one', async () => {
      const [a] = await startMatch(s.rt);
      const { x, o } = xo(s.rt, a!);
      expect(s.rt.sched.pending).toBe(1);
      s.rt.clock.now += 10_000;
      await move(s.rt, x, 0);
      await move(s.rt, o, 1);
      expect(s.rt.sched.pending).toBe(1);
      expect(s.rt.sched.delays).toEqual([60_000]);
    });

    it('rejects bad input without touching state', async () => {
      const [a] = await startMatch(s.rt);
      const { x, o } = xo(s.rt, a!);
      await move(s.rt, x, 4);

      expect(await move(s.rt, x, 0)).toEqual({ ok: false, error: 'not_your_turn' });
      expect(await move(s.rt, o, 4)).toEqual({ ok: false, error: 'cell_taken' });
      expect(await s.rt.runner.handleAction(s.rt.groupId, o, { type: 'place', cell: 99 })).toEqual({ ok: false, error: 'bad_action' });
      expect(await s.rt.runner.handleAction(s.rt.groupId, o, undefined)).toEqual({ ok: false, error: 'bad_action' });
      expect(await s.rt.runner.handleAction(s.rt.groupId, id(s.rt, 2), { type: 'place', cell: 0 })).toEqual({ ok: false, error: 'not_a_player' });
      expect(await s.rt.runner.handleAction(9999, o, { type: 'place', cell: 0 })).toEqual({ ok: false, error: 'no_match' });

      expect((await s.matchRow()).version).toBe(1);
    });

    it('serializes simultaneous actions: only the first of two racing moves wins', async () => {
      const [a] = await startMatch(s.rt);
      const { x, o } = xo(s.rt, a!);

      const results = await Promise.all([move(s.rt, x, 0), move(s.rt, x, 1), move(s.rt, o, 0)]);
      expect(results).toEqual([
        { ok: true },
        { ok: false, error: 'not_your_turn' },
        { ok: false, error: 'cell_taken' },
      ]);
      const row = await s.matchRow();
      expect(row.version).toBe(1);
      expect(row.state.board.filter((c: unknown) => c !== null)).toHaveLength(1);
    });

    it('keeps in-memory state unchanged when persisting fails, and recovers afterwards', async () => {
      const [a, b] = await startMatch(s.rt);
      const { x, o } = xo(s.rt, a!);
      await move(s.rt, x, 0);

      await s.db.pool.query('ALTER TABLE matches RENAME TO matches_off');
      expect(await move(s.rt, o, 1)).toEqual({ ok: false, error: 'internal' });
      await s.db.pool.query('ALTER TABLE matches_off RENAME TO matches');

      // Nothing leaked to clients or memory: it is still O's turn and cell 1 is free.
      expect(a!.match.view.board[1]).toBeNull();
      expect(b!.match.version).toBe(1);
      expect(await move(s.rt, o, 1)).toEqual({ ok: true });
      expect((await s.matchRow()).version).toBe(2);
    });

    it('sends updates to every open connection of a player', async () => {
      const [a] = await startMatch(s.rt);
      const second = join(s.rt, 0); // same user, second device
      const { x } = xo(s.rt, a!);
      await move(s.rt, x, 4);
      expect(second.match.version).toBe(1);
    });

    it('turns a throwing game into an error reply and keeps the match alive', async () => {
      const games = registryOf(brokenGame('thrower', { applyAction: () => { throw new Error('boom'); } }));
      s.rt = makeRuntime(s.base, { games, gameId: 'thrower' });
      await startMatch(s.rt);
      expect(await pick(s.rt, id(s.rt, 0), 5)).toEqual({ ok: false, error: 'internal' });
      expect(s.rt.errors.length).toBeGreaterThan(0);
      expect(s.rt.runner.activeCount()).toBe(1);
      expect((await s.matchRow()).version).toBe(0);
    });
  });

  // -------------------------------------------------------------------------
  describe('finishing', () => {
    async function playToWin(a: FakeConn) {
      const { x, o } = xo(s.rt, a);
      for (const [who, cell] of [[x, 0], [o, 3], [x, 1], [o, 4], [x, 2]] as const) {
        expect(await move(s.rt, who, cell)).toEqual({ ok: true });
      }
      return { x, o };
    }

    it('records the result, tells everyone, calls the hook and returns the room to the lobby', async () => {
      const spectator = join(s.rt, 2);
      const [a, b] = await startMatch(s.rt);
      const { x, o } = await playToWin(a!);

      const row = await s.matchRow();
      expect(row.status).toBe('finished');
      expect(row.finished_at).not.toBeNull();
      expect(row.outcome.placements).toEqual(
        expect.arrayContaining([{ userId: x, place: 1 }, { userId: o, place: 2 }]),
      );
      const places = await s.db.pool.query('SELECT user_id, place FROM match_players ORDER BY place');
      expect(places.rows).toEqual([{ user_id: x, place: 1 }, { user_id: o, place: 2 }]);

      for (const c of [a!, b!, spectator]) {
        expect(c.match.status).toBe('finished');
        expect(c.match.outcome.placements).toEqual(
          expect.arrayContaining([{ userId: x, place: 1 }, { userId: o, place: 2 }]),
        );
        expect(c.match.turn).toEqual({ active: [], deadline: null, timeoutMs: 60_000 });
        await until(() => c.lobby?.phase === 'lobby', 'lobby phase');
      }

      expect(s.rt.finished).toEqual([
        {
          matchId: row.id,
          groupId: s.rt.groupId,
          gameId: 'tictactoe',
          ratingWeight: 0.5,
          placements: expect.arrayContaining([{ userId: x, place: 1 }, { userId: o, place: 2 }]),
        },
      ]);
      expect(s.rt.runner.activeCount()).toBe(0);
      expect(s.rt.sched.pending).toBe(0);
    });

    it('rejects actions after the match ended', async () => {
      const [a] = await startMatch(s.rt);
      const { o } = await playToWin(a!);
      expect(await move(s.rt, o, 8)).toEqual({ ok: false, error: 'no_match' });
    });

    it('lets the same players start the next match right away', async () => {
      const [a, b] = await startMatch(s.rt);
      await playToWin(a!);
      await until(() => a!.lobby.phase === 'lobby', 'lobby');
      s.rt.hub.setReady(a!, true);
      s.rt.hub.setReady(b!, true);
      await until(() => s.rt.runner.activeCount() === 1, 'second match');
      expect((await s.db.pool.query('SELECT 1 FROM matches')).rowCount).toBe(2);
      expect((await s.db.pool.query("SELECT 1 FROM matches WHERE status = 'active'")).rowCount).toBe(1);
    });

    it('records a draw with both players in first place', async () => {
      const [a] = await startMatch(s.rt);
      const { x, o } = xo(s.rt, a!);
      // X: 0 2 3 7 8 and O: 1 4 5 6 give a full board without a line.
      const seq = [[x, 0], [o, 1], [x, 2], [o, 4], [x, 3], [o, 5], [x, 7], [o, 6], [x, 8]] as const;
      for (const [who, cell] of seq) expect(await move(s.rt, who, cell)).toEqual({ ok: true });
      const places = await s.db.pool.query('SELECT place FROM match_players');
      expect(places.rows.map((r) => r.place)).toEqual([1, 1]);
    });

    it('a failing onMatchFinished hook does not block returning to the lobby', async () => {
      s.rt = makeRuntime(s.base);
      (s.rt.runner as any).onMatchFinished = async () => {
        throw new Error('rating service down');
      };
      const [a] = await startMatch(s.rt);
      await playToWin(a!);
      await until(() => a!.lobby.phase === 'lobby', 'lobby');
      expect(s.rt.errors.some((e) => String(e[0]).includes('onMatchFinished'))).toBe(true);
    });
  });
});
