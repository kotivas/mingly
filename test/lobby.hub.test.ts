import { beforeEach, describe, expect, it } from 'vitest';
import { LobbyHub, type Connection } from '../src/lobby/hub.js';
import type { LobbyUser } from '../src/lobby/room.js';
import { soloGame } from './helpers/games.js';

class FakeConn implements Connection {
  messages: any[] = [];
  closed: { code: number; reason?: string } | null = null;
  send(data: string): void {
    this.messages.push(JSON.parse(data));
  }
  close(code: number, reason?: string): void {
    this.closed = { code, reason };
  }
  get states() {
    return this.messages.filter((m) => m.type === 'state').map((m) => m.state);
  }
  get lastState() {
    return this.states.at(-1);
  }
}

const user = (userId: number): LobbyUser => ({
  userId,
  firstName: `P${userId}`,
  lastName: null,
  username: null,
  photoUrl: null,
  tag: null,
  isAdmin: false,
});

describe('LobbyHub', () => {
  let clock: number;
  let started: Array<[number, number[]]>;
  let hub: LobbyHub;

  beforeEach(() => {
    clock = 0;
    started = [];
    hub = new LobbyHub({
      games: [soloGame()],
      graceMs: 10_000,
      maxConnectionsPerUser: 2,
      now: () => clock,
      onMatchStart: (g, p) => started.push([g, p]),
    });
  });

  it('greets a new connection with welcome, then state', () => {
    const c = new FakeConn();
    hub.connect(1, user(7), c);
    expect(c.messages[0]).toEqual({ type: 'welcome', you: 7 });
    expect(c.messages[1].type).toBe('state');
    expect(c.lastState.players.map((p: any) => p.userId)).toEqual([7]);
  });

  it('broadcasts changes to everyone in the room only', () => {
    const a = new FakeConn();
    const b = new FakeConn();
    const other = new FakeConn();
    hub.connect(1, user(1), a);
    hub.connect(1, user(2), b);
    hub.connect(2, user(3), other);
    const otherBefore = other.messages.length;

    hub.setReady(a, true);

    expect(a.lastState.players[0].ready).toBe(true);
    expect(b.lastState.players[0].ready).toBe(true);
    expect(other.messages).toHaveLength(otherBefore);
  });

  it('starts the match once, broadcasts the playing state and calls the hook', () => {
    const a = new FakeConn();
    const b = new FakeConn();
    hub.connect(1, user(1), a);
    hub.connect(1, user(2), b);
    hub.setReady(a, true);
    expect(started).toEqual([]);
    hub.setReady(b, true);

    expect(started).toEqual([[1, [1, 2]]]);
    for (const c of [a, b]) {
      expect(c.lastState.phase).toBe('playing');
      expect(c.lastState.match.players).toEqual([1, 2]);
    }
    // Further activity does not start it again.
    hub.setReady(a, true);
    expect(started).toHaveLength(1);
  });

  it('reports errors for ready during a match and for unknown connections', () => {
    const a = new FakeConn();
    const b = new FakeConn();
    hub.connect(1, user(1), a);
    hub.connect(1, user(2), b);
    hub.setReady(a, true);
    hub.setReady(b, true);
    expect(hub.setReady(a, true)).toBe('match_in_progress');
    expect(hub.setReady(new FakeConn(), true)).toBe('unknown_user');
  });

  it('returns to the lobby on endMatch', () => {
    const a = new FakeConn();
    const b = new FakeConn();
    hub.connect(1, user(1), a);
    hub.connect(1, user(2), b);
    hub.setReady(a, true);
    hub.setReady(b, true);
    hub.endMatch(1);
    expect(a.lastState.phase).toBe('lobby');
    expect(a.lastState.players.every((p: any) => !p.ready)).toBe(true);

    hub.endMatch(1); // no-op in lobby
    hub.endMatch(404); // unknown room
  });

  it('shows a disconnected player as offline, then removes them after the grace period', () => {
    const a = new FakeConn();
    const b = new FakeConn();
    hub.connect(1, user(1), a);
    hub.connect(1, user(2), b);

    hub.disconnect(b);
    expect(a.lastState.players.find((p: any) => p.userId === 2).online).toBe(false);

    clock = 9_999;
    hub.sweep();
    expect(a.lastState.players).toHaveLength(2);

    clock = 10_000;
    hub.sweep();
    expect(a.lastState.players.map((p: any) => p.userId)).toEqual([1]);
  });

  it('lets a player return within the grace period with state intact', () => {
    const a = new FakeConn();
    const b = new FakeConn();
    hub.connect(1, user(1), a);
    hub.connect(1, user(2), b);
    hub.setReady(a, true);
    hub.disconnect(a);
    clock = 5_000;
    hub.sweep();

    const a2 = new FakeConn();
    hub.connect(1, user(1), a2);
    const me = a2.lastState.players.find((p: any) => p.userId === 1);
    expect(me).toMatchObject({ online: true, ready: true });
  });

  it('does not start a match with a ready player who just went offline', () => {
    const a = new FakeConn();
    const b = new FakeConn();
    hub.connect(1, user(1), a);
    hub.connect(1, user(2), b);
    hub.setReady(a, true);
    hub.disconnect(a);
    hub.setReady(b, true);
    expect(started).toEqual([]);
  });

  it('removes the room when the last player is gone', () => {
    const a = new FakeConn();
    hub.connect(1, user(1), a);
    expect(hub.roomCount()).toBe(1);
    hub.disconnect(a);
    clock = 10_000;
    hub.sweep();
    expect(hub.roomCount()).toBe(0);
  });

  it('limits connections per user, per room', () => {
    hub.connect(1, user(1), new FakeConn());
    hub.connect(1, user(1), new FakeConn());
    expect(hub.connect(1, user(1), new FakeConn())).toEqual({
      ok: false,
      code: 'too_many_connections',
    });
    expect(hub.connect(2, user(1), new FakeConn())).toEqual({ ok: true });
  });

  it('is safe to connect and disconnect the same connection twice', () => {
    const a = new FakeConn();
    hub.connect(1, user(1), a);
    hub.connect(1, user(1), a);
    expect(a.states.at(-1).players).toHaveLength(1);
    hub.disconnect(a);
    hub.disconnect(a);
  });

  it('closeAll closes every connection', () => {
    const a = new FakeConn();
    const b = new FakeConn();
    hub.connect(1, user(1), a);
    hub.connect(2, user(2), b);
    hub.closeAll();
    expect(a.closed?.code).toBe(1001);
    expect(b.closed?.code).toBe(1001);
  });
});
