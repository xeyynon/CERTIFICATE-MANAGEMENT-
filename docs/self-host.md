# Self-hosting on one Ubuntu server

This guide takes a blank Ubuntu 24.04 server to a running install: the app, its database, and HTTPS through
Caddy, all in Docker Compose (DEC-008). One small server is enough for a first issuer: 1 vCPU and 1-2 GB of
memory, for example a DigitalOcean droplet in Bangalore.

**Checked locally (2026-12-10) on Docker Desktop, not on a real server:**
- the `proxy` profile with `tls internal`;
- sign-up over https with Secure cookies;
- issuing a certificate;
- `backup.sh`, then `restore.sh` into fresh volumes: the certificate still verifies, and new ones can be issued;
- `upgrade.sh`.

A real VPS with a real domain and Let's Encrypt has **not** been tried yet.

What runs:

| Service | What it does | Port on the server |
|---|---|---|
| `proxy` | Caddy: HTTPS for your domain, renews its certificate itself | 80, 443 (the only open ports) |
| `app` | web app, API and background worker | none (Caddy reaches it inside Docker) |
| `migrate` | runs once at each start: database migrations, then makes the first signing key if there is none | none |
| `db` | Postgres 18 | none |

The private signing keys and uploaded files live in the Docker volume `appdata` (`/data` in the containers). The database lives in `pgdata`. **Back up both** (step 8).

## 1. Before you start
- **A domain name.** For example `certs.example.org`.
  - Create a DNS **A record** pointing to the server's IPv4 address, and an AAAA record if it has IPv6.
  - Let's Encrypt can only issue the certificate once this name resolves to the server.
- **An e-mail sending service** (DEC-010: Amazon SES or Resend) that gives you an SMTP address.
  - Use a sending subdomain (for example `mail.example.org`) with SPF, DKIM and DMARC set up as the provider explains.
  - The app sends from `MAIL_FROM` and shows each organisation's name as the sender's name.
- **An SSH login** to the server, as a user who can run `sudo`.

## 2. Prepare the server
Log in and bring it up to date:

```sh
sudo apt update && sudo apt -y upgrade
sudo apt -y install ca-certificates curl git openssl ufw
```

Firewall: SSH, HTTP and HTTPS only. Port 80 must stay open: Let's Encrypt checks the domain through it, and Caddy redirects it to HTTPS.

```sh
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw allow 443/udp
sudo ufw enable
```

Docker publishes ports past ufw's rules. That is why only the proxy publishes any (`deploy/compose.prod.yml` removes the others).

Install Docker Engine and the Compose plugin from Docker's own repository (docs.docker.com/engine/install/ubuntu):

```sh
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
  | sudo tee /etc/apt/sources.list.d/docker.list >/dev/null
sudo apt update
sudo apt -y install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
sudo usermod -aG docker "$USER"   # then log out and in again, so `docker` works without sudo
docker compose version            # should print v2 or later
```

A 1 GB server needs swap for the first image build:

```sh
sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

## 3. Get the code
The repository is private, so the server needs read access.

1. Create a key on the server: `ssh-keygen -t ed25519 -f ~/.ssh/certificates_deploy -N ""`.
2. Add `~/.ssh/certificates_deploy.pub` as a read-only **deploy key** on the repository.

```sh
sudo mkdir -p /opt/certificates && sudo chown "$USER": /opt/certificates
GIT_SSH_COMMAND="ssh -i ~/.ssh/certificates_deploy" git clone git@github.com:<owner>/<repo>.git /opt/certificates
cd /opt/certificates
```

## 4. Settings and secrets (`.env`)
**Create `.env` new on the server.** Don't copy `.env.example`: its values are for local development only.

The command below generates every password and the session secret with `openssl` and writes them straight into the file, so they are never shown on screen. Replace the four example values first:
- `DOMAIN`: your site address.
- `CADDY_TLS`: your e-mail, for Let's Encrypt expiry notices.
- `SMTP_URL`: from your provider.
- `MAIL_FROM`: the sending address.

```sh
cd /opt/certificates
umask 077
cat > .env <<EOF
# Production settings (docs/self-host.md). Private: never commit or share this file.
COMPOSE_FILE=docker-compose.yml:deploy/compose.prod.yml
COMPOSE_PROFILES=proxy

DOMAIN=certs.example.org
CADDY_TLS=you@example.org

POSTGRES_PASSWORD=$(openssl rand -hex 32)
CM_APP_PASSWORD=$(openssl rand -hex 32)
CM_VERIFY_PASSWORD=$(openssl rand -hex 32)
BETTER_AUTH_SECRET=$(openssl rand -base64 48 | tr -d '\n')

SMTP_URL=smtps://SMTP_USER:SMTP_PASSWORD@email-smtp.ap-south-1.amazonaws.com:465
MAIL_FROM=Certificates <certificates@mail.example.org>
EOF
chmod 600 .env
```

What the settings mean:
- **Passwords:** hex, because they sit inside database URLs, where `/`, `+` and `=` would need escaping.
- **`BETTER_AUTH_SECRET`:** signs sign-in sessions. If it changes, everyone is signed out.
- **`SMTP_URL`:** holds the provider password. Edit it with `nano .env`, never on the command line, which ends up in the shell history.
  - If the password contains `@`, `:` or `/`, write it percent-encoded (`@` → `%40`).
- **`COMPOSE_FILE` and `COMPOSE_PROFILES`:** make every plain `docker compose` command use the production settings and start Caddy. The production settings:
  - set the app's address to `https://$DOMAIN`;
  - set `TRUST_PROXY=1`;
  - require real SMTP;
  - close the database and app ports;
  - leave out the development mail catcher.
- **`PROXY_HOPS=2` (optional):** add it only if Cloudflare's proxy (the orange cloud) also sits in front of Caddy. Each proxy is one hop.

Compose refuses to start while a required value is missing, and names it. Check now:

```sh
docker compose config --quiet && echo "settings complete"
```

## 5. First start (and the first signing key)

```sh
docker compose up -d --build --wait
```

This step:
- builds the image (a few minutes the first time);
- starts Postgres;
- runs `migrate`;
- starts the app and Caddy.

Caddy then gets the certificate for `DOMAIN` from Let's Encrypt.

**The first signing key is made here, automatically.** The `migrate` service runs `keys-cli.js ensure` after the migrations:
- When no ACTIVE key has its private file in `/data/keys`, it generates an Ed25519 key, writes the private half to the volume (mode 600) and registers the public half.
- On every later start it finds the key and does nothing.

To see it:

```sh
docker compose logs migrate | tail -n 5                                        # "signing key generated and ACTIVE"
docker compose run --rm migrate node server/dist/modules/credentials/keys-cli.js list
```

The key never leaves the server except inside your backups. **Run a backup now** (step 8), before issuing anything.

## 6. Check it

```sh
curl -fsS https://certs.example.org/api/health      # {"status":"ok","role":"all"}
docker compose ps                                   # app healthy, proxy running, migrate exited (0)
```

Open `https://certs.example.org` and create the first account and organisation. Anyone who can reach the site can sign up. Invite your team from Settings → Members, and set the logo and colour in Settings → Branding.

If HTTPS fails, run `docker compose logs proxy`. The usual causes:
- the DNS record isn't pointing at the server yet;
- port 80 or 443 is closed;
- Let's Encrypt's rate limit after many failed tries. Wait an hour; the `caddy_data` volume keeps what was obtained.

## 7. Day to day
| Task | Command |
|---|---|
| Status | `docker compose ps` |
| Logs | `docker compose logs --tail=100 app` (logs carry ids, never names or e-mail addresses) |
| Restart the app | `docker compose restart app` |
| New signing key (rotation) | `docker compose run --rm migrate node server/dist/modules/credentials/keys-cli.js generate`. The old key becomes RETIRED: it still verifies everything it signed and never signs again. Back up afterwards. |
| Stop everything | `docker compose stop` (data stays in the volumes) |

## 8. Backups

```sh
bash scripts/backup.sh
```

This writes `backups/<UTC time>/` with four files:
- `db.dump`: a full `pg_dump`;
- `data.tar.gz`: the signing keys, template backgrounds and logos;
- `migrations.txt`;
- `SHA256SUMS`.

The script only reads. It is safe to run at any time, and a failed run leaves no half-written folder.

**A backup contains the private signing keys.** Anyone holding it can sign certificates in your name.
- The folder is readable by your user only.
- Copy it off the server **encrypted**. For example:

  ```sh
  tar -C backups -cf - 20261210T021500Z | gpg --symmetric --cipher-algo AES256 -o certificates-20261210.tar.gpg
  ```

- Keep the passphrase somewhere other than the server.

Run it every night with cron (`crontab -e`):

```cron
15 2 * * * cd /opt/certificates && bash scripts/backup.sh >> backups/backup.log 2>&1
```

Then copy the newest folder to off-site storage. DEC-008 plans Cloudflare R2 for this. That copy step needs your own account, so it isn't scripted here. Delete old backups by hand when you are sure newer ones restore.

## 9. Restore
Use this on a new server, or after losing the volumes. The restore script only fills an **empty** database:
- If the database holds anything, it stops and changes nothing, so running it twice is harmless.
- If a step fails, the database is left empty and you can run it again.

1. Do steps 1-4 on the new server. The passwords in the new `.env` may differ from the old ones; the restore uses the new ones.
2. **Don't run `docker compose up` yet.** A first start would create an empty database and a new key, and the restore would then refuse.
3. Copy the backup folder to `/opt/certificates/backups/` (decrypt it first if needed).
4. Run the restore:

   ```sh
   bash scripts/restore.sh backups/20261210T021500Z
   ```

   It does the following, in order:
   1. checks the SHA-256 sums;
   2. starts only the database and checks that it is empty;
   3. unpacks `/data`;
   4. creates the two database login roles from this `.env`;
   5. restores the dump in one transaction;
   6. starts everything. The `migrate` step applies any newer migrations and finds the restored signing key, so no new key is made.
5. Check: open an old certificate's verify link. It should say **Valid**.

**To restore over a broken install on the same server**, the old volumes must go first. This deletes the current database and files for good, so make sure the backup you are about to restore is good first. Then run:

```sh
docker compose down
docker volume rm <project>_pgdata <project>_appdata
```

The project name is `certmgmt` (set by `name:` in `docker-compose.yml`) unless you set `COMPOSE_PROJECT_NAME`, so the volumes are `certmgmt_pgdata` and `certmgmt_appdata`. `docker volume ls` shows them. Then run step 4.

## 10. Upgrade

```sh
cd /opt/certificates
GIT_SSH_COMMAND="ssh -i ~/.ssh/certificates_deploy" git pull --ff-only
bash scripts/upgrade.sh
```

The script runs these steps:
1. backs up;
2. builds the new image while the old one keeps serving;
3. runs the migrations;
4. replaces the containers that changed and waits for their health checks (the app's check runs a real database query);
5. calls `https://DOMAIN/api/health` from outside.

Running it again with nothing new is safe: the build comes from cache and no migration runs. The app may restart on the same code for a few seconds. If the migrations fail, the old app keeps running unchanged, and the script names the backup it just took.

## 11. Try it locally first (optional)
The whole setup runs on one machine, with Caddy's own certificate authority instead of Let's Encrypt. This is how it was tested. Use another project name and ports, so a development stack keeps running:

```sh
export COMPOSE_PROJECT_NAME=certs-try COMPOSE_FILE=docker-compose.yml:deploy/compose.prod.yml COMPOSE_PROFILES=proxy
export DOMAIN=localhost CADDY_TLS=internal PUBLIC_PORT=8443 PROXY_BIND=127.0.0.1 PROXY_HTTPS_PORT=8443 PROXY_HTTP_PORT=8080 HSTS_MAX_AGE=0
export SMTP_URL=smtp://mail.invalid:25 MAIL_FROM="Certificates <certificates@example.test>"
export BETTER_AUTH_SECRET="$(openssl rand -base64 48 | tr -d '\n')"
docker compose up -d --build --wait
curl -k https://localhost:8443/api/health     # -k: the certificate comes from Caddy's local CA
```

Notes:
- On Windows (Git Bash), separate the `COMPOSE_FILE` entries with `;` instead of `:`, and set `MSYS_NO_PATHCONV=1`.
- E-mails can't go out with this `SMTP_URL`. Everything else works.
- Remove the trial afterwards: `docker compose down`, then `docker volume rm certs-try_pgdata certs-try_appdata certs-try_caddy_data certs-try_caddy_config`.

## What is not covered
- Sending mail through a real provider (SES/Resend account setup, DNS records).
- The off-site copy to R2.
- Monitoring and alerting. A free uptime checker on `https://DOMAIN/api/health` is a good start.
- More than one server.
