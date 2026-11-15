// Lobby state of one group room. Pure logic: no I/O, no timers, time is passed in.

export interface LobbyUser {
  userId: number;
  firstName: string;
  lastName: string | null;
  username: string | null;
  photoUrl: string | null;
  /** Chat tag or admin title, from Telegram. */
  tag: string | null;
  isAdmin: boolean;
}

/** Player-count limits of the game that will be started. */
export interface GameLimits {
  min: number;
  max: number;
}

export type RoomPhase = 'lobby' | 'playing';

export interface LobbyPlayerView {
  userId: number;
  firstName: string;
  lastName: string | null;
  username: string | null;
  photoUrl: string | null;
  tag: string | null;
  isAdmin: boolean;
  online: boolean;
  ready: boolean;
  inMatch: boolean;
}

export interface LobbyState {
  phase: RoomPhase;
  limits: GameLimits;
  players: LobbyPlayerView[];
  /** User ids playing the current match, or null in the lobby. */
  match: { players: number[] } | null;
}

export type SetReadyResult = 'ok' | 'match_in_progress' | 'unknown_user';

interface Presence {
  user: LobbyUser;
  connections: number;
  ready: boolean;
  /** Order in which players pressed Ready; decides who gets a seat. */
  readySeq: number;
  /** Set while the user has no open connection. */
  offlineSince: number | null;
}

export class Room {
  private phase: RoomPhase = 'lobby';
  private matchPlayers: number[] | null = null;
  // Map keeps insertion order, which is the order players joined the lobby.
  private readonly presence = new Map<number, Presence>();
  private seq = 0;

  constructor(private readonly limits: GameLimits) {}

  get isEmpty(): boolean {
    return this.presence.size === 0;
  }

  get currentPhase(): RoomPhase {
    return this.phase;
  }

  connectionOpened(user: LobbyUser): void {
    const p = this.presence.get(user.userId);
    if (p) {
      p.user = user;
      p.connections++;
      p.offlineSince = null;
      return;
    }
    this.presence.set(user.userId, {
      user,
      connections: 1,
      ready: false,
      readySeq: 0,
      offlineSince: null,
    });
  }

  connectionClosed(userId: number, nowMs: number): void {
    const p = this.presence.get(userId);
    if (!p || p.connections === 0) return;
    p.connections--;
    if (p.connections === 0) p.offlineSince = nowMs;
  }

  setReady(userId: number, ready: boolean): SetReadyResult {
    const p = this.presence.get(userId);
    if (!p) return 'unknown_user';
    if (this.phase !== 'lobby') return 'match_in_progress';
    if (p.ready === ready) return 'ok';
    p.ready = ready;
    p.readySeq = ready ? ++this.seq : 0;
    return 'ok';
  }

  /**
   * Drop users who have been offline longer than `graceMs`.
   * Players of a running match are kept until the match ends.
   * Returns true if anything changed.
   */
  sweep(nowMs: number, graceMs: number): boolean {
    let changed = false;
    for (const [id, p] of this.presence) {
      if (p.offlineSince === null || nowMs - p.offlineSince < graceMs) continue;
      if (this.matchPlayers?.includes(id)) continue;
      this.presence.delete(id);
      changed = true;
    }
    return changed;
  }

  /**
   * Who should start playing now, or null.
   * Start when enough ready players fill all seats, or when every online player is ready.
   * With more ready players than seats, the first to press Ready get them.
   */
  pickPlayers(): number[] | null {
    if (this.phase !== 'lobby') return null;
    const online = [...this.presence.values()].filter((p) => p.connections > 0);
    const ready = online.filter((p) => p.ready).sort((a, b) => a.readySeq - b.readySeq);

    if (ready.length >= this.limits.max) {
      return ready.slice(0, this.limits.max).map((p) => p.user.userId);
    }
    if (ready.length >= this.limits.min && ready.length === online.length) {
      return ready.map((p) => p.user.userId);
    }
    return null;
  }

  startMatch(players: number[]): void {
    this.phase = 'playing';
    this.matchPlayers = [...players];
    for (const p of this.presence.values()) {
      p.ready = false;
      p.readySeq = 0;
    }
  }

  /**
   * Re-enter a running match after a server restart. Nobody is connected yet,
   * so every player starts offline; they return by reconnecting.
   */
  restoreMatch(users: LobbyUser[], nowMs: number): void {
    for (const user of users) {
      if (this.presence.has(user.userId)) continue;
      this.presence.set(user.userId, {
        user,
        connections: 0,
        ready: false,
        readySeq: 0,
        offlineSince: nowMs,
      });
    }
    this.phase = 'playing';
    this.matchPlayers = users.map((u) => u.userId);
  }

  /** Back to the lobby with everyone un-readied; absent players are dropped. */
  endMatch(): void {
    this.phase = 'lobby';
    this.matchPlayers = null;
    for (const [id, p] of this.presence) {
      p.ready = false;
      p.readySeq = 0;
      if (p.connections === 0) this.presence.delete(id);
    }
  }

  snapshot(): LobbyState {
    const inMatch = new Set(this.matchPlayers ?? []);
    return {
      phase: this.phase,
      limits: this.limits,
      players: [...this.presence.values()].map((p) => ({
        userId: p.user.userId,
        firstName: p.user.firstName,
        lastName: p.user.lastName,
        username: p.user.username,
        photoUrl: p.user.photoUrl,
        tag: p.user.tag,
        isAdmin: p.user.isAdmin,
        online: p.connections > 0,
        ready: p.ready,
        inMatch: inMatch.has(p.user.userId),
      })),
      match: this.matchPlayers ? { players: [...this.matchPlayers] } : null,
    };
  }
}
