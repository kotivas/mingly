import { describe, expect, it } from 'vitest';
import { Room, type LobbyUser } from '../src/lobby/room.js';

const user = (userId: number): LobbyUser => ({
  userId,
  firstName: `P${userId}`,
  lastName: null,
  username: null,
  photoUrl: null,
  tag: null,
  isAdmin: false,
});

function roomWith(limits: { min: number; max: number }, ...ids: number[]): Room {
  const room = new Room(limits);
  for (const id of ids) room.connectionOpened(user(id));
  return room;
}

describe('Room start rules', () => {
  it('does not start with too few ready players', () => {
    const room = roomWith({ min: 2, max: 2 }, 1, 2);
    expect(room.pickPlayers()).toBeNull();
    room.setReady(1, true);
    expect(room.pickPlayers()).toBeNull();
  });

  it('starts a 2-seat game as soon as two players are ready, even with others online', () => {
    const room = roomWith({ min: 2, max: 2 }, 1, 2, 3);
    room.setReady(1, true);
    room.setReady(3, true);
    expect(room.pickPlayers()).toEqual([1, 3]);
  });

  it('gives seats to the first players who pressed Ready', () => {
    const room = roomWith({ min: 2, max: 2 }, 1, 2, 3);
    room.setReady(3, true);
    room.setReady(1, true);
    room.setReady(2, true);
    // The room would already have started at two; this checks the ordering rule itself.
    expect(room.pickPlayers()).toEqual([3, 1]);
  });

  it('un-readying gives up the seat order', () => {
    const room = roomWith({ min: 2, max: 3 }, 1, 2, 3);
    room.setReady(1, true);
    room.setReady(2, true);
    room.setReady(1, false);
    room.setReady(1, true);
    room.setReady(3, true);
    expect(room.pickPlayers()).toEqual([2, 1, 3]);
  });

  it('starts a flexible game only when every online player is ready', () => {
    const room = roomWith({ min: 2, max: 4 }, 1, 2, 3);
    room.setReady(1, true);
    room.setReady(2, true);
    expect(room.pickPlayers()).toBeNull();
    room.setReady(3, true);
    expect(room.pickPlayers()).toEqual([1, 2, 3]);
  });

  it('starts a flexible game once all seats are filled', () => {
    const room = roomWith({ min: 2, max: 3 }, 1, 2, 3, 4);
    room.setReady(1, true);
    room.setReady(2, true);
    room.setReady(3, true);
    expect(room.pickPlayers()).toEqual([1, 2, 3]);
  });

  it('never starts a solo game below the minimum', () => {
    const room = roomWith({ min: 2, max: 2 }, 1);
    room.setReady(1, true);
    expect(room.pickPlayers()).toBeNull();
  });

  it('ignores offline players when counting ready', () => {
    const room = roomWith({ min: 2, max: 2 }, 1, 2);
    room.setReady(1, true);
    room.setReady(2, true);
    room.connectionClosed(2, 0);
    expect(room.pickPlayers()).toBeNull();
    room.connectionOpened(user(2));
    expect(room.pickPlayers()).toEqual([1, 2]);
  });
});

describe('Room presence', () => {
  it('keeps ready state across a quick reconnect', () => {
    const room = roomWith({ min: 2, max: 2 }, 1, 2);
    room.setReady(1, true);
    room.connectionClosed(1, 1000);
    expect(room.sweep(1000 + 14_999, 15_000)).toBe(false);
    room.connectionOpened(user(1));
    const p = room.snapshot().players.find((x) => x.userId === 1)!;
    expect(p).toMatchObject({ online: true, ready: true });
  });

  it('drops a player after the grace period', () => {
    const room = roomWith({ min: 2, max: 2 }, 1, 2);
    room.connectionClosed(1, 1000);
    expect(room.sweep(1000 + 15_000, 15_000)).toBe(true);
    expect(room.snapshot().players.map((p) => p.userId)).toEqual([2]);
  });

  it('treats several connections of one user as one player', () => {
    const room = roomWith({ min: 2, max: 2 }, 1);
    room.connectionOpened(user(1));
    expect(room.snapshot().players).toHaveLength(1);
    room.connectionClosed(1, 0);
    expect(room.snapshot().players[0]!.online).toBe(true);
    room.connectionClosed(1, 5);
    expect(room.snapshot().players[0]!.online).toBe(false);
  });

  it('refreshes profile data on reconnect', () => {
    const room = roomWith({ min: 2, max: 2 }, 1);
    room.connectionOpened({ ...user(1), firstName: 'Renamed' });
    expect(room.snapshot().players[0]!.firstName).toBe('Renamed');
  });

  it('rejects ready for unknown users', () => {
    expect(roomWith({ min: 2, max: 2 }).setReady(9, true)).toBe('unknown_user');
  });

  it('keeps join order in the player list', () => {
    const room = roomWith({ min: 2, max: 2 }, 5, 3, 9);
    expect(room.snapshot().players.map((p) => p.userId)).toEqual([5, 3, 9]);
  });
});

describe('Room match lifecycle', () => {
  function started() {
    const room = roomWith({ min: 2, max: 2 }, 1, 2, 3);
    room.setReady(1, true);
    room.setReady(2, true);
    room.startMatch(room.pickPlayers()!);
    return room;
  }

  it('moves to playing, clears ready flags and marks who is in the match', () => {
    const room = started();
    const s = room.snapshot();
    expect(s.phase).toBe('playing');
    expect(s.match).toEqual({ players: [1, 2], gameId: null, votes: [] });
    expect(s.players.map((p) => [p.userId, p.inMatch, p.ready])).toEqual([
      [1, true, false],
      [2, true, false],
      [3, false, false],
    ]);
  });

  it('rejects ready while a match is running and never picks players again', () => {
    const room = started();
    expect(room.setReady(3, true)).toBe('match_in_progress');
    expect(room.pickPlayers()).toBeNull();
  });

  it('keeps offline match players until the match ends', () => {
    const room = started();
    room.connectionClosed(1, 0);
    expect(room.sweep(1_000_000, 15_000)).toBe(false);
    expect(room.snapshot().players.map((p) => p.userId)).toContain(1);
  });

  it('still drops offline spectators during a match', () => {
    const room = started();
    room.connectionClosed(3, 0);
    expect(room.sweep(20_000, 15_000)).toBe(true);
  });

  it('returns to the lobby, resets state and drops absent players', () => {
    const room = started();
    room.connectionClosed(1, 0);
    room.endMatch();
    const s = room.snapshot();
    expect(s.phase).toBe('lobby');
    expect(s.match).toBeNull();
    expect(s.players.map((p) => p.userId)).toEqual([2, 3]);
    expect(s.players.every((p) => !p.ready && !p.inMatch)).toBe(true);
    expect(room.setReady(2, true)).toBe('ok');
  });
});
