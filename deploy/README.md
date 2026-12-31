# Deploying the catalog on a server

One small Linux server runs everything: Caddy (HTTPS), the API server and the web catalog, with Docker Compose. 2 vCPU, 4 GB of RAM and 40 GB of disk are plenty to start with.

## 1. DNS

Point the domain and its `www` form at the server:

| Name  | Type    | Value                                      |
| ----- | ------- | ------------------------------------------ |
| `@`   | `A`     | IPv4 address of the server                 |
| `@`   | `AAAA`  | IPv6 address of the server (if it has one) |
| `www` | `CNAME` | the domain itself                          |

Caddy asks Let's Encrypt for the certificates on first start: the records must already resolve.

With an `AAAA` record, set `AGENTECA_IPV6=true` in `.env` (step 3; Docker 27 or later). Without it, Docker shows all the visitors who come by IPv6 under one address of its own: they share the limit of requests of a single visitor, and count as one. On a server already running, `docker compose up -d` then creates the network again, with a few seconds of interruption.

## 2. Server

On Ubuntu 24.04, as a user with `sudo`:

```bash
sudo apt-get update && sudo apt-get install -y ca-certificates curl git ufw
```

```bash
sudo install -m 0755 -d /etc/apt/keyrings && sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" | sudo tee /etc/apt/sources.list.d/docker.list
```

```bash
sudo apt-get update && sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin && sudo usermod -aG docker "$USER"
```

```bash
sudo ufw allow OpenSSH && sudo ufw allow 80/tcp && sudo ufw allow 443/tcp && sudo ufw allow 443/udp && sudo ufw --force enable
```

Open a new session so that the `docker` group applies.

## 3. Sources and configuration

As long as `@agenteca/core` 0.2 and the images are not published, the images are built on the server from the three repositories, side by side:

```bash
sudo mkdir -p /opt/agenteca && sudo chown "$USER" /opt/agenteca && cd /opt/agenteca && for r in agenteca-core agenteca-server agenteca-web; do git clone https://github.com/agenteca/$r.git; done
```

```bash
cd /opt/agenteca/agenteca-server/deploy && cp .env.example .env && chmod 600 .env
```

Then fill in `.env`: the domain, the first administrator, and the GitHub OAuth App (callback `https://<domain>/auth/github/callback`). Write secrets into `.env` yourself; they never go into a repository.

## 4. Start

```bash
docker compose -f compose.yaml -f compose.build.yaml up -d --build
```

```bash
curl -fsS https://<domain>/healthz
```

Without `AGENTECA_ADMIN_PASSWORD`, the password of the first administrator is printed once: `docker compose logs server`.

### GitHub App of the private spaces

Only with `AGENTECA_SPACES` on, and only to link GitHub repositories. Create the app with the settings given in the README of the server ("GitHub"), then generate a client secret and a private key on its page. Write the client ID and the secret into `.env`, with `AGENTECA_GITHUB_APP_KEY_FILE=/data/github-app.pem`, and put the key where the server alone reads it:

```bash
docker compose -f compose.yaml -f compose.build.yaml run --rm --no-deps -T server sh -c 'umask 077; cat > /data/github-app.pem' < github-app.pem
```

Then delete the file you downloaded, and start the server again. With these three settings and no key in its place, the server does not start, and says so in its logs. The backups leave this key out; if it is lost, generate another one on GitHub and delete the old one there.

## 5. Backups

Daily copy of the database at 3:15, compressed, kept 14 days (`crontab -e`):

```text
15 3 * * * cd /opt/agenteca/agenteca-server/deploy && ./backup.sh /var/backups/agenteca 14 >> /var/log/agenteca-backup.log 2>&1
```

The folder must exist and belong to the user: `sudo mkdir -p /var/backups/agenteca && sudo chown "$USER" /var/backups/agenteca`.

The keys that read the repositories of the private spaces are encrypted in the database with a secret that the copies leave out on purpose: a stolen copy does not give them. If you turn the spaces on (`AGENTECA_SPACES`), save this secret once, somewhere else than the copies:

```bash
docker compose cp server:/data/space.key ./space.key
```

Without it, a restored database asks for every reading key again; nothing else is lost.

The copies also leave out `.env` and, if you use it, `/data/github-app.pem`. Keep `.env` with the secret above: everything in it can be created again at GitHub, Google and Microsoft, but one by one.

Copies that stay on the server are lost with it: bring them to another machine every day.

To put a copy back, in place of the present database (what was written since is lost):

```bash
alias dc='docker compose -f compose.yaml -f compose.build.yaml'
dc stop server
gunzip -c /var/backups/agenteca/agenteca-<date>.sqlite.gz | dc run --rm --no-deps -T server sh -c 'cat > /data/restored.sqlite && rm -f /data/agenteca.sqlite-wal /data/agenteca.sqlite-shm && mv /data/restored.sqlite /data/agenteca.sqlite'
dc start server
```

An older version of the server does not read a database that a newer one has opened: to go back to it, put back the copy made before the update too.

### On a new machine

When the server is lost. Follow steps 2 and 3 with the `.env` you kept, then, before the first start:

```bash
alias dc='docker compose -f compose.yaml -f compose.build.yaml'
dc build
gunzip -c agenteca-<date>.sqlite.gz | dc run --rm --no-deps -T server sh -c 'cat > /data/agenteca.sqlite'
dc run --rm --no-deps -T server sh -c 'umask 077; cat > /data/space.key' < space.key
dc run --rm --no-deps -T server sh -c 'umask 077; cat > /data/github-app.pem' < github-app.pem
```

The last two only if you use them. Point the DNS records at the new machine, wait until they resolve to it, then `dc up -d`: Caddy asks for new certificates by itself. Put the daily copy back in `crontab -e`, and delete the keys you brought.

## If something stops

- A program that crashes is started again at once by Docker, and all of them are after a restart of the machine.
- A program that no longer answers is stopped by its health check after two to three minutes, then started again (`docker inspect -f '{{.RestartCount}}' deploy-server-1` counts it). One that has not answered yet since it started is left alone: a change of the database can be long.
- Nothing here warns you when the whole machine is down: have the address checked from elsewhere.

## 6. Update

```bash
cd /opt/agenteca && for r in agenteca-core agenteca-server agenteca-web; do git -C $r pull --ff-only; done && cd agenteca-server/deploy && docker compose -f compose.yaml -f compose.build.yaml up -d --build
```

Once the images are published on `ghcr.io`, drop `compose.build.yaml`, set `AGENTECA_VERSION` in `.env`, and use `docker compose pull && docker compose up -d`.
