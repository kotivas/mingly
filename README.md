# Mingly

Telegram platform for turn-based mini games played inside group chats.
Every group has its own room, rating, XP.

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

## Invitations

A player can invite group members to the room. The bot sends the invitee a private message,
"<name> invites you to play in "<group>"!", in the invitee's language, with a **Join** button that
opens the Mini App in that group's room.

Telegram does not say beforehand whether the bot may write to someone (it cannot to people who never
started it), so every member who has opened the room is offered, and the answer is learned from
delivery. `users.can_dm` defaults to true; a refused message (Telegram 403) or a block of the bot
sets it to false and the person is no longer offered ("the bot cannot message this person").
`initData.allows_write_to_pm`, `/start`, an unblock and the `write_access_allowed` service message set
it back to true. On every launch the Mini App asks to be allowed to write (`requestWriteAccess`)
until `allows_write_to_pm` is true, which keeps refusals rare and re-enables people who came back.

- `GET /api/invite/candidates` (Bearer): `{ cooldownSec, candidates: [{ userId, firstName, lastName,
  username, photoUrl, waitSec }] }`. `waitSec` is the time left until the person can be invited again
  (`null` when they can be invited now); invited people are listed last.
- `POST /api/invite` `{ "userId": 7 }` (Bearer): `{ waitSec }`. Errors: `404 bad_target`,
  `429 already_invited` (with `waitSec`), `429 invite_limit`, `409 cannot_message`, `502 send_failed`.

One person can be invited to a group once per `INVITE_COOLDOWN_SEC` (default 2 minutes), whoever sends it,
and one player can send `INVITE_MAX_PER_PERIOD` (default 10) invitations per period. A failed delivery
does not use up either. The sender must still be a member of the Telegram group.

## Metrics

`npm run metrics -- --days 30` prints a report from the database (add `--json` for machine-readable
output; on a server without `tsx`: `node --env-file=.env dist/analytics/report-cli.js --days 30`).
All days are UTC. It shows:

- **Per day:** players and groups that opened the app, new groups, matches started and finished.
- **Retention:** for each first-open day, the share who opened again the next day and within 7 days
  (left empty until those days have passed).
- **Group funnel** for groups created in the window: created, 2+ players opened the room, finished a
  match, finished matches on 2+ different days (the group came back).
- **Invitations:** sent, and how many invitees opened the room or played a match in that group within
  24 hours.
- **Games:** matches by game, how many finished or were aborted, median length, average players.

Only one thing is recorded as an event: `app_open`, a row in `events` for every sign-in to a group
(`via` says whether it came from a link or the in-app group picker). Everything else is read from the
`matches`, `groups`, `group_members` and `invites` tables, so it covers the whole history. Opens are
known from the day the `events` table appeared; before that, activity and retention are unknown and
everybody seen on the first day counts as new. A failed insert never blocks a sign-in.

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

## Cosmetics and payments

Nameplates (the background of a player's card in the lobby) are listed in `src/cosmetics/nameplates.json`:
`id`, `name` per language (`ru` and `en` are required), `file`, `preview` and `price` in Telegram Stars
(0 = free). The shop is the Style tab, shown to the platform owner (`ADMIN_ID`) only; the server checks
that on every `/api/cosmetics*` request.

A free item is granted when it is bought. A paid one is bought with Telegram Stars (currency `XTR`, no
payment provider):

1. `POST /api/cosmetics/buy` creates an invoice link (`createInvoiceLink`) and returns it as `invoice`.
2. The Mini App opens it with `Telegram.WebApp.openInvoice`.
3. Telegram sends the bot a `pre_checkout_query`; the shop accepts it only for the payer's own order, at the
   listed price, for an item not yet owned.
4. After payment the bot receives `successful_payment`; only then is the item granted. The payment is stored
   in `cosmetic_payments` by Telegram's charge id, so a repeated update changes nothing, and the same id is
   what `refundStarPayment` takes if a payment has to be refunded.

The bot must receive `pre_checkout_query` updates (`allowed_updates` in `src/index.ts`).

Refunds are made by the owner (`ADMIN_ID`) in a private chat with the bot:

- `/payments @username` lists the user's payments with their charge ids and refund status;
- `/refund <charge_id>` returns the Stars (`refundStarPayment`), marks the payment refunded
  (`cosmetic_payments.refunded_at`) and takes the item away. A payment can be refunded once.

The Games tab reads `GET /api/games`: the `public` games with player limits, the turn limit and the average
length of finished matches (shown once a game has at least 3; until then the client shows an estimate).
Its texts are the `games.<id>.about` and `games.<id>.rules` locale keys, which every game needs.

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

`web/src/screens/shell.js` is the shell with three tabs behind a floating tab bar: Profile (shown when the app is
opened outside a group; lists the user's groups, best rating first, and opens a group's room on tap),
Group (shown after entering through a group or picking one; lobby, match, group ranking) and Settings
(theme and language). The lobby marks each player with the Telegram chat tag or admin title
(`custom_title` for admins, `tag` for members); admins are shown in green. Match screen: turn
indicator, countdown (corrected by `serverTime`), resign with confirmation, spectator mode, and a result
screen with the rating change that stays until the player presses "Back to lobby".

- Themes: one fixed light and one fixed dark theme (tokens in `web/src/styles/tokens.css`); Telegram's theme
  parameters are not used. The default follows the system setting; the choice is stored locally.
- Languages: Russian and English, strings in `web/src/locales/`.
- Icons: Lucide, inlined in `web/src/lib/icons.js`.
- Haptics: `web/src/lib/haptics.js` wraps `Telegram.WebApp.HapticFeedback`; every call is optional.
- Each game adds `web/src/games/<id>/<id>.js`, `<id>.html` (its templates) and `<id>.css`, exporting `render(host, { view, canAct, send, name })`
  and registers it in `web/src/games/index.js`. Game text goes through `t()` from `lib/i18n.js`.

Step-by-step guide for a new game: `docs/adding-a-game.md`.

### Game availability and the test group

Every game manifest has `availability`:

- `public` — offered in every group's vote;
- `test` — offered only in the test group, to try a game before release;
- `disabled` — offered nowhere (matches of it that are already running still finish).

The test group is set in `.env` by its Telegram chat id: `TEST_GROUP_ID=-1001234567890`. The test group
votes on the `public` and `test` games; every other group on `public` ones only. At least one game must
be `public`, or the server refuses to start. Changing `availability` or `TEST_GROUP_ID` needs a restart.

### Client structure (`web/`, Vite, vanilla JS)

- `index.html`, `src/main.js` — entry; `src/app.js` — start-up and language change.
- `src/templates/*.html` — all markup, imported with `?raw`. Templates use `data-ref` (elements to fill),
  `data-i18n` / `data-i18n-label` (static text) and `data-icon`. JS fills dynamic text with `textContent` only.
- `src/screens/` — logic per screen (shell, profile, settings, lobby, vote, match); `src/room.js` — the open
  group and which screen shows; `src/socket.js` — WebSocket; `src/state.js` — shared state.
- `src/lib/` — template helpers (`dom.js`), reusable pieces (`components.js`), i18n, theme, haptics, API calls.
- `src/styles/` — tokens, base, `components/`, `screens/`; `main.css` lists them in cascade order.
- `web/public/` — static files copied as they are (game icons, banners).

Development: `npm run dev:web` (Vite, :5173) opens the app in an ordinary browser in **Preview Mode**: no Telegram,
no login and no backend are needed. A stand-in for `Telegram.WebApp`, demo answers for `/api/*` and a stand-in
for the `/ws` WebSocket live in `web/src/preview/` (demo data in `data.js`). In a preview room, tap Ready, vote and play
tic-tac-toe against Bob; the other games' boards are not simulated. CSS changes are applied by Vite HMR without a
reload; JS and HTML template changes reload the page, as Vite does for modules without an HMR boundary.
Preview Mode is loaded only when `import.meta.env.DEV` is true, so `npm run build` leaves it out. It also steps aside
when the page is opened inside Telegram with real `initData` (for example through a tunnel to the dev server);
then the real login and the server on :3000 (`npm run dev`, proxied by Vite) are used.
Production: `npm run build` compiles the server to `dist/` and the client to `dist/public/`, which Fastify serves.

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
- `web` — Mini App client (Vite; see Client structure)
- `migrations` — SQL migrations
- `deploy` — systemd unit, Caddy config, deploy and backup scripts; `.github/workflows` — CI and deploy
