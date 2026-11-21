/**
 * Game plugin contract.
 *
 * Design rules:
 *  - A game is a set of PURE functions over a JSON-serializable state.
 *    No I/O, no timers, no Date.now(), no Math.random(). Everything
 *    non-deterministic comes through GameContext.
 *  - The platform owns: persistence, timers, transport, rating, currency,
 *    achievements. A game only knows its own rules.
 *  - The state is authoritative and lives on the server. Clients only
 *    receive a per-viewer projection (getView) and send actions.
 *  - A PlayerId is the platform user id as a string.
 */

export type PlayerId = string;

// ---------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------

export interface GameManifest {
  /** Stable unique id, e.g. "tictactoe". Never change after release. */
  id: string;
  title: string;
  minPlayers: number;
  maxPlayers: number;
  /**
   * Multiplier for the rating delta after a match. 1 = baseline.
   * Lets the platform balance short vs long games without touching game code.
   */
  ratingWeight: number;
  /** Per-turn limit in ms. null = no limit. Informational: the game sets real deadlines in its state. */
  turnTimeoutMs: number | null;
  /** If true, getView() differs per player and cannot be broadcast as-is. */
  hasHiddenInfo: boolean;
  /**
   * Who can play the game:
   *  - `public`   every group offers it in the vote;
   *  - `test`     only the test group (TEST_GROUP_ID) offers it, for trying a game before release;
   *  - `disabled` no group offers it. Matches of it that are already running still finish.
   */
  availability: GameAvailability;
}

export type GameAvailability = 'public' | 'test' | 'disabled';

export const GAME_AVAILABILITIES: readonly GameAvailability[] = ['public', 'test', 'disabled'];

// ---------------------------------------------------------------------------
// Runtime context (provided by the platform)
// ---------------------------------------------------------------------------

/** Deterministic RNG. Platform seeds it from (match seed, step) so matches can be replayed. */
export interface Rng {
  /** Float in [0, 1). */
  next(): number;
  /** Integer in [0, maxExclusive). */
  int(maxExclusive: number): number;
  shuffle<T>(items: readonly T[]): T[];
}

export interface GameContext {
  rng: Rng;
  /** Current time in ms (platform clock). */
  now: number;
}

// ---------------------------------------------------------------------------
// Turn / results
// ---------------------------------------------------------------------------

export interface TurnInfo {
  /** Players who may act right now. Several entries = simultaneous turn. */
  active: PlayerId[];
  /** Absolute deadline in ms (platform clock), or null if there is no limit. */
  deadline: number | null;
}

export interface Placement {
  playerId: PlayerId;
  /** 1 = first place. Tied players share the same place. */
  place: number;
}

export interface GameOutcome {
  placements: Placement[];
  /** Optional per-player numbers (score, tricks won...) for statistics. */
  stats?: Record<PlayerId, Record<string, number>>;
}

/**
 * Domain events a game can emit. The platform maps them to achievements
 * and statistics; the game does not know which achievements exist.
 */
export interface GameEvent {
  type: string;
  playerId?: PlayerId;
  data?: Record<string, number | string | boolean>;
}

export type ActionResult<S> =
  | { ok: true; state: S; events?: GameEvent[] }
  | { ok: false; error: string };

// ---------------------------------------------------------------------------
// Server-side module
// ---------------------------------------------------------------------------

/**
 * S = full authoritative state
 * A = action sent by a player
 * V = view sent to a client (what that viewer is allowed to see)
 */
export interface GameModule<S, A, V> {
  manifest: GameManifest;

  /** Create the initial state. `players` is already validated against min/max. */
  init(players: PlayerId[], ctx: GameContext): S;

  /** Validate untrusted network input. Return null if it is malformed. */
  parseAction(raw: unknown): A | null;

  /** Apply one action. Must reject actions from non-active players or illegal moves. */
  applyAction(state: S, playerId: PlayerId, action: A, ctx: GameContext): ActionResult<S>;

  /**
   * Called by the platform when the turn deadline passes, once per active player.
   * Must return a new state (apply a default move or forfeit); returning the same
   * state would loop, so the platform aborts the match in that case.
   */
  onTimeout(state: S, playerId: PlayerId, ctx: GameContext): S;

  /** Called when a player leaves the match for good (resigns). Usually a forfeit. */
  onPlayerLeave(state: S, playerId: PlayerId, ctx: GameContext): S;

  getTurn(state: S): TurnInfo;

  /** Projection of the state for one viewer. `null` = spectator. Must not leak hidden info. */
  getView(state: S, viewer: PlayerId | null): V;

  /** Non-null once the match is over. Must rank every player exactly once. */
  getOutcome(state: S): GameOutcome | null;

  /**
   * True once the player can no longer take part in the running match (left it, was eliminated,
   * already finished). The platform then treats them as a spectator of the rest of the match: they
   * have no seat, get `getView(state, null)` and cannot act or resign. They stay in the match for
   * the result, so `getOutcome` must still rank them. Optional: without it nobody is.
   */
  isSpectating?(state: S, playerId: PlayerId): boolean;
}

// ---------------------------------------------------------------------------
// Client-side module
// ---------------------------------------------------------------------------

export interface GameClientProps<V, A> {
  view: V;
  me: PlayerId;
  turn: TurnInfo;
  /** True when it is not this player's turn or the match is over. */
  disabled: boolean;
  sendAction(action: A): void;
}

/**
 * C is the UI component type of your framework
 * (e.g. React.ComponentType<GameClientProps<V, A>>).
 * Kept generic so this file has no UI dependency.
 */
export interface GameClientModule<C> {
  id: string;
  Component: C;
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

export type AnyGameModule = GameModule<any, any, any>;

export class GameRegistry {
  private readonly games = new Map<string, AnyGameModule>();

  register(module: AnyGameModule): void {
    const { id, minPlayers, maxPlayers, ratingWeight } = module.manifest;
    if (!id) throw new Error('Game id must not be empty');
    if (this.games.has(id)) throw new Error(`Game already registered: ${id}`);
    if (!Number.isInteger(minPlayers) || minPlayers < 1 || maxPlayers < minPlayers) {
      throw new Error(`Invalid player range for game: ${id}`);
    }
    if (!(ratingWeight > 0)) throw new Error(`Invalid rating weight for game: ${id}`);
    if (!GAME_AVAILABILITIES.includes(module.manifest.availability)) {
      throw new Error(`Invalid availability for game: ${id}`);
    }
    this.games.set(id, module);
  }

  get(id: string): AnyGameModule | undefined {
    return this.games.get(id);
  }

  require(id: string): AnyGameModule {
    const game = this.games.get(id);
    if (!game) throw new Error(`Unknown game: ${id}`);
    return game;
  }

  /** Every registered game, in registration order. The lobby offers these for the vote. */
  list(): AnyGameModule[] {
    return [...this.games.values()];
  }

  /** Games a group may offer in its vote: `public` ones, plus `test` ones in the test group. */
  listAvailable(testGroup: boolean): AnyGameModule[] {
    return [...this.games.values()].filter(
      (g) => g.manifest.availability === 'public' || (testGroup && g.manifest.availability === 'test'),
    );
  }

  /** Games that can be started with exactly `readyCount` players. Used by the voting step. */
  listFor(readyCount: number): AnyGameModule[] {
    return [...this.games.values()].filter(
      (g) => readyCount >= g.manifest.minPlayers && readyCount <= g.manifest.maxPlayers,
    );
  }
}
