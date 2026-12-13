// Answers the app's /api calls in the browser. Every other request goes to the network as usual,
// so Vite's own requests are not touched.
import { ME, GROUPS, GAMES, OTHERS, groupById, groupPhoto } from './data.js';

const TOKEN = 'preview-token:';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const json = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function profileOf(group) {
  return {
    user: ME,
    member: { rating: group.rating, rank: group.rank, gamesPlayed: group.gamesPlayed, wins: group.wins },
    group: { publicId: group.publicId, title: group.title, memberCount: group.memberCount },
  };
}

function leaderboardOf(group) {
  const mine = { userId: ME.id, ...ME, rating: group.rating, gamesPlayed: group.gamesPlayed, wins: group.wins };
  const others = OTHERS.map((p, i) => ({ userId: p.id, ...p, photoUrl: null, rating: 1100 - i * 45, gamesPlayed: 9 - i, wins: 6 - i }));
  return [...others, mine].sort((a, b) => b.rating - a.rating);
}

// Members the bot could write to in the demo; Grace was invited half a minute ago.
const INVITABLE = [
  { userId: 6, firstName: 'Frank', lastName: 'Ortiz', username: 'frank_o', photoUrl: null },
  { userId: 7, firstName: 'Grace', lastName: null, username: 'grace', photoUrl: null },
  { userId: 4, firstName: 'Dave', lastName: 'Kim', username: 'dave_k', photoUrl: null },
  { userId: 8, firstName: 'Heidi', lastName: 'Wu', username: null, photoUrl: null },
];
const invitedAt = new Map([[7, Date.now() - 30_000]]);
const COOLDOWN_SEC = 120;

function invitableNow() {
  return INVITABLE.map((p) => {
    const left = COOLDOWN_SEC - Math.floor((Date.now() - (invitedAt.get(p.userId) ?? -Infinity)) / 1000);
    return { ...p, waitSec: left > 0 ? left : null };
  }).sort((a, b) => Number(a.waitSec !== null) - Number(b.waitSec !== null));
}

// The cosmetics shop of the platform owner, kept in memory like the rest of the preview.
const SHOP = [
  { id: 'malina', slot: 'nameplate', name: { ru: 'Малина', en: 'Raspberry' }, file: '/cosmetics/nameplates/malina.webp', preview: '/cosmetics/nameplates/malina-preview.webp', price: 0 },
  { id: 'demo', slot: 'nameplate', name: { ru: 'Демо', en: 'Demo' }, file: '/cosmetics/nameplates/malina.webp', preview: '/cosmetics/nameplates/malina-preview.webp', price: 50 },
];
const shop = { owned: new Set(), worn: null };

/** The picture of the nameplate worn in the preview, for the lobby. */
export const wornNameplate = () => SHOP.find((i) => i.id === shop.worn)?.file ?? null;

/** The preview's payment sheet: paying an invoice gives the item. */
export function payInvoice(url) {
  const id = String(url).replace('preview-invoice:', '');
  if (SHOP.some((i) => i.id === id)) shop.owned.add(id);
}

const shopView = () => ({ items: SHOP.map((i) => ({ ...i, owned: shop.owned.has(i.id), equipped: shop.worn === i.id })) });

function route(method, path, body, headers) {
  if (method === 'POST' && path === '/api/cosmetics') return shopView();
  if (method === 'POST' && path === '/api/cosmetics/buy') {
    const item = SHOP.find((i) => i.id === body?.id);
    if (item && item.price === 0) shop.owned.add(item.id);
    // A paid item answers with an invoice; the preview's payment sheet (preview/telegram.js) pays it.
    return { ...shopView(), invoice: item && item.price > 0 && !shop.owned.has(item.id) ? `preview-invoice:${item.id}` : null };
  }
  if (method === 'POST' && path === '/api/cosmetics/equip') {
    shop.worn = body?.id && shop.owned.has(body.id) ? body.id : null;
    return shopView();
  }
  if (method === 'POST' && path === '/api/hub') {
    const rated = GROUPS.filter((g) => g.gamesPlayed > 0);
    const average = rated.length ? Math.round(rated.reduce((sum, g) => sum + g.rating, 0) / rated.length) : null;
    return { user: ME, averageRating: average, groups: GROUPS.map(({ wins, ...g }) => g), owner: true };
  }
  if (method === 'POST' && path === '/api/auth') {
    const group = groupById(body?.room);
    return { token: TOKEN + group.publicId, expiresAt: Date.now() + 3_600_000, profile: profileOf(group) };
  }
  const token = String(headers?.get?.('authorization') ?? headers?.authorization ?? '').replace('Bearer ', '');
  if (!token.startsWith(TOKEN)) return null;
  const group = groupById(token.slice(TOKEN.length));
  if (method === 'POST' && path === '/api/games') {
    return {
      games: GAMES.filter((g) => g.id !== 'tictactoe').map((g, i) => ({
        id: g.id,
        minPlayers: g.min,
        maxPlayers: g.max,
        turnSec: 30,
        avgSec: i % 2 === 0 ? 420 + i * 60 : null,
      })),
    };
  }
  if (path === '/api/me') return profileOf(group);
  if (path === '/api/leaderboard') return { players: leaderboardOf(group) };
  if (method === 'GET' && path === '/api/invite/candidates') return { cooldownSec: COOLDOWN_SEC, candidates: invitableNow() };
  if (method === 'POST' && path === '/api/invite') {
    invitedAt.set(body?.userId, Date.now());
    return { waitSec: COOLDOWN_SEC };
  }
  return null;
}

export function installApi() {
  const network = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url, location.href);
    if (!url.pathname.startsWith('/api/')) return network(input, init);
    await wait(150); // a little delay, so that loading states can be seen
    let body = null;
    try {
      body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    } catch {
      // not JSON: treated as no body
    }
    const result = route((init.method ?? 'GET').toUpperCase(), url.pathname, body, new Headers(init.headers));
    return result ? json(200, result) : json(404, { error: 'not_found' });
  };

  // Group photos come from the server: draw a stand-in picture instead of asking for them.
  const src = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
  Object.defineProperty(HTMLImageElement.prototype, 'src', {
    ...src,
    set(value) {
      src.set.call(this, String(value).startsWith('/api/group-photo/') ? groupPhoto(String(value)) : value);
    },
  });
}
