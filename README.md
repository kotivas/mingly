# Mingly

Turn-based mini games for Telegram group chats. Add the bot to a group, send `/room`, and everyone
in the chat can play together in a Mini App, with a separate rating and XP for each group.

per-group leaderboards, invitations to a running room, cosmetic nameplates paid with
Telegram Stars, Russian and English interface.

## Stack

TypeScript, Fastify (HTTP and WebSocket), [grammY](https://grammy.dev), PostgreSQL, vitest.
The Mini App is a Vite build of plain JavaScript with no framework.

## Quick start

1. Create a bot with [@BotFather](https://t.me/BotFather) and a Mini App with `/newapp`.
2. Make the bot an administrator of a test group.
3. Point the Mini App URL to a public HTTPS address (a tunnel such as cloudflared works for development).
4. Configure and run:

```
cp .env.example .env     # fill in BOT_TOKEN, SESSION_SECRET, DATABASE_URL, MINI_APP_SHORT_NAME
npm install
npm run dev
```

Migrations run on startup. Every setting is described in [`.env.example`](.env.example).

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | Server with reload |
| `npm run dev:web` | Mini App dev server |
| `npm run build` | Build server and Mini App |
| `npm start` | Run the build |
| `npm run migrate` | Apply migrations only |
| `npm run typecheck` | Type check |
| `npm test` | Tests |

Database tests run when `TEST_DATABASE_URL` points to a Postgres instance; each test file uses its own schema.