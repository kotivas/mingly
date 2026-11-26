// Profile tab: the user, the average rating and the list of groups.

import profileHtml from '../templates/profile.html?raw';
import { page, refs } from '../lib/dom.js';
import { avatar, makeRow, makeTappable } from '../lib/components.js';
import { postJson } from '../lib/api.js';
import { t } from '../lib/i18n.js';
import { fullName, groupPhotoUrl, placeText } from '../lib/format.js';
import * as haptic from '../lib/haptics.js';
import { telegram } from '../lib/telegram.js';
import { state, ui } from '../state.js';
import { openGroup } from '../room.js';
import { renderTabbar } from './shell.js';

const makeProfile = page(profileHtml);

const ADD_TO_GROUP_URL = `https://t.me/minglygame?startgroup=true`;

export async function loadHub() {
  const res = await postJson('/api/hub', { initData: telegram().initData });
  if (res.error) return { error: res.error };
  state.hub = res.body;
  // The Style tab belongs to the platform owner; the tab bar is rebuilt when that changes.
  const owner = res.body.owner === true;
  if (owner !== state.owner) {
    state.owner = owner;
    renderTabbar();
  }
  renderHub();
  return { ok: true };
}

export function renderHub() {
  if (!state.hub) return;
  const { user, groups, averageRating } = state.hub;
  const name = fullName(user);
  const screen = makeProfile();
  const r = refs(screen);

  r.avatar.replaceWith(avatar({ key: user.username ?? name, name, photoUrl: user.photoUrl }, 'lg'));
  r.name.textContent = name;
  if (user.username) r.username.textContent = `@${user.username}`;
  else r.username.remove();

  const noRating = averageRating === null;
  r.figure.textContent = noRating ? '–' : String(averageRating);
  r.figure.classList.toggle('empty', noRating);
  r.figureLabel.textContent = noRating ? t('profile.average.empty') : t('profile.average');

  if (groups.length > 0) {
    r.onboard.remove();
    for (const item of groups) r.groups.append(groupRow(item));
  } else {
    r.groupsTitle.remove();
    r.groups.remove();
    r.addBtn.addEventListener('click', () => {
      haptic.tap();
      openAddToGroup();
    });
  }

  ui.views.profile.replaceChildren(screen);
}

function openAddToGroup() {
  const tg = telegram();
  if (typeof tg.openTelegramLink === 'function') tg.openTelegramLink(ADD_TO_GROUP_URL);
  else window.open(ADD_TO_GROUP_URL, '_blank');
}

function groupRow(item) {
  const li = makeRow('group-row');
  const r = refs(li);
  r.avatar.replaceWith(avatar({ key: item.title, name: item.title, photoUrl: groupPhotoUrl(item.publicId) }, 'tile'));
  r.title.textContent = item.title;
  r.sub.textContent = item.gamesPlayed === 0 ? t('record.none') : placeText(item.rank, item.memberCount);
  r.end.textContent = String(item.rating);
  li.classList.toggle('current', state.group?.publicId === item.publicId);
  makeTappable(li, () => {
    haptic.tap();
    openGroup(item.publicId, item.title);
  });
  return li;
}
