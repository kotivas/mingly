import { fileURLToPath } from 'node:url';
import { Api } from 'grammy';
import { AuthService } from './auth/service.js';
import { createInviteSender } from './bot/invites.js';
import { GameCatalog } from './games/catalog.js';
import { CosmeticsService } from './cosmetics/service.js';
import { InviteService } from './invites/service.js';
import { createBot } from './bot/index.js';
import { loadConfig } from './config.js';
import { runMigrations } from './db/migrate.js';
import { createPool } from './db/pool.js';
import { applyMatchRating } from './db/rating.js';
import { createDefaultRegistry } from './games/index.js';
import type { AnyGameModule } from './games/plugin.js';
import { LobbyHub } from './lobby/hub.js';
import type { GameOption } from './lobby/room.js';
import { createGroupPhotos } from './telegram/photos.js';
import { MatchRunner } from './match/runner.js';
import { buildServer } from './server/app.js';
import { grammyMemberLookup } from './telegram/members.js';

const config = loadConfig();
const pool = createPool(config.databaseUrl);

const applied = await runMigrations(pool);
if (applied.length) console.log(`Applied migrations: ${applied.join(', ')}`);

// Shared by the bot (admin checks) and the auth service (membership checks).
const api = new Api(config.botToken);
const members = grammyMemberLookup(api);
const auth = new AuthService({
  pool,
  members,
  botToken: config.botToken,
  sessionSecret: config.sessionSecret,
  sessionTtlSec: config.sessionTtlSec,
  initDataMaxAgeSec: config.initDataMaxAgeSec,
  testGroupChatId: config.testGroupChatId,
  ownerTelegramId: config.adminTelegramId,
  onError: (err) => console.error('Membership check failed', err),
});

// A group's vote offers the games its availability allows: `public` ones everywhere, `test` ones in the
// test group only, `disabled` ones nowhere. A game that is the only one fitting the ready players starts
// at once; the runner starts the game the room picked.
const games = createDefaultRegistry();
const toOption = ({ manifest }: AnyGameModule): GameOption => ({
  id: manifest.id,
  title: manifest.title,
  min: manifest.minPlayers,
  max: manifest.maxPlayers,
});
const gameOptions = games.listAvailable(false).map(toOption);
const testGameOptions = games.listAvailable(true).map(toOption);
if (gameOptions.length === 0) throw new Error("No game has availability 'public'; groups would have nothing to play");
if (config.testGroupChatId !== null) {
  console.log(`Test group ${config.testGroupChatId}: ${testGameOptions.map((o) => o.id).join(', ')}`);
}

const hub = new LobbyHub({ games: gameOptions, testGames: testGameOptions });
// What a player wears is shown in the rooms they are in at once.
const cosmetics = new CosmeticsService({
  pool,
  // Telegram Stars: the currency is XTR and there is no payment provider.
  createInvoice: (r) => api.createInvoiceLink(r.title, r.description, r.payload, '', 'XTR', [{ label: r.title, amount: r.stars }]),
  refundStars: async (telegramId, chargeId) => {
    await api.refundStarPayment(telegramId, chargeId);
  },
  onNameplateChange: (userId, file) => hub.setNameplate(userId, file),
});
// A voted game is shown for a moment before its match begins (the clients play the reveal).
const runner = new MatchRunner({ pool, hub, games, rate: applyMatchRating, startDelayMs: 2200 });

// Resume matches that were running when the server stopped, before anyone can connect.
const restored = await runner.recover();
if (restored) console.log(`Restored ${restored} running match(es)`);

const bot = createBot({
  token: config.botToken,
  miniAppShortName: config.miniAppShortName,
  pool,
  members,
  adminTelegramId: config.adminTelegramId,
  cosmetics,
  activeGames: () => runner.activeCount(),
});

const invites = new InviteService({
  pool,
  members,
  sender: createInviteSender(api, { miniAppShortName: config.miniAppShortName }),
  cooldownSec: config.inviteCooldownSec,
  maxPerPeriod: config.inviteMaxPerPeriod,
  onError: (err) => console.error('Invitation failed', err),
});

const sweeper = setInterval(() => hub.sweep(), 1000);
sweeper.unref();

const app = await buildServer({
  auth,
  hub,
  matches: runner,
  invites,
  cosmetics,
  catalog: new GameCatalog({ pool, games }),
  groupPhotos: createGroupPhotos({ pool, api, botToken: config.botToken, log: (message) => console.warn(message) }),
  publicDir: fileURLToPath(new URL('../dist/public/', import.meta.url)),
  logger: true,
  trustProxy: config.trustProxy,
});
await app.listen({ port: config.port, host: config.host });

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  clearInterval(sweeper);
  runner.stop();
  hub.closeAll();
  // Stopping the bot makes a final Telegram call; a failure must not skip the cleanup below.
  await bot.stop().catch((err) => console.error('Bot stop failed:', err));
  await app.close();
  await pool.end();
  // Everything is closed; do not wait for a polling loop that may still be retrying.
  process.exit();
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());

// Register the command so it shows up in the group's command menu.
bot.api
  .setMyCommands([{ command: 'room', description: 'Open the game room' }], {
    scope: { type: 'all_group_chats' },
  })
  .catch((err) => console.error('setMyCommands failed:', err));

// /stats is shown in the command menu of the admin's private chat only.
if (config.adminTelegramId !== null) {
  bot.api
    .setMyCommands(
      [
        { command: 'stats', description: 'Bot statistics' },
        { command: 'payments', description: 'Payments of a user: /payments @username' },
        { command: 'refund', description: 'Refund a payment: /refund <charge_id>' },
      ],
      { scope: { type: 'chat', chat_id: config.adminTelegramId } },
    )
    .catch((err) => console.error('setMyCommands (admin) failed:', err));
}

try {
  await bot.start({
    allowed_updates: ['message', 'my_chat_member', 'pre_checkout_query'],
    onStart: (me) => console.log(`Bot @${me.username} started`),
  });
} catch (err) {
  // Stopping while still retrying to reach Telegram is expected; anything else is fatal.
  if (!stopping) {
    console.error('Bot stopped unexpectedly:', err);
    process.exitCode = 1;
    await shutdown();
  }
}
