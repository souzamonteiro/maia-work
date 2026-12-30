# Linux deployment / Maia Edge
Template only; no system or upstream changed. Use a dedicated non-root account. Install Node 24 at `/usr/bin/node` or edit the unit. Copy source (not `node_modules`), run `npm ci --omit=dev` in `/opt/maia-work`. Set ownership of code to `root`/read-only to service and create service state dir readable only by service. Set `/etc/maia-work.env` mode `0600`, replacing hostname and paths. Use systemd `StateDirectory` and bootstrap using explicit environment before starting.

Example as administrator, after confirming paths:
```sh
sudo useradd --system --home /var/lib/maia-work --shell /usr/sbin/nologin maia-work
sudo install -d -m 0700 -o maia-work -g maia-work /var/lib/maia-work
sudo install -m 0600 deploy/production.env.example /etc/maia-work.env
# Edit env, configure optional SCANNER_CMD (e.g. clamdscan --no-summary -), install TLS certs and test nginx config.
sudo -u maia-work env DB_PATH=/var/lib/maia-work/work.sqlite node server/migrate.js
sudo -u maia-work env DB_PATH=/var/lib/maia-work/work.sqlite node server/bootstrap.js "EcoSystem" "Admin" admin@example.com
sudo install -m 0644 deploy/systemd/maia-work.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now maia-work
```

Install nginx template after adapting host/cert and checking `nginx -t`, then reload. Confirm active service and `GET /api/health`, login, WSS, HTTPS secure cookie, and SSE streaming (Nginx should disable proxy buffering on `/api/integrations/chat/stream` — the app sends `X-Accel-Buffering: no`). Do not deploy sample domain as-is.

## Migrations and rollback
- Schema migrations run automatically via `PRAGMA user_version` (`server/migrations.js`) on startup or manually with `npm run migrate`.
- Always stop the service and create a verified backup with `deploy/scripts/backup.sh` before upgrading to a new schema version.
- Rollback procedure: stop `maia-work`, restore the pre-upgrade archive with `deploy/scripts/restore.sh` to a fresh directory, verify output (`Restore verified OK`), swap directories, and restart the prior application release.

## Scheduled retention cleanup
Organizations with `retention_days > 0` can run periodic cleanup via systemd timer or cron:
```sh
sudo -u maia-work env DB_PATH=/var/lib/maia-work/work.sqlite FILES_PATH=/var/lib/maia-work/files node server/retention.js --dry-run
sudo -u maia-work env DB_PATH=/var/lib/maia-work/work.sqlite FILES_PATH=/var/lib/maia-work/files node server/retention.js
```

## Maia Edge
Public VPS terminates TLS or forwards to company ingress. If VPS proxies to on-prem WireGuard IP, change `proxy_pass` to actual assigned private IP and service `HOST` to that interface; restrict firewall to authorized peer; never expose port on WAN. `PUBLIC_ORIGIN` remains exact public HTTPS origin. Preserve path, `Host`, `Origin`, WS `Upgrade`. Local availability without WAN needs local DNS and valid TLS endpoint, not simply WireGuard. No real network values assumed.

## Backup / restore
Stop service first during scheduled window; verify no writer. Run `deploy/scripts/backup.sh` with explicit data directory and new archive destination (checkpoints WAL and verifies `PRAGMA integrity_check` before archiving). Copy encrypted backup offsite. Restore to an empty separate directory first using `deploy/scripts/restore.sh` (verifies `PRAGMA integrity_check` and confirms every attachment row matches a file on disk), activate a test account, then perform planned cutover. Backups contain confidential messages and auth digests. Do not upload to unapproved storage.
