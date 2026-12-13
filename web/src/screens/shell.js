// The shell: the views and the floating tab bar.

import shellHtml from '../templates/shell.html?raw';
import { page, refs, reduceMotion, SPRING, EASE_OUT } from '../lib/dom.js';
import { make } from '../lib/components.js';
import { icon } from '../lib/icons.js';
import { t } from '../lib/i18n.js';
import * as haptic from '../lib/haptics.js';
import { state, ui, g, scrolls } from '../state.js';
import { loadHub } from './profile.js';
import { onReadyClick } from './lobby.js';
import { renderStyle } from './style.js';
import { showGames } from './games.js';
import { onLanguage } from '../lib/relang.js';

const makeShell = page(shellHtml);

const TAB_ICONS = { profile: 'user-round', group: 'door-open', games: 'gamepad-2', style: 'palette', settings: 'settings' };

function tabOrder() {
  const tabs = ['profile'];
  if (state.group) tabs.push('group');
  tabs.push('games');
  if (state.owner) tabs.push('style');
  tabs.push('settings');
  return tabs;
}

export function buildShell(root) {
  const shell = makeShell();
  const r = refs(shell);
  ui.views = { profile: r.profile, group: r.group, games: r.games, style: r.style, settings: r.settings };
  ui.bar = r.bar;
  ui.button = r.ready;
  ui.tabs = r.tabs;
  ui.indicator = r.indicator;
  ui.button.addEventListener('click', onReadyClick);
  root.replaceChildren(shell);
  renderTabbar();
  window.addEventListener('resize', () => positionIndicator(false));
}

export function renderTabbar() {
  ui.tabs.replaceChildren(ui.indicator);
  const order = tabOrder();
  // The bar is as wide as its tabs need (see --tabs in floating.css), so no tab is squeezed.
  ui.tabs.style.setProperty('--tabs', String(order.length));
  for (const name of order) {
    const btn = make('tab');
    const r = refs(btn);
    btn.dataset.tab = name;
    r.icon.replaceWith(icon(TAB_ICONS[name], 20));
    r.label.textContent = t(`tab.${name}`);
    btn.addEventListener('click', () => showTab(name));
    ui.tabs.append(btn);
  }
  updateTabState();
  positionIndicator(false);
}

function updateTabState() {
  for (const btn of ui.tabs.querySelectorAll('.tab')) {
    const on = btn.dataset.tab === state.tab;
    btn.classList.toggle('active', on);
    if (on) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  }
}

function positionIndicator(animate) {
  const active = ui.tabs.querySelector('.tab.active');
  if (!active) return;
  const style = ui.indicator.style;
  style.transition = animate && !reduceMotion() ? `transform 0.5s ${SPRING}, width 0.5s ${SPRING}` : 'none';
  style.width = `${active.offsetWidth}px`;
  style.transform = `translateX(${active.offsetLeft}px)`;
}

export function showTab(next, { silent = false } = {}) {
  if (next === state.tab || !ui.views[next]) return;
  const order = tabOrder();
  const direction = order.indexOf(next) >= order.indexOf(state.tab) ? 1 : -1;
  scrolls[state.tab] = window.scrollY;
  ui.views[state.tab].hidden = true;
  state.tab = next;
  const view = ui.views[next];
  view.hidden = false;
  window.scrollTo(0, scrolls[next] ?? 0);
  if (!reduceMotion()) {
    view.animate(
      [
        { opacity: 0, transform: `translateX(${direction * 28}px)` },
        { opacity: 1, transform: 'none' },
      ],
      { duration: 380, easing: EASE_OUT },
    );
  }
  updateTabState();
  positionIndicator(true);
  updateBar();
  if (!silent) haptic.select();
  if (next === 'profile') loadHub();
  if (next === 'style') renderStyle();
  if (next === 'games') showGames();
}

/** The Ready bar floats above the tab bar, in the lobby only. */
export function updateBar() {
  const inLobby = state.tab === 'group' && g.lobby && !g.lobby.hidden;
  ui.bar.hidden = !inLobby;
}

onLanguage(renderTabbar);
