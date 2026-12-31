#!/usr/bin/env bash
set -euo pipefail

# On-premise / Maia Edge host installer for Maia Work.
# Runs behind the VPS Nginx gateway over WireGuard:
#   Browser -> VPS Nginx (work.maiaplatform.org:443) -> WireGuard -> 10.77.0.2:3085
#
# Usage:
#   sudo bash deploy/install.sh \
#     --domain work.maiaplatform.org \
#     --host 10.77.0.2 \
#     --port 3085 \
#     [--meet-url https://meet.maiaplatform.org/] \
#     [--remote-url https://remote.maiaplatform.org/] \
#     [--chat-url http://127.0.0.1:3000] \
#     [--node-bin /path/to/node24] \
#     [--dry-run]

DOMAIN="${DOMAIN:-work.maiaplatform.org}"
HOST="${HOST:-10.77.0.2}"
PORT="${PORT:-3085}"
SERVICE_USER="${SERVICE_USER:-maia}"
NODE_BIN="${NODE_BIN:-}"
MEET_URL="${MEET_URL:-}"
REMOTE_URL="${REMOTE_URL:-}"
CHAT_URL="${CHAT_URL:-}"
CHAT_MODEL="${CHAT_MODEL:-}"
DRY_RUN=0

INSTALL_ROOT="/opt/maia-work"
ETC_DIR="/etc/maia-work"
ENV_FILE="${ETC_DIR}/work.env"
DATA_DIR="/var/lib/maia-work"
SYSTEM_NODE_DIR="/usr/local/lib/maia-work-node"
SYSTEM_NODE_BIN="${SYSTEM_NODE_DIR}/node"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --domain)
      [[ $# -ge 2 ]] || { echo "Missing value for --domain" >&2; exit 1; }
      DOMAIN="$2"; shift 2 ;;
    --host)
      [[ $# -ge 2 ]] || { echo "Missing value for --host" >&2; exit 1; }
      HOST="$2"; shift 2 ;;
    --port)
      [[ $# -ge 2 ]] || { echo "Missing value for --port" >&2; exit 1; }
      PORT="$2"; shift 2 ;;
    --user)
      [[ $# -ge 2 ]] || { echo "Missing value for --user" >&2; exit 1; }
      SERVICE_USER="$2"; shift 2 ;;
    --node-bin)
      [[ $# -ge 2 ]] || { echo "Missing value for --node-bin" >&2; exit 1; }
      NODE_BIN="$2"; shift 2 ;;
    --meet-url)
      [[ $# -ge 2 ]] || { echo "Missing value for --meet-url" >&2; exit 1; }
      MEET_URL="$2"; shift 2 ;;
    --remote-url)
      [[ $# -ge 2 ]] || { echo "Missing value for --remote-url" >&2; exit 1; }
      REMOTE_URL="$2"; shift 2 ;;
    --chat-url)
      [[ $# -ge 2 ]] || { echo "Missing value for --chat-url" >&2; exit 1; }
      CHAT_URL="$2"; shift 2 ;;
    --chat-model)
      [[ $# -ge 2 ]] || { echo "Missing value for --chat-model" >&2; exit 1; }
      CHAT_MODEL="$2"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    *) echo "Unknown argument: $1" >&2; exit 1 ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
RELEASE_DIR="${INSTALL_ROOT}/releases/$(date +%Y%m%d%H%M%S)"
PUBLIC_ORIGIN="https://${DOMAIN}"

is_node24() {
  local bin="$1"
  [[ -x "$bin" ]] || return 1
  local major
  major="$("$bin" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  [[ "$major" == "24" ]]
}

detect_node24() {
  local candidates=()
  [[ -n "${NODE_BIN}" ]] && candidates+=("${NODE_BIN}")
  [[ -x "${SYSTEM_NODE_BIN}" ]] && candidates+=("${SYSTEM_NODE_BIN}")
  if command -v node >/dev/null 2>&1; then
    candidates+=("$(command -v node)")
  fi
  candidates+=("/usr/bin/node" "/usr/local/bin/node")
  # Also inspect nvm installations under SUDO_USER or /home/* when invoked via sudo
  if [[ -n "${SUDO_USER:-}" ]]; then
    while IFS= read -r p; do candidates+=("$p"); done < <(ls -1d "/home/${SUDO_USER}/.nvm/versions/node"/v24.*/bin/node 2>/dev/null | sort -Vr || true)
  fi
  while IFS= read -r p; do candidates+=("$p"); done < <(ls -1d /home/*/.nvm/versions/node/v24.*/bin/node 2>/dev/null | sort -Vr || true)

  for c in "${candidates[@]}"; do
    if is_node24 "$c"; then
      echo "$c"
      return 0
    fi
  done
  return 1
}

FOUND_NODE="$(detect_node24 || true)"
if [[ -z "${FOUND_NODE}" ]]; then
  echo "ERROR: Node.js 24 is required (node:sqlite). Pass --node-bin /path/to/node24." >&2
  exit 1
fi

NPM_BIN="$(dirname "${FOUND_NODE}")/npm"
if [[ ! -x "${NPM_BIN}" ]]; then
  NPM_BIN="$(command -v npm || true)"
fi
if [[ -z "${NPM_BIN}" || ! -x "${NPM_BIN}" ]]; then
  echo "ERROR: npm not found alongside Node 24 or on PATH." >&2
  exit 1
fi

EXEC_NODE="${FOUND_NODE}"
COPY_NODE_TO_SYSTEM=0
case "${FOUND_NODE}" in
  /home/*|/root/*)
    EXEC_NODE="${SYSTEM_NODE_BIN}"
    COPY_NODE_TO_SYSTEM=1
    ;;
esac

if [[ "${DRY_RUN}" -eq 1 ]]; then
  echo "[dry-run] Detected Node 24: ${FOUND_NODE} (service ExecStart: ${EXEC_NODE})"
  echo "[dry-run] Release dir: ${RELEASE_DIR} -> ${INSTALL_ROOT}/current"
  echo "[dry-run] Service user: ${SERVICE_USER}"
  echo "[dry-run] Data dir: ${DATA_DIR} (0700)"
  echo "[dry-run] Env file: ${ENV_FILE} (PUBLIC_ORIGIN=${PUBLIC_ORIGIN}, HOST=${HOST}, PORT=${PORT})"
  echo "[dry-run] Health check: http://${HOST}:${PORT}/api/health"
  exit 0
fi

if [[ "${EUID}" -ne 0 ]]; then
  echo "Run with sudo: sudo bash deploy/install.sh ..." >&2
  exit 1
fi

if ! id -u "${SERVICE_USER}" >/dev/null 2>&1; then
  useradd --system --no-create-home --shell /usr/sbin/nologin "${SERVICE_USER}"
fi

if [[ "${COPY_NODE_TO_SYSTEM}" -eq 1 ]]; then
  echo "Installing system-accessible Node 24 binary at ${SYSTEM_NODE_BIN} (for ProtectHome=true)..."
  install -d -m 0755 "${SYSTEM_NODE_DIR}"
  install -m 0755 -o root -g root "${FOUND_NODE}" "${SYSTEM_NODE_BIN}"
fi

install -d -m 0755 "${RELEASE_DIR}/server" "${RELEASE_DIR}/client"
install -d -m 0750 -o root -g "${SERVICE_USER}" "${ETC_DIR}"
install -d -m 0700 -o "${SERVICE_USER}" -g "${SERVICE_USER}" "${DATA_DIR}" "${DATA_DIR}/files"

cp -a "${REPO_ROOT}/server/." "${RELEASE_DIR}/server/"
cp -a "${REPO_ROOT}/client/." "${RELEASE_DIR}/client/"
cp "${REPO_ROOT}/package.json" "${REPO_ROOT}/package-lock.json" "${RELEASE_DIR}/"

PATH="$(dirname "${FOUND_NODE}"):${PATH}" "${NPM_BIN}" --prefix "${RELEASE_DIR}" ci --omit=dev --ignore-scripts

if [[ ! -f "${ENV_FILE}" ]]; then
  cat > "${ENV_FILE}" <<EOF
HOST=${HOST}
PORT=${PORT}
PUBLIC_ORIGIN=${PUBLIC_ORIGIN}
DEV_HTTP=0
DB_PATH=${DATA_DIR}/work.sqlite
FILES_PATH=${DATA_DIR}/files
DEFAULT_QUOTA_BYTES=1073741824
DEFAULT_MAX_USERS=250
DEFAULT_MAX_DEVICES_PER_USER=10
SCANNER_CMD=
SCANNER_TIMEOUT_MS=15000
SCANNER_FAIL_CLOSED=0
MEET_URL=${MEET_URL}
REMOTE_URL=${REMOTE_URL}
CHAT_URL=${CHAT_URL}
CHAT_MODEL=${CHAT_MODEL}
CHAT_TOKEN=
SMTP_HOST=
SMTP_PORT=587
SMTP_SECURE=0
SMTP_USER=
SMTP_PASS=
SMTP_FROM=
EOF
  echo "Created ${ENV_FILE}"
else
  echo "Preserving existing ${ENV_FILE}"
  update_env_key() {
    local k="$1" v="$2"
    [[ -n "$v" ]] || return 0
    if grep -q "^${k}=" "${ENV_FILE}"; then
      sed -i "s|^${k}=.*|${k}=${v}|" "${ENV_FILE}"
    else
      echo "${k}=${v}" >> "${ENV_FILE}"
    fi
  }
  update_env_key "MEET_URL" "${MEET_URL}"
  update_env_key "REMOTE_URL" "${REMOTE_URL}"
  update_env_key "CHAT_URL" "${CHAT_URL}"
  update_env_key "CHAT_MODEL" "${CHAT_MODEL}"
fi

chmod 0640 "${ENV_FILE}"
chown root:"${SERVICE_USER}" "${ENV_FILE}"

# Code stays read-only for the service account
chown -R root:"${SERVICE_USER}" "${RELEASE_DIR}"
chmod -R a+rX,go-w "${RELEASE_DIR}"
ln -sfn "${RELEASE_DIR}" "${INSTALL_ROOT}/current"

# Run versioned SQLite migrations under the service account before starting
sudo -u "${SERVICE_USER}" env DB_PATH="${DATA_DIR}/work.sqlite" "${EXEC_NODE}" "${INSTALL_ROOT}/current/server/migrate.js"

cat > /etc/systemd/system/maia-work.service <<EOF
[Unit]
Description=Maia Work internal communication server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${SERVICE_USER}
Group=${SERVICE_USER}
WorkingDirectory=${INSTALL_ROOT}/current
Environment=NODE_ENV=production
EnvironmentFile=${ENV_FILE}
ExecStart=${EXEC_NODE} ${INSTALL_ROOT}/current/server/index.js
Restart=on-failure
RestartSec=2
UMask=0077
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=${DATA_DIR}

[Install]
WantedBy=multi-user.target
EOF
chmod 0644 /etc/systemd/system/maia-work.service

systemctl daemon-reload
systemctl enable maia-work
systemctl restart maia-work

HEALTH_OK=0
for _ in $(seq 1 15); do
  if HEALTH_OUT="$(curl -fsS --max-time 2 "http://${HOST}:${PORT}/api/health" 2>/dev/null)"; then
    echo "${HEALTH_OUT}"
    HEALTH_OK=1
    break
  fi
  sleep 0.4
done

if [[ "${HEALTH_OK}" -ne 1 ]]; then
  echo "ERROR: Maia Work failed health check at http://${HOST}:${PORT}/api/health" >&2
  journalctl -u maia-work -n 25 --no-pager >&2 || true
  exit 1
fi
echo "Maia Work installed at ${RELEASE_DIR} and listening on http://${HOST}:${PORT}"
echo "Open https://${DOMAIN} in your browser to complete initial company setup (no CLI required)."
