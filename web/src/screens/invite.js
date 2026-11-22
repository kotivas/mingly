// The invitation sheet: group members the bot can write to, each with a button that sends them a
// private message ("<name> invites you to play in <group>") carrying a button into this room.

import inviteHtml from '../templates/invite.html?raw';
import { page, refs, reduceMotion, EASE_OUT } from '../lib/dom.js';
import { avatar, makeRow, skeletonRows } from '../lib/components.js';
import { getAuthed, postAuthed } from '../lib/api.js';
import { icon } from '../lib/icons.js';
import { t } from '../lib/i18n.js';
import { displayName } from '../lib/format.js';
import * as haptic from '../lib/haptics.js';
import { state } from '../state.js';

const makeSheet = page(inviteHtml);

let current = null; // the open sheet, if any

/** "once an hour", as text for the note under the list. */
function periodText(sec) {
  if (sec % 3600 === 0) {
    const h = sec / 3600;
    return h === 1 ? t('invite.period.hour') : t('invite.period.hours', { n: h });
  }
  return t('invite.period.minutes', { n: Math.max(1, Math.round(sec / 60)) });
}

/** Open the sheet. `opener` gets the focus back when it closes. */
export function openInvite(opener) {
  if (current) return;
  const root = makeSheet();
  const r = refs(root);
  const view = {
    r,
    opener,
    people: null, // null while loading
    cooldownSec: 120,
    invitedUntil: new Map(), // user id -> local time (ms) when they can be invited again
    onKey: (ev) => ev.key === 'Escape' && closeInvite(),
  };
  current = view;

  r.close.addEventListener('click', closeInvite);
  r.dim.addEventListener('click', closeInvite);
  r.retry.addEventListener('click', () => load(view));
  document.addEventListener('keydown', view.onKey);
  document.documentElement.classList.add('sheet-open');
  document.body.append(root);
  r.close.focus({ preventScroll: true });

  if (!reduceMotion()) {
    r.sheet.animate([{ transform: 'translateY(100%)' }, { transform: 'none' }], { duration: 360, easing: EASE_OUT });
    r.dim.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 240 });
  }
  haptic.tap();
  load(view);
}

export function closeInvite() {
  const view = current;
  if (!view) return;
  current = null;
  document.removeEventListener('keydown', view.onKey);
  document.documentElement.classList.remove('sheet-open');
  const node = view.r.dim.parentNode;
  const done = () => {
    node.remove();
    view.opener?.isConnected && view.opener.focus({ preventScroll: true });
  };
  if (reduceMotion()) return done();
  view.r.sheet.animate([{ transform: 'none' }, { transform: 'translateY(100%)' }], { duration: 240, easing: 'ease-in', fill: 'forwards' });
  view.r.dim.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 240, fill: 'forwards' });
  setTimeout(done, 240);
}

async function load(view) {
  const { r } = view;
  view.people = null;
  r.empty.hidden = true;
  r.note.textContent = '';
  r.list.hidden = false;
  r.list.replaceChildren(...skeletonRows(3));
  const body = await getAuthed('/api/invite/candidates');
  if (current !== view) return;
  if (!body) {
    r.list.hidden = true;
    showEmpty(view, t('invite.loadFailed'), '', true);
    return;
  }
  view.people = body.candidates;
  view.cooldownSec = body.cooldownSec;
  const now = Date.now();
  for (const p of view.people) if (p.waitSec) view.invitedUntil.set(p.userId, now + p.waitSec * 1000);
  renderList(view);
}

function showEmpty(view, title, text, retry = false) {
  const { r } = view;
  r.empty.hidden = false;
  r.emptyTitle.textContent = title;
  r.emptyText.textContent = text;
  r.emptyText.hidden = !text;
  r.retry.hidden = !retry;
}

function renderList(view) {
  const { r } = view;
  // People who are in the room right now do not need an invitation.
  const online = new Set(state.lobby?.players.filter((p) => p.online).map((p) => p.userId) ?? []);
  const shown = view.people.filter((p) => !online.has(p.userId));
  r.list.replaceChildren(...shown.map((p) => personRow(view, p)));
  r.list.hidden = shown.length === 0;
  if (shown.length === 0) {
    showEmpty(view, t('invite.empty'), t('invite.emptyHint'));
    r.note.textContent = '';
    return;
  }
  r.empty.hidden = true;
  r.note.textContent = t('invite.note', { period: periodText(view.cooldownSec) });
}

function invitedNow(view, userId) {
  return (view.invitedUntil.get(userId) ?? 0) > Date.now();
}

function paintAction(view, p, button) {
  const name = displayName(p);
  button.replaceChildren();
  button.classList.remove('done');
  if (invitedNow(view, p.userId)) {
    button.classList.add('done');
    button.disabled = true;
    button.append(icon('check', 16), t('invite.sent'));
    button.setAttribute('aria-label', `${t('invite.sent')}: ${name}`);
  } else {
    button.disabled = false;
    button.textContent = t('invite.send');
    button.setAttribute('aria-label', t('invite.sendLabel', { name }));
  }
}

function personRow(view, p) {
  const li = makeRow('invite-person');
  const row = refs(li);
  const name = displayName(p);
  row.avatar.replaceWith(avatar({ key: p.userId, name, photoUrl: p.photoUrl }));
  row.title.textContent = name;
  row.sub.hidden = !p.username;
  row.sub.textContent = p.username ? `@${p.username}` : '';
  paintAction(view, p, row.action);
  row.action.addEventListener('click', () => send(view, p, row.action));
  return li;
}

async function send(view, p, button) {
  button.disabled = true;
  haptic.tap();
  const res = await postAuthed('/api/invite', { userId: p.userId });
  if (current !== view) return;
  const { r } = view;
  r.note.textContent = t('invite.note', { period: periodText(view.cooldownSec) });

  if (res.body || res.error === 'already_invited') {
    const sec = res.body?.waitSec ?? res.waitSec ?? view.cooldownSec;
    view.invitedUntil.set(p.userId, Date.now() + sec * 1000);
    paintAction(view, p, button);
    haptic.success();
    return;
  }
  haptic.error();
  if (res.error === 'cannot_message' || res.error === 'bad_target') {
    // The bot cannot write to this person after all: they are not offered any more.
    view.people = view.people.filter((x) => x.userId !== p.userId);
    renderList(view);
    r.note.textContent = t('invite.cannot');
    return;
  }
  paintAction(view, p, button);
  r.note.textContent = res.error === 'invite_limit' ? t('invite.limit') : t('invite.failed');
}
