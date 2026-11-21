// Names, avatars' colors and the short texts that several screens share.

import { t } from './i18n.js';
import { names } from '../state.js';

export function fullName(user) {
  return [user.firstName, user.lastName].filter(Boolean).join(' ') || `#${user.id ?? user.userId}`;
}

export const displayName = (p) => [p.firstName, p.lastName].filter(Boolean).join(' ') || `#${p.userId}`;

export const nameOf = (userId) => names.get(userId) ?? `#${userId}`;

export function initial(name) {
  return (Array.from(name.trim())[0] ?? '?').toUpperCase();
}

/** Stable hue for a user or group, so the same name always gets the same color. */
export function hueOf(key) {
  // FNV-1a, so that neighbouring ids (1, 2, 3) still get clearly different hues.
  let h = 2166136261;
  for (const ch of String(key)) h = Math.imul(h ^ ch.codePointAt(0), 16777619) >>> 0;
  return h % 360;
}

export const groupPhotoUrl = (publicId) => `/api/group-photo/${encodeURIComponent(publicId)}`;

export function placeText(rank, total) {
  return total < 2 ? t('group.alone') : t('group.place', { rank, total });
}

export function recordText(m) {
  if (m.gamesPlayed === 0) return t('record.none');
  return t('record.summary', {
    games: t('record.games', { n: m.gamesPlayed }),
    rate: t('record.winRate', { n: Math.round((m.wins / m.gamesPlayed) * 100) }),
  });
}
