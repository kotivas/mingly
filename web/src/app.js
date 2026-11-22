// Start-up and the things that span all screens: the first load, a language change, coming back
// to the foreground.

import profileSkeletonHtml from './templates/profile-skeleton.html?raw';
import { page, translate } from './lib/dom.js';
import { stateBox } from './lib/components.js';
import { t, initLang } from './lib/i18n.js';
import { applyTheme, storedThemeMode, followDevice } from './lib/theme.js';
import { initPreferences } from './lib/preferences.js';
import { telegram } from './lib/telegram.js';
import { state, ui, g } from './state.js';
import { connect } from './socket.js';
import { openGroup } from './room.js';
import { buildShell, renderTabbar } from './screens/shell.js';
import { loadHub, renderHub } from './screens/profile.js';
import { initSettings, updateThemeSub } from './screens/settings.js';
import { renderHeader, renderMe, renderLobby, renderLeaderboard } from './screens/lobby.js';
import { renderVoting } from './screens/vote.js';
import { renderGame } from './screens/match.js';

const root = document.getElementById('app');
const makeProfileSkeleton = page(profileSkeletonHtml);

function showFatal(message, title, canRetry = false) {
  root.replaceChildren(stateBox(message, title, canRetry ? () => location.reload() : null));
}

/** Redraw everything that carries text after a language change. */
function renderLanguage() {
  translate(root);
  updateThemeSub();
  renderTabbar();
  renderHub();
  ui.button.textContent = state.lobby?.players.find((p) => p.userId === state.me)?.ready ? t('lobby.notReady') : t('lobby.ready');
  if (g.lobby) {
    renderHeader();
    renderMe();
    renderLobby();
    if (state.leaders) renderLeaderboard(state.leaders);
    if (state.match) renderGame();
    if (state.lobby?.phase === 'voting') renderVoting();
  }
}

// Full height, and edge-to-edge on clients that support it (Bot API 8.0). Called on every start path,
// including links opened from a group, which Telegram may open in a compact sheet.
function fit() {
  const tg = telegram();
  try {
    if (!tg.isExpanded) tg.expand();
    if (tg.isVersionAtLeast?.('8.0') && !tg.isFullscreen) tg.requestFullscreen?.();
  } catch {
    // Not available on this client; the app runs in the normal mode.
  }
}

export async function main() {
  const tg = telegram();
  initPreferences();
  applyTheme(storedThemeMode());
  tg?.onEvent?.('themeChanged', followDevice);
  initLang(tg?.initDataUnsafe?.user?.language_code);

  if (!tg || !tg.initData) {
    showFatal(t('open.text'), t('open.title'));
    return;
  }
  tg.ready();
  fit();

  await loadHubFirst();
}

// The first hub load decides whether the app can start at all.
async function loadHubFirst() {
  buildShell(root);
  initSettings(renderLanguage);
  ui.views.profile.replaceChildren(makeProfileSkeleton());

  const res = await loadHub();
  if (res.error) {
    if (res.error === 'network') showFatal(t('net.offline'), t('net.offlineTitle'), true);
    else showFatal(t(`auth.${res.error}`), t('auth.title'), res.error === 'room_unavailable');
    return;
  }

  fit();
  const start = telegram().initDataUnsafe?.start_param;
  if (start) await openGroup(start);

  // Telegram suspends the page in the background; reconnect as soon as it comes back.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (state.tab === 'profile') loadHub();
    if (!state.group || !state.session || (state.socket && state.socket.readyState <= WebSocket.OPEN)) return;
    state.retry = 0;
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
    connect();
  });
}
