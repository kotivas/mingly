import { describe, expect, it } from 'vitest';
import { SessionError, signSession, verifySession } from '../src/auth/session.js';

const SECRET = 'x'.repeat(32);
const claims = { uid: 7, gid: 3, iat: 1000, exp: 2000 };

function errOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (err) {
    return err instanceof SessionError ? err.message : `unexpected:${String(err)}`;
  }
  return undefined;
}

describe('session tokens', () => {
  it('round-trips claims', () => {
    expect(verifySession(signSession(claims, SECRET), SECRET, 1500)).toEqual(claims);
  });

  it('rejects the wrong secret', () => {
    const token = signSession(claims, SECRET);
    expect(errOf(() => verifySession(token, 'y'.repeat(32), 1500))).toBe('bad_signature');
  });

  it('rejects a tampered payload', () => {
    const [, sig] = signSession(claims, SECRET).split('.') as [string, string];
    const forged = Buffer.from(JSON.stringify({ ...claims, uid: 8 })).toString('base64url');
    expect(errOf(() => verifySession(`${forged}.${sig}`, SECRET, 1500))).toBe('bad_signature');
  });

  it('rejects expired tokens, including exactly at expiry', () => {
    const token = signSession(claims, SECRET);
    expect(errOf(() => verifySession(token, SECRET, 2000))).toBe('expired');
    expect(errOf(() => verifySession(token, SECRET, 1999))).toBeUndefined();
  });

  it('rejects malformed tokens', () => {
    for (const t of ['', 'abc', 'a.b.c', '.', 'a.']) {
      expect(errOf(() => verifySession(t, SECRET, 1500))).toBeDefined();
    }
  });

  it('rejects validly signed payloads with wrong claim types', () => {
    const payload = Buffer.from(JSON.stringify({ uid: 'x', gid: 1, iat: 1, exp: 9999 })).toString(
      'base64url',
    );
    // Sign through the public API by borrowing a signature for this exact payload.
    const token = signSession({ uid: 'x' as any, gid: 1, iat: 1, exp: 9999 }, SECRET);
    expect(token.startsWith(payload)).toBe(true);
    expect(errOf(() => verifySession(token, SECRET, 1500))).toBe('malformed');
  });
});
