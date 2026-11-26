import { Room, type GameLimits, type GameOption, type LobbyUser, type SetReadyResult, type SetVoteResult } from './room.js';

/** Transport-agnostic client connection. */
export interface Connection {
  send(data: string): void;
  close(code: number, reason?: string): void;
}

export interface HubHandlers {
  /**
   * Called once when a match should begin. The hub is already in the "playing" phase.
   * `voted` is true when the game was chosen by a vote, which players have just watched end.
   */
  onMatchStart?: (groupId: number, playerIds: number[], gameId: string | null, voted: boolean) => void;
  /** Called after a connection has been welcomed and received the lobby state. */
  onConnected?: (groupId: number, userId: number, conn: Connection) => void;
  /**
   * How many of the users connected to the group right now are watching its match rather than playing
   * it. Sent with every lobby update, so the count follows people coming and going.
   */
  countWatchers?: (groupId: number, onlineUserIds: number[]) => number;
}

export interface HubOptions extends HubHandlers {
  /** Games the players vote on. Takes precedence over `limits`. */
  games?: readonly GameOption[];
  /** Games the test group votes on instead of `games` (public ones plus the ones in testing). */
  testGames?: readonly GameOption[];
  /** A room that always plays one game, without voting. */
  limits?: GameLimits;
  /** Tie-break between games with equal votes; Math.random by default. */
  random?: () => number;
  /** How long the game vote lasts. */
  voteMs?: number;
  /** How long a disconnected player keeps their seat in the lobby. */
  graceMs?: number;
  maxConnectionsPerUser?: number;
  now?: () => number;
}

interface Attached {
  groupId: number;
  userId: number;
}

/** Where a connection comes from. */
export interface ConnectOptions {
  /** The group is the test group and gets `HubOptions.testGames`. */
  testGroup?: boolean;
}

export type ConnectResult = { ok: true } | { ok: false; code: 'too_many_connections' };

const DEFAULTS = { graceMs: 15_000, maxConnectionsPerUser: 5 };

/**
 * Owns all rooms and live connections. Everything here is synchronous,
 * so a state change and its broadcast can never interleave with another.
 */
export class LobbyHub {
  private readonly rooms = new Map<number, Room>();
  private readonly byGroup = new Map<number, Set<Connection>>();
  private readonly attached = new Map<Connection, Attached>();
  private readonly graceMs: number;
  private readonly maxPerUser: number;
  private readonly now: () => number;
  private handlers: HubHandlers;

  constructor(private readonly opts: HubOptions) {
    this.handlers = {
      onMatchStart: opts.onMatchStart,
      onConnected: opts.onConnected,
      countWatchers: opts.countWatchers,
    };
    this.graceMs = opts.graceMs ?? DEFAULTS.graceMs;
    this.maxPerUser = opts.maxConnectionsPerUser ?? DEFAULTS.maxConnectionsPerUser;
    this.now = opts.now ?? Date.now;
  }

  connect(groupId: number, user: LobbyUser, conn: Connection, options: ConnectOptions = {}): ConnectResult {
    if (this.attached.has(conn)) return { ok: true };

    let userConns = 0;
    for (const a of this.attached.values()) {
      if (a.groupId === groupId && a.userId === user.userId) userConns++;
    }
    if (userConns >= this.maxPerUser) return { ok: false, code: 'too_many_connections' };

    const room = this.roomFor(groupId, options.testGroup ?? false);
    room.connectionOpened(user);
    this.attached.set(conn, { groupId, userId: user.userId });
    let set = this.byGroup.get(groupId);
    if (!set) this.byGroup.set(groupId, (set = new Set()));
    set.add(conn);

    conn.send(JSON.stringify({ type: 'welcome', you: user.userId }));
    this.afterChange(groupId, room);
    this.handlers.onConnected?.(groupId, user.userId, conn);
    return { ok: true };
  }

  /** Bind or replace the event handlers after construction (breaks the hub/runner cycle). */
  setHandlers(handlers: HubHandlers): void {
    this.handlers = { ...this.handlers, ...handlers };
  }

  /**
   * Send each connection in the room its own payload (e.g. a per-viewer game view).
   * `build` returns null to skip a connection.
   */
  broadcastEach(groupId: number, build: (userId: number) => string | null): void {
    for (const conn of this.byGroup.get(groupId) ?? []) {
      const attached = this.attached.get(conn);
      if (!attached) continue;
      const payload = build(attached.userId);
      if (payload !== null) conn.send(payload);
    }
  }

  /** A player changed their nameplate: every room they are in shows it at once. */
  setNameplate(userId: number, nameplate: string | null): void {
    for (const [groupId, room] of this.rooms) {
      if (room.setNameplate(userId, nameplate)) this.afterChange(groupId, room);
    }
  }

  /** The users with at least one open connection to the group, each once. */
  onlineUsers(groupId: number): number[] {
    const ids = new Set<number>();
    for (const conn of this.byGroup.get(groupId) ?? []) {
      const a = this.attached.get(conn);
      if (a) ids.add(a.userId);
    }
    return [...ids];
  }

  /** Put a room into the "playing" phase for a match that survived a server restart. */
  restoreMatch(groupId: number, players: LobbyUser[]): void {
    const room = this.roomFor(groupId);
    room.restoreMatch(players, this.now());
    this.afterChange(groupId, room);
  }

  disconnect(conn: Connection): void {
    const a = this.attached.get(conn);
    if (!a) return;
    this.attached.delete(conn);
    this.byGroup.get(a.groupId)?.delete(conn);

    const room = this.rooms.get(a.groupId);
    if (!room) return;
    room.connectionClosed(a.userId, this.now());
    this.afterChange(a.groupId, room);
  }

  setReady(conn: Connection, ready: boolean): SetReadyResult {
    const a = this.attached.get(conn);
    if (!a) return 'unknown_user';
    const room = this.rooms.get(a.groupId);
    if (!room) return 'unknown_user';

    const result = room.setReady(a.userId, ready);
    if (result === 'ok') this.afterChange(a.groupId, room);
    return result;
  }

  setVote(conn: Connection, gameId: string | null): SetVoteResult {
    const a = this.attached.get(conn);
    if (!a) return 'unknown_user';
    const room = this.rooms.get(a.groupId);
    if (!room) return 'unknown_user';

    const result = room.setVote(a.userId, gameId);
    if (result === 'ok') this.afterChange(a.groupId, room);
    return result;
  }

  /** Called by the match runner when the match is over. */
  endMatch(groupId: number): void {
    const room = this.rooms.get(groupId);
    if (!room || room.currentPhase !== 'playing') return;
    room.endMatch();
    this.afterChange(groupId, room);
  }

  /** Expire disconnected players. Call periodically. */
  sweep(): void {
    const t = this.now();
    for (const [groupId, room] of this.rooms) {
      if (room.sweep(t, this.graceMs) || room.voteExpired(t)) this.afterChange(groupId, room);
    }
  }

  /** Close every connection (server shutdown). */
  closeAll(code = 1001, reason = 'server_shutdown'): void {
    for (const conn of [...this.attached.keys()]) conn.close(code, reason);
  }

  roomCount(): number {
    return this.rooms.size;
  }

  private config(testGroup: boolean): readonly GameOption[] | GameLimits {
    const { games, testGames, limits } = this.opts;
    if (testGroup && testGames && testGames.length > 0) return testGames;
    if (games && games.length > 0) return games;
    if (limits) return limits;
    throw new Error('LobbyHub needs `games` or `limits`');
  }

  private roomFor(groupId: number, testGroup = false): Room {
    let room = this.rooms.get(groupId);
    if (!room) {
      this.rooms.set(groupId, (room = new Room(this.config(testGroup), { random: this.opts.random, voteMs: this.opts.voteMs })));
    } else if (testGroup !== room.testGroup) {
      // A room restored after a restart is made before anybody connects; the first connection says
      // which kind of group it is.
      room.useGames(this.config(testGroup), testGroup);
    }
    return room;
  }

  /** Start a match if the rules allow, broadcast state, drop the room if nobody is left. */
  private afterChange(groupId: number, room: Room): void {
    const wasVoting = room.currentPhase === 'voting';
    const plan = room.advance(this.now());
    if (plan) room.startMatch(plan.players, plan.gameId);

    if (room.isEmpty && room.currentPhase === 'lobby') {
      this.rooms.delete(groupId);
      this.byGroup.delete(groupId);
      return;
    }

    const watching = this.handlers.countWatchers?.(groupId, this.onlineUsers(groupId)) ?? 0;
    const payload = JSON.stringify({ type: 'state', state: room.snapshot(), serverTime: this.now(), watching });
    for (const conn of this.byGroup.get(groupId) ?? []) conn.send(payload);

    if (plan) this.handlers.onMatchStart?.(groupId, plan.players, plan.gameId, wasVoting);
  }
}
