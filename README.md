# Mingly

Telegram platform for turn-based mini games played inside group chats.
Every group has its own room, rating, XP and currency.

Implemented so far: room creation (stage 1), Mini App authorization (stage 2),
the realtime lobby with Ready (stage 3), the match runner (stage 4) and the Mini App
game screen (stage 5) and the group rating (stage 6). XP and currency are not used yet.

## How it works

1. An admin sends `/room` in a group (`/start` only answers in a private chat). The bot creates one room per group
   and replies with a button linking to `https://t.me/<bot>/<app>?startapp=<room_id>`.
2. The Mini App sends Telegram `initData` to `POST /api/auth`.
3. The server verifies the HMAC signature, reads the room from the signed `start_param`
   (or from the `room` field when the user picks a group inside the app),
   asks Telegram whether the user is a member of that group, creates the user and the
   per-group profile on first visit, and returns a signed session token.
4. `GET /api/me` returns the profile for a `Bearer` token.
5. `POST /api/hub` takes only `initData` and returns the personal page: the user, the mean rating
   over groups with games, and every active group with rating and place. It reads and writes nothing else.

## Lobby (WebSocket `/ws`)

State lives in memory in a single process (one room per group); every change is broadcast
to the room as a full `state` snapshot.

Client to server:

- `{"type":"hello","token":"<session token>"}` must be the first message (5 s deadline).
  The server re-checks Telegram membership and closes with `4403` if the user left the group.
- `{"type":"ready","ready":true|false}`

Server to client: `welcome` (`you` = your user id), `state`, `error` (`code`).

Close codes: `4400` protocol error, `4401` invalid or expired session (log in again),
`4403` not a member, `4408` hello timeout, `4429` too many connections or messages,
`4503` Telegram unavailable (retry).

Rules:

- A player who loses the connection keeps their place for 15 s (Telegram suspends Mini Apps
  often), then is removed. Ready counts only for connected players.
- A match starts when enough players are ready to fill all seats, or when every online player
  is ready and the minimum is met. If more players are ready than there are seats, the first
  to press Ready get them.
- While a match runs, Ready is rejected. When the match ends (or is aborted) the runner
  returns the room to the lobby with everyone un-readied.

## Matches

The runner (`src/match/runner.ts`) drives one match per room through a game module
(`src/games/plugin.ts`). Everything the game decides is server-side; clients only send
actions and receive a per-viewer projection of the state.

Client to server (after `hello`):

- `{"type":"action","action":<game specific>}`, for example `{"type":"place","cell":4}`
- `{"type":"leave_match"}` resigns, which the game treats as a loss.

Server to client:

```
{"type":"match","match":{
  "id", "gameId", "version",
  "status": "active" | "finished" | "aborted",
  "players": [userId, ...],          // seat order
  "seat": 0 | 1 | ... | null,        // null for spectators
  "view": <game specific, hides what this viewer may not see>,
  "turn": {"active":[userId,...], "deadline": <ms epoch> | null},
  "serverTime": <ms epoch>,          // use it to correct for clock skew
  "outcome": {"placements":[{"userId","place"}], "stats"}   // finished only
}}
```

A `match` message is sent to everyone in the room after every committed change, and to
anyone who connects while a match is running. Rejected actions get
`{"type":"error","code":...}`: platform codes are `no_match`, `not_a_player`, `bad_action`,
`internal`, `match_aborted`; anything else is the game's own reason (`not_your_turn`,
`cell_taken`, ...). The `players` and `turn.active` arrays hold user ids, while the ids
inside a game's `view` are those ids as strings.

Behaviour:

- Every state change is written to `matches` (jsonb, with a version counter) before it is
  shown to anyone. A failed write leaves the match exactly as it was.
- Actions and timeouts for one match run through a queue, so they never interleave.
- A turn deadline comes from the game state. When it passes, the game's `onTimeout` runs for
  each active player; in tic-tac-toe that is a forfeit. Leaving the match is a forfeit too:
  an absent player simply loses.
- After a server restart, running matches are restored from the database. Deadlines that
  passed during the downtime fire after a 30 s grace window so players can come back.
- A game that misbehaves (throws on timeout, ignores a timeout, returns an invalid outcome)
  gets its match aborted: no result and no rating change.
- `FinishedMatch` is handed to `onMatchFinished` once a result is stored. Rating and rewards
  (stage 6) plug in there.
- Randomness reaches games only through a seeded RNG (`matches.seed` plus the step number),
  so a match can be replayed.

Adding a game: implement `GameModule` (see `src/games/tictactoe/server.ts`) and register it in
`src/games/index.ts`. The platform needs no other changes on the server.

## Rating

One Elo-style rating per player per group, shared by all games (`src/rating/elo.ts`, start 1000, K = 32).
Every pair of players is scored as a duel and averaged, so free-for-all games work too.
The change is multiplied by the game's `ratingWeight` (0.5 for tic-tac-toe: equal players move by 8).
A resignation or a timeout is a loss; ties share a place and score 0.5. Ratings never go below 0.

The rating is written in the same transaction that finishes the match (`src/db/rating.ts`), together with
`games_played`, `wins` and `draws` and the before/after values per match in `match_players`.
If rating fails, the result is still stored and only the rating step is undone.
The final `match` message carries `outcome.ratings: [{userId, before, after}]`.

`GET /api/leaderboard` (Bearer token) returns the group's active members ordered by rating, then wins.

## Games

Every room plays blackjack for now (the `GAME_ID` constant in `src/index.ts`); game voting will replace it.
Tic-tac-toe stays registered and is the reference for new games.

- `tictactoe`: two players, 60 s per turn, resigning or a timeout loses.
- `blackjack`: 2-6 players against the dealer, 5 rounds, everyone starts with 100 chips and bets 10 per round
  (less if the stack is shorter). Actions: hit, stand, double. The dealer stands on every 17; a natural pays 3:2.
  No splitting or insurance. Players act in seat order, 30 s per turn; a timeout stands automatically and two
  timeouts in a row count as leaving. Places go by chips (equal chips share a place); a player who leaves is ranked
  below everyone who stayed and loses the stake of the current round. The match ends early when fewer than
  two players have chips. Rating weight 0.4.

## Client

`public/app.js` is the shell with three tabs behind a floating tab bar: Profile (shown when the app is
opened outside a group; lists the user's groups, best rating first, and opens a group's room on tap),
Group (shown after entering through a group or picking one; lobby, match, group ranking) and Settings
(theme and language). The lobby marks each player with the Telegram chat tag or admin title
(`custom_title` for admins, `tag` for members); admins are shown in green. Match screen: turn
indicator, countdown (corrected by `serverTime`), resign with confirmation, spectator mode, and a result
screen with the rating change that stays until the player presses "Back to lobby".

- Themes: one fixed light and one fixed dark theme (tokens in `public/app.css`); Telegram's theme
  parameters are not used. The default follows the system setting; the choice is stored locally.
- Languages: Russian and English, strings in `public/i18n.js`.
- Icons: Lucide, inlined in `public/icons.js`.
- Haptics: `public/haptics.js` wraps `Telegram.WebApp.HapticFeedback`; every call is optional.
- Each game adds `public/games/<id>.js` exporting `render(host, { view, canAct, send, name })`
  and registers it in the `GAMES` map in `app.js`. Game text goes through `t()` from `i18n.js`.

## Setup

1. Create a bot in @BotFather and a Mini App with `/newapp`; note the app short name.
2. Make the bot an administrator in your test group (no extra rights needed).
   Telegram only guarantees `getChatMember` for other users when the bot is an admin.
3. Point the Mini App URL in BotFather to your public HTTPS address
   (a tunnel such as cloudflared or ngrok works for development).
4. Copy `.env.example` to `.env` and fill it in.
5. Run:

```
npm install
npm run dev
```

Migrations are applied automatically on startup; `npm run migrate` runs them alone.

## Deployment

See [DEPLOY.md](DEPLOY.md): systemd, Postgres and Caddy on a VPS, with automatic deployment from git.

## Tests

```
npm test
```

Database tests run only when `TEST_DATABASE_URL` points to a Postgres instance
(each test file creates and drops its own schema):

```
TEST_DATABASE_URL=postgres://postgres@localhost:5432/postgres npm test
```

## Layout

- `src/auth` — initData validation, session tokens, auth service
- `src/bot` — grammY bot (room creation, supergroup migration, greeting)
- `src/db` — pool, migration runner, queries
- `src/games` — game contract and registry (`plugin.ts`), games shipped with the platform
- `src/lobby` — room rules (`room.ts`) and connection hub (`hub.ts`)
- `src/match` — match runner and seeded RNG
- `src/server` — Fastify app: HTTP API, WebSocket endpoint, static Mini App
- `src/telegram` — chat membership lookup
- `public` — Mini App client (`app.js` shell, `games/` per-game renderers)
- `migrations` — SQL migrations
- `deploy` — systemd unit, Caddy config, deploy and backup scripts; `.github/workflows` — CI and deploy
