import websocket from '@fastify/websocket';
import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import {
  AuthError,
  type AuthErrorCode,
  type AuthService,
  type SocketIdentity,
} from '../auth/service.js';
import type { Connection, LobbyHub } from '../lobby/hub.js';
import type { ActionOutcome, MatchPort } from '../match/runner.js';

/**
 * WebSocket close codes (4000-4999 are reserved for applications).
 * Clients re-authenticate on 4401 and retry with backoff on 4503; the rest are final.
 */
export const WS_CLOSE = {
  badProtocol: 4400,
  invalidSession: 4401,
  notAMember: 4403,
  helloTimeout: 4408,
  rateLimited: 4429,
  roomUnavailable: 4503,
} as const;

const CLOSE_FOR_AUTH_ERROR: Partial<Record<AuthErrorCode, number>> = {
  invalid_session: WS_CLOSE.invalidSession,
  not_a_member: WS_CLOSE.notAMember,
  room_unavailable: WS_CLOSE.roomUnavailable,
};

export interface LobbySocketOptions {
  auth: AuthService;
  hub: LobbyHub;
  /** Match runner; without it, game messages are answered with `no_match`. */
  matches?: MatchPort;
  /** Deadline for the first message and the whole authorization step. */
  helloTimeoutMs?: number;
  heartbeatMs?: number;
  maxMessagesPerSec?: number;
}

const MAX_PAYLOAD_BYTES = 16_384;
// A client that falls this far behind is dropped instead of buffering without bound.
const MAX_BUFFERED_BYTES = 1024 * 1024;

type Stage = 'hello' | 'authenticating' | 'active';

export async function registerLobbySocket(
  app: FastifyInstance,
  opts: LobbySocketOptions,
): Promise<void> {
  const helloTimeoutMs = opts.helloTimeoutMs ?? 5_000;
  const heartbeatMs = opts.heartbeatMs ?? 20_000;
  const maxMessagesPerSec = opts.maxMessagesPerSec ?? 20;

  await app.register(async (scope) => {
    await scope.register(websocket, { options: { maxPayload: MAX_PAYLOAD_BYTES } });

    scope.get('/ws', { websocket: true }, (socket: WebSocket) => {
      const isOpen = () => socket.readyState === socket.OPEN;
      const sendJson = (value: unknown) => {
        if (isOpen()) socket.send(JSON.stringify(value));
      };

      const conn: Connection = {
        send(data) {
          if (!isOpen()) return;
          if (socket.bufferedAmount > MAX_BUFFERED_BYTES) {
            socket.terminate();
            return;
          }
          socket.send(data);
        },
        close: (code, reason) => socket.close(code, reason),
      };

      let stage: Stage = 'hello';
      let identity: SocketIdentity | null = null;
      let alive = true;
      let windowStart = Date.now();
      let windowCount = 0;

      const helloTimer = setTimeout(
        () => socket.close(WS_CLOSE.helloTimeout, 'hello_timeout'),
        helloTimeoutMs,
      );
      const heartbeat = setInterval(() => {
        if (!alive) {
          socket.terminate();
          return;
        }
        alive = false;
        socket.ping();
      }, heartbeatMs);

      socket.on('pong', () => {
        alive = true;
      });
      socket.on('error', () => socket.terminate());
      socket.on('close', () => {
        clearTimeout(helloTimer);
        clearInterval(heartbeat);
        opts.hub.disconnect(conn);
      });

      function allowMessage(): boolean {
        const now = Date.now();
        if (now - windowStart >= 1000) {
          windowStart = now;
          windowCount = 0;
        }
        return ++windowCount <= maxMessagesPerSec;
      }

      async function runMatchCall(call: (matches: MatchPort) => Promise<ActionOutcome>): Promise<void> {
        if (!opts.matches) {
          sendJson({ type: 'error', code: 'no_match' });
          return;
        }
        try {
          const result = await call(opts.matches);
          if (!result.ok) sendJson({ type: 'error', code: result.error });
        } catch (err) {
          app.log.error(err);
          sendJson({ type: 'error', code: 'internal' });
        }
      }

      async function authenticate(token: string): Promise<void> {
        try {
          const authorized = await opts.auth.authorizeSocket(token);
          if (!isOpen()) return; // closed while we were waiting
          clearTimeout(helloTimer);

          const res = opts.hub.connect(authorized.groupId, authorized.user, conn, { testGroup: authorized.testGroup });
          if (!res.ok) {
            sendJson({ type: 'error', code: res.code });
            socket.close(WS_CLOSE.rateLimited, res.code);
            return;
          }
          identity = authorized;
          stage = 'active';
        } catch (err) {
          if (!isOpen()) return;
          if (err instanceof AuthError) {
            sendJson({ type: 'error', code: err.code });
            socket.close(CLOSE_FOR_AUTH_ERROR[err.code] ?? WS_CLOSE.badProtocol, err.code);
          } else {
            app.log.error(err);
            socket.close(1011, 'internal');
          }
        }
      }

      socket.on('message', (data, isBinary) => {
        if (isBinary) {
          socket.close(1003, 'binary_not_supported');
          return;
        }
        if (!allowMessage()) {
          socket.close(WS_CLOSE.rateLimited, 'rate_limited');
          return;
        }

        let msg: Record<string, unknown> | null;
        try {
          msg = JSON.parse(data.toString()) as Record<string, unknown> | null;
        } catch {
          msg = null;
        }
        if (typeof msg !== 'object' || msg === null || typeof msg.type !== 'string') {
          sendJson({ type: 'error', code: 'bad_message' });
          return;
        }

        switch (stage) {
          case 'hello':
            if (msg.type !== 'hello' || typeof msg.token !== 'string') {
              socket.close(WS_CLOSE.badProtocol, 'expected_hello');
              return;
            }
            stage = 'authenticating';
            void authenticate(msg.token);
            return;

          case 'authenticating':
            return; // nothing is accepted until authorization finishes

          case 'active': {
            const who = identity!;
            if (msg.type === 'ready' && typeof msg.ready === 'boolean') {
              const result = opts.hub.setReady(conn, msg.ready);
              if (result !== 'ok') sendJson({ type: 'error', code: result });
            } else if (msg.type === 'vote' && (msg.game === null || typeof msg.game === 'string')) {
              // A game id votes for it, null takes the vote back.
              const result = opts.hub.setVote(conn, msg.game);
              if (result !== 'ok') sendJson({ type: 'error', code: result });
            } else if (msg.type === 'action') {
              void runMatchCall((m) => m.handleAction(who.groupId, who.user.userId, msg.action));
            } else if (msg.type === 'leave_match') {
              void runMatchCall((m) => m.handleLeave(who.groupId, who.user.userId));
            } else {
              sendJson({ type: 'error', code: 'unknown_message' });
            }
            return;
          }
        }
      });
    });
  });
}
