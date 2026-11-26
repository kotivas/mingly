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
  /** The picture of the nameplate the player wears (a path on the site), if any. */
  nameplate?: string | null;
}

/** Player-count limits of the game that will be started. */
export interface GameLimits {
  min: number;
  max: number;
}

/** A game players can vote for. */
export interface GameOption extends GameLimits {
  id: string;
  title: string;
}

/** `lobby`: gathering ready players. `voting`: everybody is ready, choosing a game. `playing`: a match runs. */
export type RoomPhase = 'lobby' | 'voting' | 'playing';

/** Who is about to play what: the result of a start decision. */
export interface StartPlan {
  /** The voted game, or null in a room without voting. */
  gameId: string | null;
  players: number[];
}

export interface LobbyPlayerView {
  userId: number;
  firstName: string;
  lastName: string | null;
  username: string | null;
  photoUrl: string | null;
  tag: string | null;
  isAdmin: boolean;
  nameplate: string | null;
  online: boolean;
  ready: boolean;
  inMatch: boolean;
  /** The game this player voted for, or null. */
  vote: string | null;
}

export interface VotingView {
  /** The players who choose; the others only watch. */
  players: number[];
  /** Server time in ms when the vote ends by itself. */
  deadline: number;
  durationMs: number;
  /** Every game; `eligible` says whether it fits the number of voters. */
  games: Array<GameOption & { eligible: boolean }>;
}

export interface LobbyState {
  phase: RoomPhase;
  /** Fewest and most players any game of this room takes. */
  limits: GameLimits;
  players: LobbyPlayerView[];
  /** Set while the phase is `voting`. */
  voting: VotingView | null;
  /**
   * The current match, or null outside a match. `gameId` is the game that was chosen (null in a
   * room without voting) and `votes` how the voters voted, so the vote screen can show the result
   * while the match is being set up.
   */
  match: { players: number[]; gameId: string | null; votes: Array<{ userId: number; gameId: string }> } | null;
}

export type SetReadyResult = 'ok' | 'match_in_progress' | 'voting_in_progress' | 'unknown_user';
export type SetVoteResult = 'ok' | 'unknown_user' | 'not_voting' | 'not_a_voter' | 'unknown_game' | 'game_unavailable';

interface Presence {
  user: LobbyUser;
  connections: number;
  ready: boolean;
  /** Order in which players pressed Ready; decides who gets a seat. */
  readySeq: number;
  vote: string | null;
  /** Set while the user has no open connection. */
  offlineSince: number | null;
}

export interface RoomOptions {
  /** Breaks ties between games with equal votes. */
  random?: () => number;
  /** How long the vote lasts before it is counted as it stands. */
  voteMs?: number;
}

export const DEFAULT_VOTE_MS = 20_000;

export class Room {
  private phase: RoomPhase = 'lobby';
  private matchPlayers: number[] | null = null;
  private matchGameId: string | null = null;
  private matchVotes: Array<{ userId: number; gameId: string }> = [];
  private voters: number[] | null = null;
  private voteDeadline = 0;
  // Map keeps insertion order, which is the order players joined the lobby.
  private readonly presence = new Map<number, Presence>();
  private seq = 0;

  private options: GameOption[];
  private readonly fixed: GameLimits | null;
  private readonly random: () => number;
  private readonly voteMs: number;

  /**
   * `config` is either the limits of the single game this room plays, or the list of games the
   * players vote on once everybody is ready.
   */
  constructor(config: GameLimits | readonly GameOption[], opts: RoomOptions = {}) {
    if (Array.isArray(config)) {
      if (config.length === 0) throw new Error('A room needs at least one game');
      this.options = [...config];
      this.fixed = null;
    } else {
      this.options = [];
      this.fixed = config as GameLimits;
    }
    this.random = opts.random ?? Math.random;
    this.voteMs = opts.voteMs ?? DEFAULT_VOTE_MS;
  }

  /** True when the room was given the test group's games. */
  testGroup = false;

  /** Replace the games of the vote; ignored while a vote is running, so it cannot change under the players. */
  useGames(config: GameLimits | readonly GameOption[], testGroup: boolean): void {
    this.testGroup = testGroup;
    if (this.phase === 'voting' || !Array.isArray(config)) return;
    this.options = [...config];
  }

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
      vote: null,
      offlineSince: null,
    });
  }

  /** A player in the room put a nameplate on or took it off. False when they are not here. */
  setNameplate(userId: number, nameplate: string | null): boolean {
    const p = this.presence.get(userId);
    if (!p) return false;
    p.user = { ...p.user, nameplate };
    return true;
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
    if (this.phase === 'playing') return 'match_in_progress';
    if (this.phase === 'voting') return 'voting_in_progress';
    if (p.ready === ready) return 'ok';
    p.ready = ready;
    p.readySeq = ready ? ++this.seq : 0;
    return 'ok';
  }

  /** Vote for a game while the room is voting, or pass null to take the vote back. */
  setVote(userId: number, gameId: string | null): SetVoteResult {
    const p = this.presence.get(userId);
    if (!p) return 'unknown_user';
    if (this.phase !== 'voting' || !this.voters) return 'not_voting';
    if (!this.voters.includes(userId)) return 'not_a_voter';
    if (gameId !== null) {
      const game = this.options.find((o) => o.id === gameId);
      if (!game) return 'unknown_game';
      if (!this.fits(game, this.voters.length)) return 'game_unavailable';
    }
    p.vote = gameId;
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
      if (this.matchPlayers?.includes(id) || this.voters?.includes(id)) continue;
      this.presence.delete(id);
      changed = true;
    }
    return changed;
  }

  /** True when the vote has run out of time and `advance` will count it. */
  voteExpired(nowMs: number): boolean {
    return this.phase === 'voting' && nowMs >= this.voteDeadline;
  }

  private fits(game: GameLimits, players: number): boolean {
    return players >= game.min && players <= game.max;
  }

  private online(): Presence[] {
    return [...this.presence.values()].filter((p) => p.connections > 0);
  }

  /**
   * Move the room on and say whether a match should start now.
   *
   * Lobby: once every online player is ready (or as many are ready as the biggest game seats) the
   * ready players vote, unless only one game fits their number, which then starts at once.
   * Voting: ends when every voter still online has voted, or when time is up.
   * A room with one fixed game starts as soon as enough players are ready, without any voting.
   */
  advance(nowMs: number): StartPlan | null {
    if (this.phase === 'lobby') return this.fixed ? this.startFixed() : this.openVoting(nowMs);
    if (this.phase === 'voting') return this.closeVoting(nowMs);
    return null;
  }

  /** Players only, for rooms with one fixed game. */
  pickPlayers(): number[] | null {
    return this.fixed ? (this.startFixed()?.players ?? null) : null;
  }

  private readyQueue(): { online: Presence[]; ready: Presence[] } {
    const online = this.online();
    const ready = online.filter((p) => p.ready).sort((a, b) => a.readySeq - b.readySeq);
    return { online, ready };
  }

  private startFixed(): StartPlan | null {
    const limits = this.fixed!;
    const { online, ready } = this.readyQueue();
    if (ready.length >= limits.max) return { gameId: null, players: ready.slice(0, limits.max).map((p) => p.user.userId) };
    if (ready.length >= limits.min && ready.length === online.length) {
      return { gameId: null, players: ready.map((p) => p.user.userId) };
    }
    return null;
  }

  private openVoting(nowMs: number): StartPlan | null {
    const { online, ready } = this.readyQueue();
    const most = Math.max(...this.options.map((o) => o.max));
    const fewest = Math.min(...this.options.map((o) => o.min));

    let seated: Presence[];
    if (ready.length >= most) seated = ready.slice(0, most);
    else if (ready.length >= fewest && ready.length === online.length) seated = ready;
    else return null;

    const players = seated.map((p) => p.user.userId);
    const eligible = this.options.filter((o) => this.fits(o, players.length));
    if (eligible.length === 0) return null;
    if (eligible.length === 1) return { gameId: eligible[0]!.id, players };

    this.phase = 'voting';
    this.voters = players;
    this.voteDeadline = nowMs + this.voteMs;
    return null;
  }

  private closeVoting(nowMs: number): StartPlan | null {
    const voters = (this.voters ?? []).map((id) => this.presence.get(id)).filter((p): p is Presence => !!p && p.connections > 0);
    const everyoneVoted = voters.every((p) => p.vote !== null);
    if (!everyoneVoted && nowMs < this.voteDeadline) return null;

    const eligible = this.options.filter((o) => this.fits(o, voters.length));
    if (eligible.length === 0) {
      // Too many voters left: back to the lobby, where whoever is still ready can start again.
      this.cancelVoting();
      return null;
    }
    const counts = new Map<string, number>();
    for (const p of voters) {
      if (p.vote !== null && eligible.some((o) => o.id === p.vote)) counts.set(p.vote, (counts.get(p.vote) ?? 0) + 1);
    }
    const top = Math.max(0, ...counts.values());
    // Nobody voted for a playable game: any of them will do.
    const candidates = top === 0 ? eligible : eligible.filter((o) => counts.get(o.id) === top);
    const winner = candidates[Math.min(candidates.length - 1, Math.floor(this.random() * candidates.length))]!;
    return { gameId: winner.id, players: voters.map((p) => p.user.userId) };
  }

  private cancelVoting(): void {
    this.phase = 'lobby';
    this.voters = null;
    for (const p of this.presence.values()) p.vote = null;
  }

  startMatch(players: number[], gameId: string | null = null): void {
    this.phase = 'playing';
    this.matchPlayers = [...players];
    this.matchGameId = gameId;
    this.matchVotes = [...this.presence.values()]
      .filter((p) => p.vote !== null && players.includes(p.user.userId))
      .map((p) => ({ userId: p.user.userId, gameId: p.vote! }));
    this.voters = null;
    for (const p of this.presence.values()) {
      p.ready = false;
      p.readySeq = 0;
      p.vote = null;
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
        vote: null,
        offlineSince: nowMs,
      });
    }
    this.phase = 'playing';
    this.voters = null;
    this.matchPlayers = users.map((u) => u.userId);
    this.matchGameId = null;
    this.matchVotes = [];
  }

  /** Back to the lobby with everyone un-readied; absent players are dropped. */
  endMatch(): void {
    this.phase = 'lobby';
    this.matchPlayers = null;
    this.matchGameId = null;
    this.matchVotes = [];
    for (const [id, p] of this.presence) {
      p.ready = false;
      p.readySeq = 0;
      p.vote = null;
      if (p.connections === 0) this.presence.delete(id);
    }
  }

  snapshot(): LobbyState {
    const inMatch = new Set(this.matchPlayers ?? []);
    const limits = this.fixed ?? {
      min: Math.min(...this.options.map((o) => o.min)),
      max: Math.max(...this.options.map((o) => o.max)),
    };
    const voters = this.phase === 'voting' ? this.voters : null;
    return {
      phase: this.phase,
      limits,
      players: [...this.presence.values()].map((p) => ({
        userId: p.user.userId,
        firstName: p.user.firstName,
        lastName: p.user.lastName,
        username: p.user.username,
        photoUrl: p.user.photoUrl,
        tag: p.user.tag,
        isAdmin: p.user.isAdmin,
        nameplate: p.user.nameplate ?? null,
        online: p.connections > 0,
        ready: p.ready,
        inMatch: inMatch.has(p.user.userId),
        vote: p.vote,
      })),
      voting: voters
        ? {
            players: [...voters],
            deadline: this.voteDeadline,
            durationMs: this.voteMs,
            games: this.options.map((o) => ({ ...o, eligible: this.fits(o, voters.length) })),
          }
        : null,
      match: this.matchPlayers
        ? { players: [...this.matchPlayers], gameId: this.matchGameId, votes: this.matchVotes.map((v) => ({ ...v })) }
        : null,
    };
  }
}
