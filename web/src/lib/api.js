// HTTP calls to the server. Every call resolves; a failure is `{ error }`, never an exception.

import { state } from '../state.js';

/** POST JSON without a session (the server checks Telegram's initData). Resolves `{ body }` or `{ error }`. */
export async function postJson(path, payload) {
  let res;
  try {
    res = await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch {
    return { error: 'network' };
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) return { error: body.error ?? 'unknown' };
  return { body };
}

/** GET with the session token; null on any failure. */
export async function getAuthed(path) {
  if (!state.session) return null;
  const mineToken = state.session.token;
  try {
    const res = await fetch(path, { headers: { authorization: `Bearer ${mineToken}` } });
    // A reply for a group that has been closed meanwhile is dropped.
    return res.ok && state.session?.token === mineToken ? await res.json() : null;
  } catch {
    // Not critical: what is on screen simply stays.
    return null;
  }
}

/** POST JSON with the session token. Resolves `{ body }`, or `{ error, waitSec? }` on any failure. */
export async function postAuthed(path, payload) {
  if (!state.session) return { error: 'no_session' };
  let res;
  try {
    res = await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${state.session.token}` },
      body: JSON.stringify(payload),
    });
  } catch {
    return { error: 'network' };
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) return { error: body.error ?? 'unknown', waitSec: body.waitSec };
  return { body };
}
