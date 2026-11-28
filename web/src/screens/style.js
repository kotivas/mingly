// Style tab: the player's card as the lobby shows it, and the shop of nameplates under it.
// The catalogue, what the player owns and what they wear all come from the server (/api/cosmetics).
// A tap on a nameplate's picture tries it on the card; the button next to its name buys it, wears it or
// takes it off. A paid item opens Telegram's Stars payment sheet, which does the confirming; the item
// is worn once the server has seen the payment. The tab is for the platform owner; the server checks
// that too.

import styleHtml from '../templates/style.html?raw';
import { parts, refs } from '../lib/dom.js';
import { avatar, makeRow } from '../lib/components.js';
import { postJson } from '../lib/api.js';
import { t, getLang } from '../lib/i18n.js';
import { fullName } from '../lib/format.js';
import * as haptic from '../lib/haptics.js';
import { telegram } from '../lib/telegram.js';
import { state, ui } from '../state.js';
import { onLanguage } from '../lib/relang.js';

const make = parts(styleHtml);

/** After a payment the bot's confirmation can lag a moment: ask the server a few times. */
const PAID_POLLS = 8;
const PAID_POLL_MS = 800;

const view = {
  items: null, // the shop as the server sent it; null until the first answer
  failed: false,
  tried: null, // id of the nameplate tried on the card, or null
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
  r.pic.src = item.file;
  const label = itemName(item);
  r.name.textContent = label;
  card.classList.toggle('shown', shown);
  r.picBtn.setAttribute('aria-pressed', String(shown));
  r.picBtn.setAttribute('aria-label', label);

  let kind = 'buy';
  if (item.equipped) kind = 'off';
  else if (item.owned) kind = 'wear';
  r.label.textContent = { buy: item.price === 0 ? t('style.free') : String(item.price), wear: t('style.wear'), off: t('style.takeOff') }[kind];
  r.star.hidden = kind !== 'buy' || item.price === 0;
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

const ownedIn = (items, id) => items.some((i) => i.id === id && i.owned);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Opens Telegram's payment sheet; resolves with 'paid', 'cancelled', 'failed' or 'pending'. */
function openInvoice(url) {
  return new Promise((resolve) => {
    const tg = telegram();
    if (!tg?.openInvoice) return resolve('failed');
    try {
      tg.openInvoice(url, resolve);
    } catch {
      resolve('failed');
    }
  });
}

/** The shop once the server has seen the payment for `id`, or null if it has not after a few tries. */
async function shopAfterPayment(id) {
  for (let i = 0; i < PAID_POLLS; i++) {
    const res = await call('/api/cosmetics');
    if (res.body && ownedIn(res.body.items, id)) return res;
    await sleep(PAID_POLL_MS);
  }
  return null;
}

/** Buys `item`: free ones at once, paid ones through the payment sheet. */
async function buy(item) {
  let res = await call('/api/cosmetics/buy', { id: item.id, lang: getLang() });
  if (res.body?.invoice) {
    const status = await openInvoice(res.body.invoice);
    if (status === 'cancelled') return { body: res.body, quiet: true };
    if (status !== 'paid') return { error: status };
    res = (await shopAfterPayment(item.id)) ?? { error: 'pending' };
  }
  // A bought item is worn straight away: that is what a buyer wants to see.
  if (res.body && ownedIn(res.body.items, item.id)) return call('/api/cosmetics/equip', { slot: 'nameplate', id: item.id });
  return res;
}

/** Buy, wear or take off; the server's answer replaces the shop. */
async function act(item, kind, paint) {
  view.busy = true;
  paint();
  const res = kind === 'buy' ? await buy(item) : await call('/api/cosmetics/equip', { slot: 'nameplate', id: kind === 'off' ? null : item.id });
  view.busy = false;
  if (res.body) {
    view.items = res.body.items;
    view.tried = null;
    if (!res.quiet) haptic.success();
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
  ui.views.style.replaceChildren(screen);
  load(r);
}

onLanguage(() => {
  if (state.tab === 'style') renderStyle();
});
