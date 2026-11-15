import type { Connection } from '../../src/lobby/hub.js';
import type { Scheduler } from '../../src/match/runner.js';

/** In-memory connection that records everything the server sends. */
export class FakeConn implements Connection {
  messages: any[] = [];
  closed: { code: number; reason?: string } | null = null;

  send(data: string): void {
    this.messages.push(JSON.parse(data));
  }
  close(code: number, reason?: string): void {
    this.closed = { code, reason };
  }

  ofType(type: string): any[] {
    return this.messages.filter((m) => m.type === type);
  }
  /** The latest `match` payload, or undefined. */
  get match(): any {
    return this.ofType('match').at(-1)?.match;
  }
  get lobby(): any {
    return this.ofType('state').at(-1)?.state;
  }
  get errors(): string[] {
    return this.ofType('error').map((m) => m.code);
  }
}

/** Scheduler that only runs timers when a test says so. */
export class ManualScheduler implements Scheduler {
  private seq = 0;
  readonly timers = new Map<number, { fn: () => void; ms: number }>();
  /** Every timer ever set, including cancelled ones, to replay stale callbacks. */
  readonly history: Array<{ id: number; fn: () => void; ms: number }> = [];

  set(fn: () => void, ms: number): unknown {
    const id = ++this.seq;
    this.timers.set(id, { fn, ms });
    this.history.push({ id, fn, ms });
    return id;
  }

  clear(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  get pending(): number {
    return this.timers.size;
  }

  get delays(): number[] {
    return [...this.timers.values()].map((t) => t.ms);
  }

  /** Run and remove every pending timer. */
  fireAll(): void {
    const due = [...this.timers.values()];
    this.timers.clear();
    for (const t of due) t.fn();
  }
}

/** Poll until `cond` is true; fail with a readable message otherwise. */
export async function until(
  cond: () => boolean | Promise<boolean>,
  label = 'condition',
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await cond())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** Let queued promise callbacks and I/O settle without asserting anything. */
export const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
