// The list of games that every group offers (availability `public`), with what the Games tab shows
// about each: player limits, the turn limit and the average length of finished matches.

import type { Pool } from 'pg';
import type { GameRegistry } from './plugin.js';

export interface GameInfo {
  id: string;
  minPlayers: number;
  maxPlayers: number;
  /** Seconds a player has for one turn, or null when there is no limit. */
  turnSec: number | null;
  /** Average length of finished matches in seconds, or null while there are too few to tell. */
  avgSec: number | null;
}

/** Fewer finished matches than this say too little about a game's length. */
export const MIN_SAMPLES = 3;
/** A match left open for hours must not drag the average: its length counts as at most this. */
const MAX_COUNTED_SEC = 2 * 3600;

export class GameCatalog {
  constructor(
    private readonly deps: { pool: Pool; games: GameRegistry },
  ) {}

  async list(): Promise<GameInfo[]> {
    const { rows } = await this.deps.pool.query(
      `SELECT game_id, count(*)::int AS n,
              avg(LEAST(extract(epoch FROM finished_at - started_at), $1))::float8 AS avg_sec
       FROM matches WHERE status = 'finished' AND finished_at IS NOT NULL GROUP BY game_id`,
      [MAX_COUNTED_SEC],
    );
    const avg = new Map<string, number>();
    for (const r of rows) if (r.n >= MIN_SAMPLES) avg.set(r.game_id as string, Math.round(r.avg_sec as number));
    return this.deps.games.listAvailable(false).map(({ manifest }) => ({
      id: manifest.id,
      minPlayers: manifest.minPlayers,
      maxPlayers: manifest.maxPlayers,
      turnSec: manifest.turnTimeoutMs === null ? null : Math.round(manifest.turnTimeoutMs / 1000),
      avgSec: avg.get(manifest.id) ?? null,
    }));
  }
}
