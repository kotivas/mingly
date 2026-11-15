# Deployment (single VPS, no containers)

The stack: Node.js 22 under systemd, Postgres from the distribution, Caddy as the HTTPS reverse proxy.
The bot uses long polling, so no webhook setup is needed. Deployments run from git (see the end).

## Requirements

- A Debian 12 or Ubuntu 24.04 server that can reach `api.telegram.org`
  (`curl -sS https://api.telegram.org` answers with JSON).
- A domain with an `A` record pointing to the server.
- A bot and a Mini App from @BotFather (see the README, Setup).

## 1. Packages

```
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs postgresql git curl debian-keyring debian-archive-keyring apt-transport-https
```

Install Caddy from its official repository: <https://caddyserver.com/docs/install#debian-ubuntu-raspbian>.

Firewall: allow only SSH, 80 and 443 (`ufw allow OpenSSH && ufw allow 80,443/tcp && ufw enable`).

## 2. Database

```
sudo -u postgres psql -c "CREATE USER mingly WITH PASSWORD '<hex password>'"
sudo -u postgres psql -c "CREATE DATABASE mingly OWNER mingly"
```

Generate the password with `openssl rand -hex 24` (hex needs no URL escaping).

## 3. Application user and code

```
sudo adduser --system --group --home /opt/mingly --shell /bin/bash mingly
sudo -u mingly -i
ssh-keygen -t ed25519 -f ~/.ssh/deploy -N ""      # add the .pub as a read-only Deploy key in the repo
git clone git@github.com:<owner>/<repo>.git /opt/mingly
```

If the clone does not use the right key, set `git config core.sshCommand "ssh -i ~/.ssh/deploy"` in the repo.
(If `/opt/mingly` is not empty, clone into a temporary folder and move the contents.)

Create `/opt/mingly/.env` from `.env.example` and set:

```
BOT_TOKEN=...
MINI_APP_SHORT_NAME=play
DATABASE_URL=postgres://mingly:<password>@localhost:5432/mingly
SESSION_SECRET=<openssl rand -hex 32>
PORT=3000
HOST=127.0.0.1
```

Then `chmod 600 .env`, `npm ci`, `npm run build`.

## 4. Service and proxy

```
sudo cp /opt/mingly/deploy/mingly.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now mingly
journalctl -u mingly -f
```

Expected: `Applied migrations: ...`, `Bot @<username> started`.

Allow the application user to restart only this service:

```
echo 'mingly ALL=(root) NOPASSWD: /usr/bin/systemctl restart mingly' | sudo tee /etc/sudoers.d/mingly
sudo chmod 440 /etc/sudoers.d/mingly
```

Caddy: put your domain into `deploy/Caddyfile`, copy it to `/etc/caddy/Caddyfile`, then
`sudo systemctl reload caddy`. Check `https://<domain>/health`.

## 5. Telegram

In @BotFather open `/myapps`, select the Mini App and set the Web App URL to `https://<domain>`.
Add the bot to the group as an administrator; a group admin sends `/start`.

## Updating by hand

`/opt/mingly/deploy/deploy.sh` as the application user. It makes a backup, pulls, installs, builds,
restarts and checks `/health`. A failed build leaves the running version untouched; a version that does
not start fails the script with a pointer to the logs. Running matches survive a restart (they are
restored from the database), but players are disconnected for a few seconds.

## Automatic deployment (GitHub Actions)

`.github/workflows/deploy.yml` runs typecheck and tests on every push to `main`, then runs
`deploy.sh` on the server over SSH. Setup:

1. On your computer: `ssh-keygen -t ed25519 -f mingly_ci -N ""`.
2. Append `mingly_ci.pub` to `/opt/mingly/.ssh/authorized_keys` on the server.
3. In the repository, Settings, Secrets and variables, Actions, add `SSH_HOST`, `SSH_USER` (`mingly`)
   and `SSH_KEY` (the contents of the private `mingly_ci`). Delete the local private key afterwards.

Only pushes to `main` deploy.
Migrations only move forward, so write them as additions and keep old code compatible with them.

## Operations

- Logs: `journalctl -u mingly -f`
- Backup: `deploy.sh` runs `deploy/backup.sh` before every update. For daily backups add to cron
  (`crontab -e` as the application user): `0 4 * * * /opt/mingly/deploy/backup.sh`. Copy backups off the server.
- Restore into an empty database: `gunzip -c backups/<file>.sql.gz | psql "$DATABASE_URL"`
- Rotate the bot token: `/revoke` in @BotFather, update `BOT_TOKEN` in `.env`, `sudo systemctl restart mingly`.

## Limits

Lobby state lives in the memory of one process: run a single instance.
