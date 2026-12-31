#!/usr/bin/env bash
set -euo pipefail

# VPS Nginx + Let's Encrypt installer for Maia Work (Maia Edge topology).
#   Browser -> VPS Nginx (:443 HTTPS/WSS/SSE) -> WireGuard VPN -> 10.77.0.2:3085
#
# Usage:
#   sudo bash deploy/install-vps.sh \
#     --domain work.maiaplatform.org \
#     --upstream 10.77.0.2:3085 \
#     --email admin@maiaplatform.org \
#     [--dry-run]

DOMAIN="work.maiaplatform.org"
UPSTREAM="10.77.0.2:3085"
EMAIL=""
DRY_RUN=0
FORCE=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --domain)
      [[ $# -ge 2 ]] || { echo "Missing value for --domain" >&2; exit 1; }
      DOMAIN="$2"; shift 2 ;;
    --upstream)
      [[ $# -ge 2 ]] || { echo "Missing value for --upstream" >&2; exit 1; }
      UPSTREAM="$2"; shift 2 ;;
    --email)
      [[ $# -ge 2 ]] || { echo "Missing value for --email" >&2; exit 1; }
      EMAIL="$2"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --force) FORCE=1; shift ;;
    *) echo "Unknown argument: $1" >&2; exit 1 ;;
  esac
done

HTTP_SNIPPET="/etc/nginx/conf.d/maia-work-edge.conf"
SITE_AVAIL="/etc/nginx/sites-available/${DOMAIN}.conf"
SITE_ENABLED="/etc/nginx/sites-enabled/${DOMAIN}.conf"
WEBROOT="/var/www/certbot"
CERT_DIR="/etc/letsencrypt/live/${DOMAIN}"
FULLCHAIN="${CERT_DIR}/fullchain.pem"
PRIVKEY="${CERT_DIR}/privkey.pem"

if [[ -f "${SITE_AVAIL}" ]] && ! grep -q '^# Managed by maia-work install-vps.sh' "${SITE_AVAIL}" && [[ "${FORCE}" -ne 1 ]]; then
  echo "ERROR: ${SITE_AVAIL} already exists and is not managed by maia-work." >&2
  echo "Refusing to overwrite another service's vhost. Check --domain or pass --force if intentional." >&2
  exit 1
fi

echo "Checking Maia Work backend health at http://${UPSTREAM}/api/health ..."
if [[ "${DRY_RUN}" -eq 0 ]]; then
  curl -fsS --max-time 5 "http://${UPSTREAM}/api/health" >/dev/null
  echo "Backend healthy."
else
  echo "[dry-run] Would check http://${UPSTREAM}/api/health"
fi

write_http_snippet() {
  cat > "${HTTP_SNIPPET}" <<'EOF'
# Shared http-context helpers for Maia Work (Maia Edge VPS gateway)
map $http_upgrade $maia_work_connection_upgrade {
    default upgrade;
    '' close;
}

# Per-client IP rate limit for one-time device activation codes
limit_req_zone $binary_remote_addr zone=maia_work_activate:10m rate=10r/m;
EOF
}

write_http_acme_vhost() {
  cat > "${SITE_AVAIL}" <<EOF
# Managed by maia-work install-vps.sh
server {
    listen 80;
    listen [::]:80;
    server_name ${DOMAIN};

    location /.well-known/acme-challenge/ {
        root ${WEBROOT};
    }

    location / {
        return 301 https://\$host\$request_uri;
    }
}
EOF
}

write_https_vhost() {
  cat > "${SITE_AVAIL}" <<EOF
# Managed by maia-work install-vps.sh
server {
    listen 80;
    listen [::]:80;
    server_name ${DOMAIN};

    location /.well-known/acme-challenge/ {
        root ${WEBROOT};
    }

    location / {
        return 301 https://\$host\$request_uri;
    }
}

server {
    listen 443 ssl;
    listen [::]:443 ssl;
    http2 on;
    server_name ${DOMAIN};

    ssl_certificate ${FULLCHAIN};
    ssl_certificate_key ${PRIVKEY};

    # Allow 10 MiB private attachments plus HTTP overhead
    client_max_body_size 11m;

    add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;

    # Rate-limited activation endpoint (per real client IP at the VPS edge)
    location = /api/activate {
        limit_req zone=maia_work_activate burst=10 nodelay;
        proxy_pass http://${UPSTREAM};
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
    }

    # Maia Chat SSE streaming (disable buffering so tokens arrive live)
    location = /api/integrations/chat/stream {
        proxy_pass http://${UPSTREAM};
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_set_header Connection "";
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 120s;
    }

    # WebSocket change hints & real-time events
    location = /ws {
        proxy_pass http://${UPSTREAM};
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection \$maia_work_connection_upgrade;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
        proxy_buffering off;
    }

    # PWA shell, REST API, and private attachment uploads/downloads
    location / {
        proxy_pass http://${UPSTREAM};
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_read_timeout 75s;
        proxy_send_timeout 75s;
        proxy_buffering off;
    }

    access_log /var/log/nginx/${DOMAIN}.access.log;
    error_log /var/log/nginx/${DOMAIN}.error.log;
}
EOF
}

if [[ "${DRY_RUN}" -eq 1 ]]; then
  echo "[dry-run] Would write ${HTTP_SNIPPET}"
  echo "[dry-run] Would configure ${SITE_AVAIL} -> http://${UPSTREAM}"
  echo "[dry-run] Would issue/verify TLS cert for ${DOMAIN} via certbot webroot (${WEBROOT})"
  exit 0
fi

if [[ "${EUID}" -ne 0 ]]; then
  echo "Run with sudo: sudo bash deploy/install-vps.sh ..." >&2
  exit 1
fi

mkdir -p "${WEBROOT}"
write_http_snippet

if [[ ! -f "${FULLCHAIN}" || ! -f "${PRIVKEY}" ]]; then
  echo "Issuing Let's Encrypt certificate for ${DOMAIN}..."
  write_http_acme_vhost
  ln -sfn "${SITE_AVAIL}" "${SITE_ENABLED}"
  nginx -t && systemctl reload nginx

  CERTBOT_ARGS=(certonly --webroot -w "${WEBROOT}" -d "${DOMAIN}" --non-interactive --agree-tos)
  if [[ -n "${EMAIL}" ]]; then
    CERTBOT_ARGS+=(--email "${EMAIL}")
  else
    CERTBOT_ARGS+=(--register-unsafely-without-email)
  fi
  certbot "${CERTBOT_ARGS[@]}"
fi

write_https_vhost
ln -sfn "${SITE_AVAIL}" "${SITE_ENABLED}"
nginx -t && systemctl reload nginx

echo "Verifying public HTTPS endpoint https://${DOMAIN}/api/health ..."
curl -fsS --max-time 10 "https://${DOMAIN}/api/health"
echo ""
echo "VPS Nginx + HTTPS configured for https://${DOMAIN}/ -> http://${UPSTREAM}"
