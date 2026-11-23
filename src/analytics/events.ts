import type { Db } from '../db/pool.js';

/** What is recorded. `app_open`: a user opened the Mini App inside a group (one per sign-in). */
export type EventKind = 'app_open';

export interface EventInput {
  kind: EventKind;
  groupId?: number | null;
  userId?: number | null;
  props?: Record<string, string | number | boolean | null>;
}

/**
 * Record a product event. Analytics must never break the product, so a failure is passed to
 * `onError` and swallowed.
 */
export async function recordEvent(db: Db, event: EventInput, onError?: (err: unknown) => void): Promise<void> {
  try {
    await db.query('INSERT INTO events (kind, group_id, user_id, props) VALUES ($1, $2, $3, $4::jsonb)', [
      event.kind,
      event.groupId ?? null,
      event.userId ?? null,
      JSON.stringify(event.props ?? {}),
    ]);
  } catch (err) {
    onError?.(err);
  }
}
