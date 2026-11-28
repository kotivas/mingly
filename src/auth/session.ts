import { createHmac, timingSafeEqual } from 'node:crypto';

export interface SessionClaims {
  /** Internal user id. */
  uid: number;
  /** Internal group id. */
  gid: number;
  /** Issued at / expires at, unix seconds. */
  iat: number;
  exp: number;
}

export class SessionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SessionError';
  }
}

const VERSION = 'v1';

function sign(payload: string, secret: string): Buffer {
  return createHmac('sha256', secret).update(`${VERSION}.${payload}`).digest();
}

/** Compact signed token: base64url(json).base64url(hmac). */
export function signSession(claims: SessionClaims, secret: string): string {
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${payload}.${sign(payload, secret).toString('base64url')}`;
}

export function verifySession(token: string, secret: string, nowSec?: number): SessionClaims {
  const parts = token.split('.');
  if (parts.length !== 2) throw new SessionError('malformed');
  const [payload, sig] = parts as [string, string];

  const given = Buffer.from(sig, 'base64url');
  const expected = sign(payload, secret);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    throw new SessionError('bad_signature');
  }

  let claims: Partial<Record<keyof SessionClaims, unknown>> | null;
  try {
    claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as typeof claims;
  } catch {
    throw new SessionError('malformed');
  }
  const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
  if (!claims || !isInt(claims.uid) || !isInt(claims.gid) || !isInt(claims.iat) || !isInt(claims.exp)) {
    throw new SessionError('malformed');
  }

  if ((nowSec ?? Math.floor(Date.now() / 1000)) >= claims.exp) throw new SessionError('expired');
  return { ...(claims as unknown as SessionClaims) };
}
