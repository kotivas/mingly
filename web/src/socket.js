// The WebSocket to the lobby and the match (see src/server/ws.ts): connect, reconnect and dispatch.

import { t } from './lib/i18n.js';
import * as haptic from './lib/haptics.js';
import { displayName } from './lib/format.js';
import { state, ui, g, names, photos } from './state.js';
import { login, render, groupError } from './room.js';
import { loadLeaderboard } from './screens/lobby.js';
import { trackVote } from './screens/vote.js';
import { onMatch, showToast } from './screens/match.js';

// WebSocket close codes, see src/server/ws.ts.
const WS = { invalidSession: 4401, notAMember: 4403, rateLimited: 4429 };

function scheduleReconnect() {
  if (state.reconnectTimer) return;
  const delay = Math.min(10_000, 1000 * 2 ** state.retry++) * (0.5 + Math.random() / 2);
  g.status.textContent = t('lobby.reconnecting');
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    connect();
  }, delay);
}

/** Open the socket unless one is already open or opening. */
export function connect() {
  if (state.socket && state.socket.readyState <= WebSocket.OPEN) return;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/ws`);
  state.socket = ws;

  ws.addEventListener('open', () => {
    ws.send(JSON.stringify({ type: 'hello', token: state.session.token }));
  });

  ws.addEventListener('message', (ev) => {
    if (state.socket !== ws) return;
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (msg.type === 'welcome') {
      state.me = msg.you;
      loadLeaderboard();
      state.retry = 0;
      state.relogins = 0;
    } else if (msg.type === 'state') {
      const prevPhase = state.lobby?.phase;
      state.lobby = msg.state;
      state.watchers = msg.watching ?? 0;
      if (typeof msg.serverTime === 'number') state.clockSkew = msg.serverTime - Date.now();
      for (const p of state.lobby.players) {
        names.set(p.userId, displayName(p));
        photos.set(p.userId, p.photoUrl);
      }
      trackVote(prevPhase);
      render();
    } else if (msg.type === 'match') {
      onMatch(msg.match);
    } else if (msg.type === 'error') {
      const text = t(`err.${msg.code}`);
      if (text !== `err.${msg.code}`) {
        showToast(text);
        haptic.error();
      }
    }
  });

  ws.addEventListener('close', async (ev) => {
    if (state.socket !== ws) return;
    ui.button.disabled = true;

    if (ev.code === WS.notAMember) return groupError(t('auth.not_a_member'), t('ws.denied'));
    if (ev.code === WS.rateLimited) return groupError(t('ws.tooManyText'), t('ws.tooMany'));

    if (ev.code === WS.invalidSession) {
      // Session expired: get a fresh token from initData, but do not loop forever.
      if (++state.relogins > 2) return groupError(t('auth.invalid_init_data'), t('auth.title'));
      const res = await login(state.group?.publicId);
      if (state.socket !== ws) return;
      if (res.error && res.error !== 'network') return groupError(t(`auth.${res.error}`), t('auth.title'));
      if (res.error) return scheduleReconnect();
      return connect();
    }
    scheduleReconnect();
  });
}
