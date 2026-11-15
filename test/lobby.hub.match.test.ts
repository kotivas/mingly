import { describe, expect, it } from 'vitest';
import { LobbyHub } from '../src/lobby/hub.js';
import { Room, type LobbyUser } from '../src/lobby/room.js';
import { FakeConn } from './helpers/runtime.js';

const user = (userId: number): LobbyUser => ({
  userId,
  firstName: `P${userId}`,
  lastName: null,
  username: null,
  photoUrl: null,
  tag: null,
  isAdmin: false,
});

describe('LobbyHub match integration points', () => {
  it('calls onConnected after welcome and the lobby state', () => {
    const seen: Array<[number, number, string[]]> = [];
    const hub = new LobbyHub({
      limits: { min: 2, max: 2 },
      onConnected: (g, u, conn) => seen.push([g, u, (conn as FakeConn).messages.map((m) => m.type)]),
    });
    hub.connect(5, user(7), new FakeConn());
    expect(seen).toEqual([[5, 7, ['welcome', 'state']]]);
  });

  it('does not call onConnected for refused connections', () => {
    let calls = 0;
    const hub = new LobbyHub({ limits: { min: 2, max: 2 }, maxConnectionsPerUser: 1, onConnected: () => calls++ });
    hub.connect(1, user(1), new FakeConn());
    hub.connect(1, user(1), new FakeConn());
    expect(calls).toBe(1);
  });

  it('setHandlers replaces only the handlers it is given', () => {
    const log: string[] = [];
    const hub = new LobbyHub({
      limits: { min: 2, max: 2 },
      onConnected: () => log.push('connected-1'),
      onMatchStart: () => log.push('start-1'),
    });
    hub.setHandlers({ onMatchStart: () => log.push('start-2') });

    const a = new FakeConn();
    const b = new FakeConn();
    hub.connect(1, user(1), a);
    hub.connect(1, user(2), b);
    hub.setReady(a, true);
    hub.setReady(b, true);
    expect(log).toEqual(['connected-1', 'connected-1', 'start-2']);
  });

  it('broadcastEach sends every connection its own payload and skips nulls', () => {
    const hub = new LobbyHub({ limits: { min: 2, max: 2 } });
    const a = new FakeConn();
    const b = new FakeConn();
    const other = new FakeConn();
    hub.connect(1, user(1), a);
    hub.connect(1, user(2), b);
    hub.connect(2, user(3), other);
    const before = [a, b, other].map((c) => c.messages.length);

    hub.broadcastEach(1, (userId) => (userId === 2 ? null : JSON.stringify({ type: 'x', for: userId })));

    expect(a.messages.at(-1)).toEqual({ type: 'x', for: 1 });
    expect(b.messages).toHaveLength(before[1]!);
    expect(other.messages).toHaveLength(before[2]!);
  });

  it('broadcastEach builds one payload per connection, so multi-device users get all of them', () => {
    const hub = new LobbyHub({ limits: { min: 2, max: 2 } });
    const phone = new FakeConn();
    const desktop = new FakeConn();
    hub.connect(1, user(1), phone);
    hub.connect(1, user(1), desktop);
    hub.broadcastEach(1, (u) => JSON.stringify({ type: 'x', for: u }));
    expect(phone.messages.at(-1)).toEqual({ type: 'x', for: 1 });
    expect(desktop.messages.at(-1)).toEqual({ type: 'x', for: 1 });
  });

  it('broadcastEach on an unknown room is a no-op', () => {
    new LobbyHub({ limits: { min: 2, max: 2 } }).broadcastEach(99, () => 'x');
  });

  it('restoreMatch puts the room into the playing phase with offline players', () => {
    let clock = 1000;
    const hub = new LobbyHub({ limits: { min: 2, max: 2 }, now: () => clock, graceMs: 100 });
    hub.restoreMatch(1, [user(1), user(2)]);

    const late = new FakeConn();
    hub.connect(1, user(3), late);
    expect(late.lobby.phase).toBe('playing');
    expect(late.lobby.match.players).toEqual([1, 2]);
    expect(late.lobby.players.map((p: any) => [p.userId, p.online, p.inMatch])).toEqual([
      [1, false, true],
      [2, false, true],
      [3, true, false],
    ]);

    // Match players are not swept while the match runs, however long they are away.
    clock += 1_000_000;
    hub.sweep();
    expect(late.lobby.players.map((p: any) => p.userId)).toEqual([1, 2, 3]);

    // A restored player simply reconnects.
    const back = new FakeConn();
    hub.connect(1, user(1), back);
    expect(back.lobby.players.find((p: any) => p.userId === 1).online).toBe(true);
  });

  it('endMatch after restoreMatch drops players who never came back', () => {
    const hub = new LobbyHub({ limits: { min: 2, max: 2 } });
    hub.restoreMatch(1, [user(1), user(2)]);
    const a = new FakeConn();
    hub.connect(1, user(1), a);
    hub.endMatch(1);
    expect(a.lobby.phase).toBe('lobby');
    expect(a.lobby.players.map((p: any) => p.userId)).toEqual([1]);
  });
});

describe('Room.restoreMatch', () => {
  it('keeps existing presence untouched and marks only the match players', () => {
    const room = new Room({ min: 2, max: 2 });
    room.connectionOpened(user(9));
    room.restoreMatch([user(1), user(2)], 0);
    const s = room.snapshot();
    expect(s.phase).toBe('playing');
    expect(s.players.map((p) => [p.userId, p.inMatch])).toEqual([[9, false], [1, true], [2, true]]);
  });

  it('does not duplicate a player who is already present', () => {
    const room = new Room({ min: 2, max: 2 });
    room.connectionOpened(user(1));
    room.restoreMatch([user(1), user(2)], 0);
    expect(room.snapshot().players.filter((p) => p.userId === 1)).toHaveLength(1);
    expect(room.snapshot().players.find((p) => p.userId === 1)!.online).toBe(true);
  });
});
