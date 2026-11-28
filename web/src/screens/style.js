// Style tab: the player's card as the lobby shows it, and the shop of nameplates under it.
// The catalogue, what the player owns and what they wear all come from the server (/api/cosmetics).
// A tap on a nameplate's picture tries it on the card; the button next to its name buys it (a second
// tap confirms: nothing is charged yet), wears it or takes it off. The tab is for the platform owner;
// the server checks that too.

import styleHtml from '../templates/style.html?raw';
import { parts, refs } from '../lib/dom.js';
import { avatar, makeRow } from '../lib/components.js';
import { postJson } from '../lib/api.js';
import { t, getLang } from '../lib/i18n.js';
import { fullName } from '../lib/format.js';
import * as haptic from '../lib/haptics.js';
import { telegram } from '../lib/telegram.js';
import { state, ui } from '../state.js';

const make = parts(styleHtml);

/** How long the second tap of a purchase stays open. */
const CONFIRM_MS = 4000;

const view = {
  items: null, // the shop as the server sent it; null until the first answer
  failed: false,
  tried: null, // id of the nameplate tried on the card, or null
  confirming: null, // id of the item whose purchase waits for the second tap
  confirmTimer: null,
  busy: false,
};

const call = (path, extra = {}) => postJson(path, { initData: telegram().initData, ...extra });

const wornItem = () => view.items?.find((i) => i.equipped) ?? null;

/** The card of the player, built like a lobby row, wearing `plate` (a shop item) or nothing. */
function meRow(plate) {
  const { user } = state.hub;
  const name = fullName(user);
  const li = makeRow('player-row');
  const r = refs(li);
  r.avatar.replaceWith(avatar({ key: user.username ?? name, name, photoUrl: user.photoUrl }));
  r.title.textContent = name;
  r.end.remove();
  if (plate) {
    li.classList.add('plated');
    li.style.backgroundImage = `url("${plate.file}")`;
  }
  return li;
}

// Name in the current language, falling back to English, then to any entry.
function itemName(item) {
  const names = item.name ?? {};
  return names[getLang()] ?? names.en ?? Object.values(names)[0] ?? item.id;
}

function plateCard(item, shown, paint) {
  const card = make('plate');
  const r = refs(card);
  r.pic.src = item.preview;
  const label = itemName(item);
  r.name.textContent = label;
  card.classList.toggle('shown', shown);
  r.picBtn.setAttribute('aria-pressed', String(shown));
  r.picBtn.setAttribute('aria-label', label);

  const confirming = view.confirming === item.id;
  let kind = 'buy';
  if (item.equipped) kind = 'off';
  else if (item.owned) kind = 'wear';
  r.label.textContent = { buy: String(item.price), wear: t('style.wear'), off: t('style.takeOff') }[kind];
  if (kind === 'buy' && confirming) {
    r.label.textContent = t('style.confirm');
    r.action.classList.add('confirm');
  }
  r.star.hidden = kind !== 'buy' || confirming;
  r.action.classList.toggle('off', kind === 'off');
  r.action.disabled = view.busy;

  r.picBtn.addEventListener('click', () => {
    view.tried = view.tried === item.id ? null : item.id;
    haptic.select();
    paint();
  });
  r.action.addEventListener('click', () => act(item, kind, paint));
  return card;
}

/** Buy (after a confirming tap), wear or take off; the server's answer replaces the shop. */
async function act(item, kind, paint) {
  clearTimeout(view.confirmTimer);
  if (kind === 'buy' && view.confirming !== item.id) {
    view.confirming = item.id;
    view.confirmTimer = setTimeout(() => {
      view.confirming = null;
      paint();
    }, CONFIRM_MS);
    haptic.tap();
    paint();
    return;
  }
  view.confirming = null;
  view.busy = true;
  paint();
  let res;
  if (kind === 'buy') {
    res = await call('/api/cosmetics/buy', { id: item.id });
    // A bought item is worn straight away: that is what a buyer wants to see.
    if (res.body) res = await call('/api/cosmetics/equip', { slot: 'nameplate', id: item.id });
  } else {
    res = await call('/api/cosmetics/equip', { slot: 'nameplate', id: kind === 'off' ? null : item.id });
  }
  view.busy = false;
  if (res.body) {
    view.items = res.body.items;
    view.tried = null;
    haptic.success();
  } else {
    haptic.error();
  }
  paint();
}

function paintInto(r) {
  const paint = () => {
    const shownId = view.tried ?? wornItem()?.id ?? null;
    const shown = view.items?.find((i) => i.id === shownId) ?? null;
    r.me.replaceChildren(meRow(shown));
    if (!view.items) {
      const note = document.createElement('button');
      note.type = 'button';
      note.className = 'plates-note';
      note.textContent = view.failed ? `${t('style.error')} · ${t('net.retry')}` : '';
      note.hidden = !view.failed;
      note.addEventListener('click', () => load(r));
      r.plates.replaceChildren(note);
      return;
    }
    r.plates.replaceChildren(...view.items.map((item) => plateCard(item, item.id === shownId, paint)));
  };
  return paint;
}

async function load(r) {
  view.failed = false;
  const paint = paintInto(r);
  paint();
  const res = await call('/api/cosmetics');
  if (res.body) view.items = res.body.items;
  else view.failed = !view.items;
  paintInto(r)();
}

export function renderStyle() {
  if (!state.hub) return;
  const screen = make('screen');
  const r = refs(screen);
  view.tried = null;
  view.confirming = null;
  ui.views.style.replaceChildren(screen);
  load(r);
}
