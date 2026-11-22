// Reusable interface pieces. The markup is in templates/components.html and templates/rows.html;
// these functions fill it in and attach behaviour.

import componentsHtml from '../templates/components.html?raw';
import rowsHtml from '../templates/rows.html?raw';
import { parts, refs } from './dom.js';
import { t } from './i18n.js';
import { hueOf, initial } from './format.js';
import * as haptic from './haptics.js';

export const make = parts(componentsHtml);
export const makeRow = parts(rowsHtml);

// Only https photos are used; a broken photo falls back to the initial underneath.
export function avatar({ key, name, photoUrl, crown = false }, size = '') {
  const wrap = crown ? make('avatar-crowned') : null;
  const node = wrap ? refs(wrap).av : make('avatar');
  node.textContent = initial(name);
  node.className = `av ${size}`.trim();
  node.style.setProperty('--h', String(hueOf(key)));
  if (typeof photoUrl === 'string' && (photoUrl.startsWith('https://') || photoUrl.startsWith('/api/group-photo/'))) {
    const img = make('avatar-photo');
    img.src = photoUrl;
    img.addEventListener('error', () => img.remove());
    node.append(img);
  }
  if (!wrap) return node;
  // The group leader gets a small crown pinned to the avatar corner.
  wrap.className = `av-wrap ${size}`.trim();
  return wrap;
}

/** Make a list row a button: tap, Enter and Space all call `onClick`. */
export function makeTappable(li, onClick) {
  li.classList.add('tappable');
  li.tabIndex = 0;
  li.setAttribute('role', 'button');
  li.addEventListener('click', onClick);
  li.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      onClick();
    }
  });
}

/**
 * A segmented control written in HTML: `.seg` with a `.seg-thumb` and `.seg-btn[data-value]` buttons.
 * Returns nothing; `onChange(value)` is called when another option is picked.
 */
export function bindSegmented(box, value, onChange) {
  const buttons = [...box.querySelectorAll('.seg-btn')];
  box.style.setProperty('--n', String(buttons.length));
  box.style.setProperty('--i', String(Math.max(0, buttons.findIndex((b) => b.dataset.value === value))));
  buttons.forEach((btn, i) => {
    btn.setAttribute('aria-checked', String(btn.dataset.value === value));
    btn.addEventListener('click', () => {
      if (box.style.getPropertyValue('--i') === String(i)) return;
      box.style.setProperty('--i', String(i));
      buttons.forEach((b, j) => b.setAttribute('aria-checked', String(j === i)));
      onChange(btn.dataset.value);
      haptic.select();
    });
  });
}

/**
 * A toggle switch written in HTML: `.switch` with a `.switch-thumb`.
 * Returns nothing; `onChange(checked)` is called when the switch is toggled.
 */
export function bindSwitch(box, value, onChange) {
  box.setAttribute('aria-checked', String(Boolean(value)));

  box.addEventListener('click', () => {
    const checked = box.getAttribute('aria-checked') !== 'true';

    box.setAttribute('aria-checked', String(checked));
    onChange(checked);
    haptic.select();
  });
}

/** An error or "open from Telegram" message, with a retry button when `onRetry` is given. */
export function stateBox(message, title, onRetry) {
  const box = make('state');
  const r = refs(box);
  r.title.textContent = title ?? '';
  r.message.textContent = message ?? '';
  if (onRetry) {
    r.retry.textContent = t('net.retry');
    r.retry.addEventListener('click', onRetry);
  } else {
    r.retry.remove();
  }
  return box;
}

// Grey shapes with the size of what is loading, so that the screen does not jump when the data
// arrives. They shimmer until reduced motion is asked for.
const SK_WIDTHS = [58, 44, 66, 52, 38];

/** `count` placeholder rows for a list; `rank` adds the place number of the leaderboard. */
export function skeletonRows(count, { rank = false, small = false } = {}) {
  return Array.from({ length: count }, (_, i) => {
    const li = make('sk-row');
    const r = refs(li);
    if (!rank) r.rank.remove();
    if (small) r.av.classList.add('sm');
    r.line.style.width = `${SK_WIDTHS[i % SK_WIDTHS.length]}%`;
    r.subline.style.width = `${SK_WIDTHS[(i + 2) % SK_WIDTHS.length] - 14}%`;
    return li;
  });
}
