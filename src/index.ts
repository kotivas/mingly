import { fileURLToPath } from 'node:url';
import { Api } from 'grammy';
import { AuthService } from './auth/service.js';
import { createBot } from './bot/index.js';
import { loadConfig } from './config.js';
import { runMigrations } from './db/migrate.js';
import { createPool } from './db/pool.js';
import { applyMatchRating } from './db/rating.js';
import { createDefaultRegistry } from './games/index.js';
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
const bot = createBot({
  token: config.botToken,
  miniAppShortName: config.miniAppShortName,
  pool,
  members,
});

const auth = new AuthService({
  pool,
  members,
  botToken: config.botToken,
  sessionSecret: config.sessionSecret,
  sessionTtlSec: config.sessionTtlSec,
  initDataMaxAgeSec: config.initDataMaxAgeSec,
  onError: (err) => console.error('Membership check failed', err),
});

// Every registered game is offered in the room's vote. A game that is the only one fitting the
// ready players starts at once; the runner starts the game the room picked.
const games = createDefaultRegistry();
const gameOptions: GameOption[] = games.list().map(({ manifest }) => ({
  id: manifest.id,
  title: manifest.title,
  min: manifest.minPlayers,
  max: manifest.maxPlayers,
}));

const hub = new LobbyHub({ games: gameOptions });
// A voted game is shown for a moment before its match begins (the clients play the reveal).
const runner = new MatchRunner({ pool, hub, games, rate: applyMatchRating, startDelayMs: 2200 });

// Resume matches that were running when the server stopped, before anyone can connect.
const restored = await runner.recover();
if (restored) console.log(`Restored ${restored} running match(es)`);

const sweeper = setInterval(() => hub.sweep(), 1000);
sweeper.unref();

const app = await buildServer({
  auth,
  hub,
  matches: runner,
  groupPhotos: createGroupPhotos({ pool, api, botToken: config.botToken, log: (message) => console.warn(message) }),
  publicDir: fileURLToPath(new URL('../public/', import.meta.url)),
  logger: true,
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

try {
  await bot.start({
    allowed_updates: ['message', 'my_chat_member'],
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
