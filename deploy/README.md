# Linux deployment / Maia Edge

Maia Work supports the standard **Maia Edge** topology:
`Browser -> VPS Nginx (work.maiaplatform.org:443 HTTPS/WSS/SSE) -> WireGuard VPN -> On-prem host (10.77.0.2:3085)`

## 1. Install on the on-premises host (`10.77.0.2`)

Run from the `maia-work` repository root:
```sh
sudo bash deploy/install.sh \
  --domain work.maiaplatform.org \
  --host 10.77.0.2 \
  --port 3085 \
  --meet-url https://meet.maiaplatform.org/ \
  --remote-url https://remote.maiaplatform.org/
```
What `deploy/install.sh` does:
- Detects **Node.js 24** (if Node 24 lives inside `/home/*/.nvm`, installs a clean root-owned copy at `/usr/local/lib/maia-work-node/node` so systemd keeps `ProtectHome=true`).
- Installs a timestamped release under `/opt/maia-work/releases/` and switches `/opt/maia-work/current` (read-only to the `maia` service user).
- Creates `/etc/maia-work/work.env` (`0640`, `root:maia`) if missing — **preserves existing config on upgrades**.
- Creates `/var/lib/maia-work` (`0700`, `maia:maia`), runs versioned SQLite migrations (`server/migrate.js`), installs and starts `maia-work.service`, and verifies `GET http://10.77.0.2:3085/api/health`.

Bootstrap the first administrator (prints a single-use 15-minute activation code):
```sh
sudo -u maia env DB_PATH=/var/lib/maia-work/work.sqlite \
  /usr/local/lib/maia-work-node/node /opt/maia-work/current/server/bootstrap.js \
  "EcoSystem" "Administrador" admin@maiaplatform.org
```

## 2. Configure the VPS gateway (`10.77.0.1`)

Ensure DNS `A`/`AAAA` for `work.maiaplatform.org` points to the VPS, then copy `deploy/install-vps.sh` to the VPS and run:
```sh
sudo bash install-vps.sh \
  --domain work.maiaplatform.org \
  --upstream 10.77.0.2:3085 \
  --email admin@maiaplatform.org
```
What `deploy/install-vps.sh` does:
- Verifies `http://10.77.0.2:3085/api/health` over WireGuard before changing Nginx.
- Adds `/etc/nginx/conf.d/maia-work-edge.conf` with per-client IP rate limiting on `/api/activate` and WebSocket upgrade map.
- Issues/renews Let's Encrypt TLS certificate via Certbot webroot (`/var/www/certbot`).
- Configures `/etc/nginx/sites-available/work.maiaplatform.org.conf` with `client_max_body_size 11m`, HSTS, `/ws` WebSocket proxying, unbuffered SSE for `/api/integrations/chat/stream`, and verifies `https://work.maiaplatform.org/api/health`.

Both scripts support `--dry-run` to preview actions safely before applying.

## 3. Optional integrations & antivirus scanner
Edit `/etc/maia-work/work.env` and run `sudo systemctl restart maia-work`:
- `MEET_URL=https://meet.maiaplatform.org/`
- `REMOTE_URL=https://remote.maiaplatform.org/`
- `CHAT_URL=http://127.0.0.1:3000`, `CHAT_MODEL=...`, `CHAT_TOKEN=...`
- `SCANNER_CMD=clamdscan --no-summary -` and `SCANNER_FAIL_CLOSED=1` (if ClamAV is installed)

## 4. Migrations, retention, and backup / restore
- **Migrations**: run automatically during `deploy/install.sh` or manually via `server/migrate.js`.
- **Retention cleanup** (for orgs with `retention_days > 0`):
  ```sh
  sudo -u maia env DB_PATH=/var/lib/maia-work/work.sqlite FILES_PATH=/var/lib/maia-work/files \
    /usr/local/lib/maia-work-node/node /opt/maia-work/current/server/retention.js --dry-run
  ```
- **Backup / restore**:
  ```sh
  sudo systemctl stop maia-work
  sudo bash /opt/maia-work/current/deploy/scripts/backup.sh /var/lib/maia-work /var/backups/maia-work-$(date +%Y%m%d).tar.gz
  sudo systemctl start maia-work
  # Verify restore into an empty directory:
  sudo bash /opt/maia-work/current/deploy/scripts/restore.sh /var/backups/maia-work-$(date +%Y%m%d).tar.gz /tmp/maia-work-restore-test
  ```
