import WebSocket from 'ws';

export interface Closed {
  code: number;
  reason: string;
}

/** Test WebSocket client that records every message and the close event. */
export class TestClient {
  readonly messages: any[] = [];
  closed: Closed | null = null;

  private constructor(readonly ws: WebSocket) {
    ws.on('message', (data) => this.messages.push(JSON.parse(data.toString())));
    ws.on('close', (code, reason) => {
      this.closed = { code, reason: reason.toString() };
    });
    ws.on('error', () => undefined);
  }

  static async open(url: string, options?: WebSocket.ClientOptions): Promise<TestClient> {
    const ws = new WebSocket(url, options);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    return new TestClient(ws);
  }

  send(value: unknown): void {
    this.ws.send(typeof value === 'string' ? value : JSON.stringify(value));
  }

  hello(token: string): void {
    this.send({ type: 'hello', token });
  }

  /** Wait until a recorded message satisfies `pred` (already received ones count). */
  async waitFor<T = any>(pred: (m: any) => boolean, timeoutMs = 2000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.messages.find(pred);
      if (found) return found;
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for message. Got: ${JSON.stringify(this.messages)}`);
      }
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  /** Wait for the next state message after the current end of the log that matches `pred`. */
  async nextState(pred: (s: any) => boolean = () => true, timeoutMs = 2000): Promise<any> {
    const from = this.messages.length;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.messages.slice(from).find((m) => m.type === 'state' && pred(m.state));
      if (found) return found.state;
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for state. Got: ${JSON.stringify(this.messages.slice(from))}`);
      }
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  async waitClosed(timeoutMs = 2000): Promise<Closed> {
    const deadline = Date.now() + timeoutMs;
    while (!this.closed) {
      if (Date.now() > deadline) throw new Error('Timed out waiting for close');
      await new Promise((r) => setTimeout(r, 10));
    }
    return this.closed;
  }

  close(): void {
    this.ws.close();
  }
}
