import { createServer } from 'node:http';
import {
  readFileSync,
  mkdirSync,
  writeFileSync,
  unlinkSync,
  statSync,
  realpathSync,
  createReadStream
} from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { openDb, transaction, getSchemaVersion } from './db.js';
import { id, token, hash, hashPin, verifyPin, address, activateCode } from './identity.js';
import { inspectMagicBytes, scanAttachment, sha256Hex } from './media.js';
import {
  meetInvite,
  remoteInvite,
  normalizeRemoteAddress,
  validateServiceUrl,
  listMaiaModels,
  askMaia,
  streamMaia,
  assertRagDisabled
} from './integrations.js';
import { sendMail, isMailerConfigured } from './mailer.js';

const CLIENT_ROOT = fileURLToPath(new URL('../client/', import.meta.url));
const APP_VERSION = '0.5.0';
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const MAX_JSON_BYTES = 65_536;
const MAX_MESSAGE_CHARS = 8_000;
const SESSION_TTL_MS = 365 * 86_400_000;
const SESSION_MAX_AGE_SEC = 365 * 86_400;
const ACCESS_REQ_TTL_MS = 72 * 3_600_000;
const ACCESS_REQ_MAX_AGE_SEC = 72 * 3_600;
const REMOTE_REQUEST_TTL_MS = 15 * 60 * 1000;

const STATIC_MAP = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/theme.js': ['theme.js', 'text/javascript; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
  '/sw.js': ['sw.js', 'text/javascript; charset=utf-8'],
  '/icon.png': ['icon.png', 'image/png'],
  '/icon-192.png': ['icon-192.png', 'image/png'],
  '/icon-maskable.png': ['icon-maskable.png', 'image/png'],
  '/icon-maskable-192.png': ['icon-maskable-192.png', 'image/png'],
  '/apple-touch-icon.png': ['apple-touch-icon.png', 'image/png']
};

const MIME_BY_EXT = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
  txt: 'text/plain',
  csv: 'text/csv',
  md: 'text/markdown',
  json: 'application/json',
  rtf: 'application/rtf',
  ogg: 'audio/ogg',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  webm: 'video/webm',
  mp4: 'video/mp4',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odp: 'application/vnd.oasis.opendocument.presentation',
  zip: 'application/zip'
};

const ALLOWED_EXT_RE =
  /\.(pdf|png|jpe?g|webp|gif|avif|txt|csv|md|json|rtf|ogg|mp3|wav|m4a|webm|mp4|docx|xlsx|pptx|odt|ods|odp|zip)$/i;

const fail = (status, message, extra = {}) => {
  throw Object.assign(Error(message), { status, ...extra });
};

const str = (value, max = 200) => {
  if (typeof value !== 'string') fail(400, 'Campo inválido');
  const trimmed = value.trim();
  if (!trimmed.length || value.length > max) fail(400, 'Campo inválido');
  return trimmed;
};

const readRaw = async (req, max) => {
  let total = 0;
  const chunks = [];
  for await (const chunk of req) {
    total += chunk.length;
    if (total > max) fail(413, 'Conteúdo muito grande');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
};

const readJson = async (req) => {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) {
    fail(415, 'JSON obrigatório');
  }
  try {
    const raw = await readRaw(req, MAX_JSON_BYTES);
    const parsed = JSON.parse(raw.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      fail(400, 'JSON inválido');
    }
    return parsed;
  } catch (e) {
    if (e.status) throw e;
    fail(400, 'JSON inválido');
  }
};

const readSessionCookie = (req) =>
  String(req.headers.cookie || '').match(/(?:^|;\s*)maia_session=([A-Za-z0-9_-]{43})(?:;|$)/)?.[1];

const readPendingReqCookie = (req) =>
  String(req.headers.cookie || '').match(/(?:^|;\s*)maia_pending_req=([A-Za-z0-9_-]{43})(?:;|$)/)?.[1];

const escapeLike = (term) => term.replace(/[\\%_]/g, (ch) => '\\' + ch);

const escapeCsvField = (value) => {
  let s = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  if (/[",\r\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
};

export function createApp(env = process.env) {
  const startedAt = Date.now();
  const db = openDb(env.DB_PATH || 'data/work.sqlite');
  const files = resolve(env.FILES_PATH || 'data/files');
  mkdirSync(files, { recursive: true, mode: 0o700 });

  const origin = new URL(env.PUBLIC_ORIGIN || 'http://127.0.0.1:3085').origin;
  if (
    !origin.startsWith('https://') &&
    !(env.DEV_HTTP === '1' && ['127.0.0.1', 'localhost'].includes(new URL(origin).hostname))
  ) {
    throw Error('HTTPS required (DEV_HTTP=1 for loopback only)');
  }
  const secureCookie = origin.startsWith('https://') ? '; Secure' : '';

  const rateLimitActivate = Math.max(1, Number(env.RATE_LIMIT_ACTIVATE) || 30);
  const rateLimitUser = Math.max(1, Number(env.RATE_LIMIT_USER) || 180);
  const rateLimitPin = Math.max(1, Number(env.RATE_LIMIT_PIN) || 10);
  const callRingMs = Math.max(500, Number(env.CALL_RING_MS) || 45_000);

  const peers = new Map();
  const limits = new Map();
  const aiBusy = new Set();
  const lastSeenMemo = new Map();
  const callTimers = new Map();
  let closing = false;

  const get = (q, ...a) => db.prepare(q).get(...a);
  const all = (q, ...a) => db.prepare(q).all(...a);
  const run = (q, ...a) => db.prepare(q).run(...a);

  const auth = (req) => {
    const t = readSessionCookie(req);
    if (!t) return null;
    const row = get(
      `SELECT u.*, d.id AS device_id, d.expires AS device_expires, d.locked_at AS device_locked_at, d.pin_hash AS device_pin_hash
       FROM devices d
       JOIN users u ON u.id = d.user_id
       WHERE d.hash = ? AND d.revoked IS NULL AND d.expires > ? AND u.active = 1`,
      hash(t),
      Date.now()
    );
    if (row) {
      const now = Date.now();
      const prev = lastSeenMemo.get(row.device_id) || 0;
      if (now - prev > 60_000) {
        lastSeenMemo.set(row.device_id, now);
        // Sliding renewal keeps active authorized devices signed in until explicitly revoked
        const nextExpires =
          row.device_expires - now < SESSION_TTL_MS / 2 ? now + SESSION_TTL_MS : row.device_expires;
        run(
          'UPDATE devices SET last_seen = ?, expires = ? WHERE id = ?',
          now,
          nextExpires,
          row.device_id
        );
      }
    }
    return row || null;
  };

  const must = (req, { allowLocked = false } = {}) => {
    const u = auth(req);
    if (!u) fail(401, 'Ative o dispositivo');
    if (!allowLocked && u.device_locked_at) {
      fail(423, 'Dispositivo bloqueado. Desbloqueie para continuar.');
    }
    return u;
  };

  const requireAdmin = (u) => {
    if (u.role !== 'admin') fail(403, 'Administrador necessário');
  };

  const getMember = (u, cid) =>
    get(
      `SELECT c.*, m.role AS member_role, m.last_read, m.last_delivered
       FROM conversations c
       JOIN members m ON m.conversation_id = c.id
       WHERE c.id = ? AND c.org_id = ? AND m.user_id = ?`,
      cid,
      u.org_id,
      u.id
    ) || fail(404, 'Conversa não encontrada');

  const audit = (orgId, actorId, event, target) =>
    run(
      'INSERT INTO audit(org_id, actor_id, event, target, created) VALUES(?,?,?,?,?)',
      orgId,
      actorId,
      event,
      target,
      Date.now()
    );

  const memberIds = (cid) =>
    all('SELECT user_id FROM members WHERE conversation_id = ?', cid).map((x) => x.user_id);

  const orgUserIds = (orgId) =>
    all('SELECT id FROM users WHERE org_id = ? AND active = 1', orgId).map((x) => x.id);

  const orgAdminIds = (orgId) =>
    all("SELECT id FROM users WHERE org_id = ? AND active = 1 AND role = 'admin'", orgId).map(
      (x) => x.id
    );

  const pendingRequestCount = (orgId) =>
    get(
      "SELECT count(*) AS n FROM access_requests WHERE org_id = ? AND status = 'pending' AND expires > ?",
      orgId,
      Date.now()
    )?.n || 0;

  const notifyAdminsPending = (orgId) =>
    broadcast(orgAdminIds(orgId), {
      type: 'admin.pending_requests',
      count: pendingRequestCount(orgId)
    });

  const broadcast = (uids, event) => {
    const uidSet = new Set(uids);
    const payload = JSON.stringify(event);
    for (const [ws, p] of peers) {
      if (!uidSet.has(p.user.id)) continue;
      const current = auth(p.req);
      if (!current || current.device_locked_at) continue;
      if (ws.readyState === WebSocket.OPEN) {
        if (ws.bufferedAmount > 1024 * 1024) {
          ws.terminate();
        } else {
          ws.send(payload);
        }
      }
    }
  };

  const closeDeviceSockets = (deviceId) => {
    for (const [ws, p] of peers) {
      if (p.user.device_id === deviceId) ws.close(1008);
    }
  };

  const closeUserSockets = (userId) => {
    for (const [ws, p] of peers) {
      if (p.user.id === userId) ws.close(1008);
    }
  };

  const notifyChange = (cid, extraUids = []) =>
    broadcast([...new Set([...memberIds(cid), ...extraUids])], {
      type: 'changed',
      conversation: cid
    });

  const limit = (key, max, windowMs = 60_000) => {
    const now = Date.now();
    let entry = limits.get(key);
    if (!entry || entry.until < now) {
      entry = { n: 0, until: now + windowMs };
      limits.set(key, entry);
    }
    if (++entry.n > max) {
      const retryAfter = Math.max(1, Math.ceil((entry.until - now) / 1000));
      fail(429, 'Tente novamente em instantes', { retryAfter });
    }
  };

  const rateTimer = setInterval(() => {
    if (closing) return;
    const now = Date.now();
    for (const [k, v] of limits) {
      if (v.until < now) limits.delete(k);
    }
    for (const [ws, p] of peers) {
      const current = auth(p.req);
      if (!current || current.device_locked_at || !p.alive) {
        ws.terminate();
      } else {
        p.alive = false;
        ws.ping();
      }
    }
  }, 30_000);
  rateTimer.unref();

  const insertMessage = (
    u,
    cid,
    body,
    clientId,
    { kind = 'text', attachment = null, replyToId = null } = {}
  ) =>
    transaction(db, () => {
      const previous = get(
        'SELECT * FROM messages WHERE sender_id = ? AND client_id = ?',
        u.id,
        clientId
      );
      if (previous) {
        if (previous.conversation_id !== cid) fail(409, 'Identificador repetido');
        return { message: previous, created: false };
      }
      if (replyToId) {
        const target = get(
          'SELECT id FROM messages WHERE id = ? AND conversation_id = ?',
          replyToId,
          cid
        );
        if (!target) fail(404, 'Mensagem referenciada não encontrada');
      }
      const mid = id();
      const now = Date.now();
      run(
        'INSERT INTO messages(id, conversation_id, sender_id, client_id, body, created, kind, reply_to_id) VALUES(?,?,?,?,?,?,?,?)',
        mid,
        cid,
        u.id,
        clientId,
        body,
        now,
        kind,
        replyToId
      );
      if (attachment) {
        run(
          'INSERT INTO attachments(id, message_id, name, size, mime, scan_status, sha256, duration_ms) VALUES(?,?,?,?,?,?,?,?)',
          attachment.id,
          mid,
          attachment.name,
          attachment.size,
          attachment.mime,
          attachment.scanStatus || 'clean',
          attachment.sha256 || '',
          attachment.durationMs ?? null
        );
      }
      return { message: get('SELECT * FROM messages WHERE id = ?', mid), created: true };
    });

  const insertSystemMessage = (u, cid, body) =>
    insertMessage(u, cid, body, 'sys:' + id(), { kind: 'system' }).message;

  const getCallWithMeta = (callId) =>
    get(
      `SELECT cl.*, u.name AS caller_name, c.type AS conversation_type, c.title AS conversation_title
       FROM calls cl
       JOIN users u ON u.id = cl.caller_id
       JOIN conversations c ON c.id = cl.conversation_id
       WHERE cl.id = ?`,
      callId
    );

  const clearCallTimer = (callId) => {
    const t = callTimers.get(callId);
    if (t) {
      clearTimeout(t);
      callTimers.delete(callId);
    }
  };

  const expireStaleCalls = () => {
    const cutoff = Date.now() - callRingMs;
    const stale = all("SELECT id, conversation_id FROM calls WHERE status = 'ringing' AND created < ?", cutoff);
    for (const s of stale) {
      clearCallTimer(s.id);
      run("UPDATE calls SET status = 'missed', ended_at = ? WHERE id = ? AND status = 'ringing'", Date.now(), s.id);
    }
  };

  const getOrgQuotas = (orgId) => {
    const defaultQuota = Math.max(1024, Number(env.DEFAULT_QUOTA_BYTES) || 1073741824);
    const defaultMaxUsers = Math.max(2, Number(env.DEFAULT_MAX_USERS) || 250);
    const defaultMaxDevices = Math.max(1, Number(env.DEFAULT_MAX_DEVICES_PER_USER) || 10);
    const defaultAllowZip = env.ALLOW_ZIP_UPLOADS === '0' ? 0 : 1;
    const org = get(
      `SELECT o.id, o.name,
              COALESCE(s.quota_bytes, ?) AS quota_bytes,
              COALESCE(s.max_users, ?) AS max_users,
              COALESCE(s.max_devices_per_user, ?) AS max_devices_per_user,
              COALESCE(s.retention_days, 0) AS retention_days,
              COALESCE(s.allow_zip_uploads, ?) AS allow_zip_uploads
       FROM organizations o
       LEFT JOIN org_settings s ON s.org_id = o.id
       WHERE o.id = ?`,
      defaultQuota,
      defaultMaxUsers,
      defaultMaxDevices,
      defaultAllowZip,
      orgId
    );
    const usedBytes =
      get(
        `SELECT COALESCE(SUM(a.size), 0) AS bytes
         FROM attachments a
         JOIN messages m ON m.id = a.message_id
         JOIN conversations c ON c.id = m.conversation_id
         WHERE c.org_id = ?`,
        orgId
      )?.bytes || 0;
    const activeUsers =
      get('SELECT count(*) AS n FROM users WHERE org_id = ? AND active = 1 AND is_bot = 0', orgId)?.n || 0;
    const totalMessages =
      get(
        `SELECT count(*) AS n
         FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
         WHERE c.org_id = ?`,
        orgId
      )?.n || 0;
    const totalAttachments =
      get(
        `SELECT count(*) AS n
         FROM attachments a
         JOIN messages m ON m.id = a.message_id
         JOIN conversations c ON c.id = m.conversation_id
         WHERE c.org_id = ?`,
        orgId
      )?.n || 0;
    return {
      used_bytes: Number(usedBytes),
      quota_bytes: Number(org.quota_bytes),
      active_users: Number(activeUsers),
      max_users: Number(org.max_users),
      max_devices_per_user: Number(org.max_devices_per_user),
      retention_days: Number(org.retention_days),
      allow_zip_uploads: Boolean(org.allow_zip_uploads),
      total_messages: Number(totalMessages),
      total_attachments: Number(totalAttachments)
    };
  };

  const getOrgProfile = (orgId) => {
    const row = get(
      `SELECT o.id, o.name,
              COALESCE(s.cnpj, '') AS cnpj,
              COALESCE(s.email, '') AS email,
              COALESCE(s.phone, '') AS phone,
              COALESCE(s.website, '') AS website,
              COALESCE(s.address_line, '') AS address_line,
              COALESCE(s.description, '') AS description
       FROM organizations o
       LEFT JOIN org_settings s ON s.org_id = o.id
       WHERE o.id = ?`,
      orgId
    );
    return row || null;
  };

  const getOrgIntegrations = (orgId) => {
    const row = get(
      'SELECT meet_url, remote_url, chat_url, chat_model, chat_token FROM org_settings WHERE org_id = ?',
      orgId
    );
    const MEET_URL = (row?.meet_url || env.MEET_URL || '').trim();
    const REMOTE_URL = (row?.remote_url || env.REMOTE_URL || '').trim();
    const CHAT_URL = (row?.chat_url || env.CHAT_URL || '').trim();
    const CHAT_MODEL = (row?.chat_model || env.CHAT_MODEL || '').trim();
    const CHAT_TOKEN = (row?.chat_token || env.CHAT_TOKEN || '').trim();
    return {
      MEET_URL,
      REMOTE_URL,
      CHAT_URL,
      CHAT_MODEL,
      CHAT_TOKEN,
      has_chat_token: Boolean(CHAT_TOKEN),
      meet_enabled: Boolean(MEET_URL),
      remote_enabled: Boolean(REMOTE_URL),
      chat_enabled: Boolean(CHAT_URL)
    };
  };

  const computeMeetFrameSrc = () => {
    const origins = new Set();
    const tryAdd = (val) => {
      if (!val) return;
      try {
        const u = new URL(val);
        if (u.protocol === 'https:' || (env.DEV_HTTP === '1' && u.protocol === 'http:')) {
          origins.add(u.origin);
        }
      } catch {
        // Ignore invalid URL
      }
    };
    tryAdd(env.MEET_URL);
    for (const r of all("SELECT meet_url FROM org_settings WHERE meet_url <> ''")) {
      tryAdd(r.meet_url);
    }
    return origins.size ? `'self' ${[...origins].join(' ')}` : "'none'";
  };

  let meetFrameSrc = computeMeetFrameSrc();

  const ensureAssistantBot = (orgId) => {
    let bot = get('SELECT * FROM users WHERE org_id = ? AND is_bot = 1 LIMIT 1', orgId);
    if (!bot) {
      const botId = id();
      run(
        "INSERT INTO users(id, org_id, address, name, email, phone, department, role, active, is_bot) VALUES(?,?,?,?,?,'','Assistente IA','member',1,1)",
        botId,
        orgId,
        address(db),
        'Maia IA',
        'maia-ia@assistant.local'
      );
      bot = get('SELECT * FROM users WHERE id = ?', botId);
    }
    return bot;
  };

  const ensureAssistantConversation = (u) => {
    const bot = ensureAssistantBot(u.org_id);
    const directKey = [u.id, bot.id].sort().join(':');
    const existing = get('SELECT id FROM conversations WHERE direct_key = ?', directKey);
    if (existing) return { id: existing.id, bot };
    const newId = transaction(db, () => {
      const again = get('SELECT id FROM conversations WHERE direct_key = ?', directKey);
      if (again) return again.id;
      const cid = id();
      const now = Date.now();
      run(
        'INSERT INTO conversations(id, org_id, type, title, direct_key) VALUES(?,?,?,?,?)',
        cid,
        u.org_id,
        'direct',
        '',
        directKey
      );
      run("INSERT INTO members(conversation_id, user_id, role, joined_at) VALUES(?,?,'member',?)", cid, u.id, now);
      run("INSERT INTO members(conversation_id, user_id, role, joined_at) VALUES(?,?,'member',?)", cid, bot.id, now);
      return cid;
    });
    return { id: newId, bot };
  };

  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false });

  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader(
      'Content-Security-Policy',
      `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob:; media-src 'self' blob:; frame-src ${meetFrameSrc}; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`
    );

    const out = (data, status = 200, extraHeaders = {}) => {
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        ...extraHeaders
      });
      res.end(JSON.stringify(data));
    };

    try {
      const url = new URL(req.url, origin);
      const p = url.pathname;
      const m = req.method;

      if (m === 'GET' && p === '/api/health') {
        return out({
          status: 'ok',
          version: APP_VERSION,
          uptime_ms: Date.now() - startedAt,
          schema_version: getSchemaVersion(db),
          ws_peers: peers.size
        });
      }

      if (!p.startsWith('/api/')) {
        if (m !== 'GET') fail(405, 'Método inválido');
        const entry = STATIC_MAP[p];
        if (!entry) fail(404, 'Não encontrado');
        res.writeHead(200, { 'Content-Type': entry[1] });
        return res.end(readFileSync(join(CLIENT_ROOT, entry[0])));
      }

      if (!['GET', 'HEAD'].includes(m) && req.headers.origin !== origin) {
        fail(403, 'Origem inválida');
      }

      // First-run status (public, minimal non-sensitive metadata)
      if (m === 'GET' && p === '/api/setup/status') {
        const userCount = get('SELECT count(*) AS n FROM users').n;
        const firstOrg = userCount > 0 ? get('SELECT name FROM organizations LIMIT 1') : null;
        return out({
          initialized: userCount > 0,
          organization: firstOrg?.name || null,
          mailer_configured: isMailerConfigured(env)
        });
      }

      // One-time web setup (atomic: permanently closes with 409 once first admin exists)
      if (m === 'POST' && p === '/api/setup') {
        limit('setup:' + req.socket.remoteAddress, 10);
        const b = await readJson(req);
        const orgName = str(b.organization, 120);
        const name = str(b.name, 120);
        const email = str(b.email, 160).toLowerCase();
        if (!/^[^ @]+@[^ @]+\.[^ @]+$/.test(email)) fail(400, 'E-mail inválido');
        const phone = String(b.phone || '').trim().slice(0, 40);
        const label = str(b.label || 'Navegador do Administrador', 80);

        const defaultQuota = Math.max(1024, Number(env.DEFAULT_QUOTA_BYTES) || 1073741824);
        const defaultMaxUsers = Math.max(2, Number(env.DEFAULT_MAX_USERS) || 250);
        const defaultMaxDevices = Math.max(1, Number(env.DEFAULT_MAX_DEVICES_PER_USER) || 10);

        const setupResult = transaction(db, () => {
          if (get('SELECT count(*) AS n FROM users').n > 0) {
            fail(409, 'Empresa já configurada. Solicite acesso ao administrador.');
          }
          const now = Date.now();
          const orgId = id();
          const uid = id();
          const did = id();
          const workAddr = address(db);
          const sessionToken = token();
          run('INSERT INTO organizations(id, name) VALUES(?,?)', orgId, orgName);
          run(
            'INSERT INTO org_settings(org_id, quota_bytes, max_users, max_devices_per_user) VALUES(?,?,?,?)',
            orgId,
            defaultQuota,
            defaultMaxUsers,
            defaultMaxDevices
          );
          run(
            'INSERT INTO users(id, org_id, address, name, email, phone, department, role) VALUES(?,?,?,?,?,?,?,?)',
            uid,
            orgId,
            workAddr,
            name,
            email,
            phone,
            String(b.department || 'Administração').trim().slice(0, 100),
            'admin'
          );
          run(
            'INSERT INTO devices(id, user_id, label, hash, created, expires, last_seen) VALUES(?,?,?,?,?,?,?)',
            did,
            uid,
            label,
            hash(sessionToken),
            now,
            now + SESSION_TTL_MS,
            now
          );
          audit(orgId, uid, 'org.initialized', orgName);
          return { sessionToken, workAddr };
        });

        res.setHeader(
          'Set-Cookie',
          `maia_session=${setupResult.sessionToken}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MAX_AGE_SEC}${secureCookie}`
        );
        return out({ ok: true, organization: orgName, address: setupResult.workAddr }, 201);
      }

      // Self-service employee access request (no manual activation code needed)
      if (m === 'POST' && p === '/api/access-requests') {
        limit('access_req:' + req.socket.remoteAddress, 15);
        const b = await readJson(req);
        const name = str(b.name, 120);
        const email = str(b.email, 160).toLowerCase();
        if (!/^[^ @]+@[^ @]+\.[^ @]+$/.test(email)) fail(400, 'E-mail inválido');
        const phone = str(b.phone, 40);
        const department = String(b.department || '').trim().slice(0, 100);
        const label = str(b.label || 'Navegador', 80);

        const org = get(
          "SELECT o.id FROM organizations o JOIN users u ON u.org_id = o.id WHERE u.active = 1 AND u.role = 'admin' LIMIT 1"
        );
        if (!org) fail(409, 'Empresa ainda não configurada. Conclua a configuração inicial.');

        const created = transaction(db, () => {
          const now = Date.now();
          run("DELETE FROM access_requests WHERE status = 'pending' AND expires <= ?", now);
          const pendingCount = get(
            "SELECT count(*) AS n FROM access_requests WHERE org_id = ? AND status = 'pending'",
            org.id
          ).n;
          if (pendingCount >= 50) {
            fail(429, 'Muitas solicitações pendentes. Aguarde o administrador revisar a fila.');
          }
          const reqId = id();
          const reqSecret = token();
          const expires = now + ACCESS_REQ_TTL_MS;
          run(
            "INSERT INTO access_requests(id, org_id, name, email, phone, department, device_label, request_hash, status, created, expires) VALUES(?,?,?,?,?,?,?,?,'pending',?,?)",
            reqId,
            org.id,
            name,
            email,
            phone,
            department,
            label,
            hash(reqSecret),
            now,
            expires
          );
          audit(org.id, 'self-register', 'access_request.created', `${reqId}:${email}`);
          return { reqId, reqSecret, expires };
        });

        notifyAdminsPending(org.id);
        res.setHeader(
          'Set-Cookie',
          `maia_pending_req=${created.reqSecret}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${ACCESS_REQ_MAX_AGE_SEC}${secureCookie}`
        );
        return out({ id: created.reqId, status: 'pending', expires: created.expires }, 201);
      }

      if (m === 'GET' && p === '/api/access-requests/status') {
        const secret = readPendingReqCookie(req);
        if (!secret) return out({ status: 'none' });
        const row = get(
          'SELECT id, name, email, phone, department, device_label, status, created, expires FROM access_requests WHERE request_hash = ? AND expires > ?',
          hash(secret),
          Date.now()
        );
        if (!row) return out({ status: 'none' });
        return out(row);
      }

      if (m === 'POST' && p === '/api/access-requests/cancel') {
        const secret = readPendingReqCookie(req);
        if (secret) {
          const row = get('SELECT id, org_id, status FROM access_requests WHERE request_hash = ?', hash(secret));
          if (row && ['pending', 'rejected'].includes(row.status)) {
            run('DELETE FROM access_requests WHERE id = ?', row.id);
            notifyAdminsPending(row.org_id);
          }
        }
        res.setHeader(
          'Set-Cookie',
          `maia_pending_req=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secureCookie}`
        );
        return out({ ok: true });
      }

      if (m === 'POST' && p === '/api/access-requests/claim') {
        limit('claim:' + req.socket.remoteAddress, 30);
        const secret = readPendingReqCookie(req);
        if (!secret) fail(401, 'Nenhuma solicitação pendente neste navegador');
        const sessionToken = transaction(db, () => {
          const now = Date.now();
          const defaultMaxDevices = Math.max(1, Number(env.DEFAULT_MAX_DEVICES_PER_USER) || 10);
          const rr = get(
            `SELECT r.*, u.active,
                    COALESCE(s.max_devices_per_user, ?) AS max_devices_per_user
             FROM access_requests r
             JOIN users u ON u.id = r.approved_user_id
             LEFT JOIN org_settings s ON s.org_id = r.org_id
             WHERE r.request_hash = ? AND r.status = 'approved' AND r.expires > ?`,
            defaultMaxDevices,
            hash(secret),
            now
          );
          if (!rr || !rr.active) fail(401, 'Solicitação ainda não aprovada ou expirada');

          const activeDevices = get(
            'SELECT count(*) AS n FROM devices WHERE user_id = ? AND revoked IS NULL AND expires > ?',
            rr.approved_user_id,
            now
          ).n;
          if (activeDevices >= rr.max_devices_per_user) {
            fail(403, 'Limite de dispositivos ativos atingido. Peça ao administrador ou revogue um dispositivo.');
          }

          run("UPDATE access_requests SET status = 'claimed' WHERE id = ?", rr.id);
          const t = token();
          const did = id();
          run(
            'INSERT INTO devices(id, user_id, label, hash, created, expires, last_seen) VALUES(?,?,?,?,?,?,?)',
            did,
            rr.approved_user_id,
            rr.device_label || 'Navegador',
            hash(t),
            now,
            now + SESSION_TTL_MS,
            now
          );
          audit(rr.org_id, rr.approved_user_id, 'access_request.claimed', did);
          return t;
        });

        res.setHeader('Set-Cookie', [
          `maia_session=${sessionToken}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MAX_AGE_SEC}${secureCookie}`,
          `maia_pending_req=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secureCookie}`
        ]);
        return out({ ok: true });
      }

      // Device activation (unauthenticated, rate-limited by remote address)
      if (m === 'POST' && p === '/api/activate') {
        limit('activate:' + req.socket.remoteAddress, rateLimitActivate);
        const b = await readJson(req);
        const code = str(b.code, 80);
        const label = str(b.label || 'Navegador', 80);
        const sessionToken = transaction(db, () => {
          const now = Date.now();
          const defaultMaxDevices = Math.max(1, Number(env.DEFAULT_MAX_DEVICES_PER_USER) || 10);
          const a = get(
            `SELECT a.*, u.active, u.org_id,
                    COALESCE(s.max_devices_per_user, ?) AS max_devices_per_user
             FROM activations a
             JOIN users u ON u.id = a.user_id
             LEFT JOIN org_settings s ON s.org_id = u.org_id
             WHERE a.hash = ? AND a.expires > ?`,
            defaultMaxDevices,
            hash(code),
            now
          );
          if (!a || !a.active) fail(401, 'Código inválido ou expirado');

          const activeDevices = get(
            'SELECT count(*) AS n FROM devices WHERE user_id = ? AND revoked IS NULL AND expires > ?',
            a.user_id,
            now
          ).n;
          if (activeDevices >= a.max_devices_per_user) {
            fail(
              403,
              'Limite de dispositivos ativos atingido. Revogue um dispositivo antes de ativar outro.'
            );
          }

          run('DELETE FROM activations WHERE hash = ?', hash(code));
          const t = token();
          const did = id();
          run(
            'INSERT INTO devices(id, user_id, label, hash, created, expires, last_seen) VALUES(?,?,?,?,?,?,?)',
            did,
            a.user_id,
            label,
            hash(t),
            now,
            now + SESSION_TTL_MS,
            now
          );
          audit(a.org_id, a.user_id, 'device.activated', did);
          return t;
        });
        res.setHeader(
          'Set-Cookie',
          'maia_session=' +
            sessionToken +
            `; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MAX_AGE_SEC}` +
            secureCookie
        );
        return out({ ok: true });
      }

      // Routes permitted even while device is screen-locked
      if (m === 'GET' && p === '/api/me') {
        const u = must(req, { allowLocked: true });
        limit('user:' + u.id, rateLimitUser);
        const org = getOrgProfile(u.org_id);
        const cfg = getOrgIntegrations(u.org_id);
        const quotas = getOrgQuotas(u.org_id);
        return out({
          id: u.id,
          device_id: u.device_id,
          name: u.name,
          address: u.address,
          role: u.role,
          department: u.department,
          organization: org.name,
          organization_profile: org,
          locked: Boolean(u.device_locked_at),
          has_pin: Boolean(u.device_pin_hash),
          pending_access_requests: u.role === 'admin' ? pendingRequestCount(u.org_id) : 0,
          limits: {
            max_upload_bytes: MAX_UPLOAD_BYTES,
            allow_zip_uploads: Boolean(quotas.allow_zip_uploads)
          },
          integrations: {
            meet: cfg.meet_enabled,
            meet_url: cfg.meet_enabled ? cfg.MEET_URL : null,
            remote: cfg.remote_enabled,
            remote_url: cfg.remote_enabled ? cfg.REMOTE_URL : null,
            chat: cfg.chat_enabled,
            chat_stream: cfg.chat_enabled,
            chat_model: cfg.chat_enabled ? cfg.CHAT_MODEL : null,
            rag: false
          }
        });
      }

      if (m === 'POST' && p === '/api/logout') {
        const u = must(req, { allowLocked: true });
        run('UPDATE devices SET revoked = ? WHERE id = ?', Date.now(), u.device_id);
        audit(u.org_id, u.id, 'device.logout', u.device_id);
        closeDeviceSockets(u.device_id);
        res.setHeader(
          'Set-Cookie',
          'maia_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0' + secureCookie
        );
        return out({ ok: true });
      }

      if (m === 'POST' && p === '/api/device/unlock') {
        const u = must(req, { allowLocked: true });
        limit('pin:' + u.device_id, rateLimitPin);
        const b = await readJson(req);
        if (!u.device_locked_at) return out({ ok: true, locked: false });
        if (u.device_pin_hash) {
          const pin = str(b.pin, 32);
          if (!verifyPin(pin, u.device_pin_hash)) {
            audit(u.org_id, u.id, 'device.unlock_failed', u.device_id);
            fail(401, 'PIN incorreto');
          }
        }
        run('UPDATE devices SET locked_at = NULL WHERE id = ?', u.device_id);
        audit(u.org_id, u.id, 'device.unlocked', u.device_id);
        return out({ ok: true, locked: false });
      }

      // All remaining endpoints require an active, unlocked device session
      const u = must(req);
      limit('user:' + u.id, rateLimitUser);

      // Device session token rotation (invalidates previous cookie immediately)
      if (m === 'POST' && p === '/api/device/rotate') {
        const newTok = token();
        const now = Date.now();
        run(
          'UPDATE devices SET hash = ?, expires = ?, last_seen = ? WHERE id = ? AND user_id = ?',
          hash(newTok),
          now + SESSION_TTL_MS,
          now,
          u.device_id,
          u.id
        );
        audit(u.org_id, u.id, 'device.rotated', u.device_id);
        closeDeviceSockets(u.device_id);
        res.setHeader(
          'Set-Cookie',
          'maia_session=' +
            newTok +
            `; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MAX_AGE_SEC}` +
            secureCookie
        );
        return out({ ok: true });
      }

      // Shared-PC screen lock management
      if (m === 'POST' && p === '/api/device/pin') {
        const b = await readJson(req);
        if (b.pin === null || b.pin === '') {
          if (u.device_pin_hash) {
            const currentPin = str(b.current_pin, 32);
            if (!verifyPin(currentPin, u.device_pin_hash)) fail(401, 'PIN atual incorreto');
          }
          run('UPDATE devices SET pin_hash = NULL WHERE id = ?', u.device_id);
          audit(u.org_id, u.id, 'device.pin_cleared', u.device_id);
          return out({ ok: true, has_pin: false });
        }
        const pin = str(b.pin, 32);
        if (pin.length < 4 || pin.length > 12) {
          fail(400, 'PIN deve ter entre 4 e 12 caracteres');
        }
        if (u.device_pin_hash) {
          const currentPin = str(b.current_pin, 32);
          if (!verifyPin(currentPin, u.device_pin_hash)) fail(401, 'PIN atual incorreto');
        }
        run('UPDATE devices SET pin_hash = ? WHERE id = ?', hashPin(pin), u.device_id);
        audit(u.org_id, u.id, 'device.pin_set', u.device_id);
        return out({ ok: true, has_pin: true });
      }

      if (m === 'POST' && p === '/api/device/lock') {
        const now = Date.now();
        run('UPDATE devices SET locked_at = ? WHERE id = ?', now, u.device_id);
        audit(u.org_id, u.id, 'device.locked', u.device_id);
        closeDeviceSockets(u.device_id);
        return out({ ok: true, locked: true });
      }

      // Company profile (read for members, edit for admins) & org-level integrations
      if (m === 'GET' && p === '/api/org') {
        return out(getOrgProfile(u.org_id));
      }

      if (m === 'PATCH' && p === '/api/admin/org') {
        requireAdmin(u);
        const b = await readJson(req);
        const current = getOrgProfile(u.org_id);
        const name = b.name !== undefined ? str(b.name, 120) : current.name;
        const cnpj = b.cnpj !== undefined ? String(b.cnpj || '').trim().slice(0, 32) : current.cnpj;
        const email = b.email !== undefined ? String(b.email || '').trim().toLowerCase().slice(0, 160) : current.email;
        if (email && !/^[^ @]+@[^ @]+\.[^ @]+$/.test(email)) fail(400, 'E-mail institucional inválido');
        const phone = b.phone !== undefined ? String(b.phone || '').trim().slice(0, 40) : current.phone;
        const website = b.website !== undefined ? String(b.website || '').trim().slice(0, 200) : current.website;
        if (website) validateServiceUrl(website);
        const addressLine =
          b.address_line !== undefined
            ? String(b.address_line || '').trim().slice(0, 240)
            : current.address_line;
        const description =
          b.description !== undefined
            ? String(b.description || '').trim().slice(0, 600)
            : current.description;

        transaction(db, () => {
          run('UPDATE organizations SET name = ? WHERE id = ?', name, u.org_id);
          run(
            `INSERT INTO org_settings(org_id, cnpj, email, phone, website, address_line, description)
             VALUES(?,?,?,?,?,?,?)
             ON CONFLICT(org_id) DO UPDATE SET
               cnpj = excluded.cnpj,
               email = excluded.email,
               phone = excluded.phone,
               website = excluded.website,
               address_line = excluded.address_line,
               description = excluded.description`,
            u.org_id,
            cnpj,
            email,
            phone,
            website,
            addressLine,
            description
          );
          audit(u.org_id, u.id, 'org.updated', name);
        });
        return out(getOrgProfile(u.org_id));
      }

      if (m === 'GET' && p === '/api/admin/integrations') {
        requireAdmin(u);
        const cfg = getOrgIntegrations(u.org_id);
        return out({
          meet_url: cfg.MEET_URL,
          remote_url: cfg.REMOTE_URL,
          chat_url: cfg.CHAT_URL,
          chat_model: cfg.CHAT_MODEL,
          has_chat_token: cfg.has_chat_token,
          rag: false
        });
      }

      if (m === 'PATCH' && p === '/api/admin/integrations') {
        requireAdmin(u);
        const b = await readJson(req);
        const current = getOrgIntegrations(u.org_id);
        const meetUrl =
          b.meet_url !== undefined
            ? validateServiceUrl(b.meet_url, { allowEmpty: true })
            : current.MEET_URL;
        const remoteUrl =
          b.remote_url !== undefined
            ? validateServiceUrl(b.remote_url, { allowEmpty: true })
            : current.REMOTE_URL;
        const chatUrl =
          b.chat_url !== undefined
            ? validateServiceUrl(b.chat_url, { allowEmpty: true })
            : current.CHAT_URL;
        const chatModel =
          b.chat_model !== undefined
            ? String(b.chat_model || '').trim().slice(0, 120)
            : current.CHAT_MODEL;
        let chatToken = current.CHAT_TOKEN;
        if (b.clear_chat_token === true) {
          chatToken = '';
        } else if (typeof b.chat_token === 'string' && b.chat_token.trim().length > 0) {
          chatToken = b.chat_token.trim().slice(0, 500);
        }

        transaction(db, () => {
          run(
            `INSERT INTO org_settings(org_id, meet_url, remote_url, chat_url, chat_model, chat_token)
             VALUES(?,?,?,?,?,?)
             ON CONFLICT(org_id) DO UPDATE SET
               meet_url = excluded.meet_url,
               remote_url = excluded.remote_url,
               chat_url = excluded.chat_url,
               chat_model = excluded.chat_model,
               chat_token = excluded.chat_token`,
            u.org_id,
            meetUrl,
            remoteUrl,
            chatUrl,
            chatModel,
            chatToken
          );
          audit(u.org_id, u.id, 'org.integrations_updated', `meet=${!!meetUrl},remote=${!!remoteUrl},chat=${!!chatUrl}`);
        });
        meetFrameSrc = computeMeetFrameSrc();
        if (chatUrl) ensureAssistantBot(u.org_id);
        const updated = getOrgIntegrations(u.org_id);
        return out({
          meet_url: updated.MEET_URL,
          remote_url: updated.REMOTE_URL,
          chat_url: updated.CHAT_URL,
          chat_model: updated.CHAT_MODEL,
          has_chat_token: updated.has_chat_token,
          rag: false
        });
      }

      if (m === 'GET' && p === '/api/admin/integrations/chat-models') {
        requireAdmin(u);
        const cfg = getOrgIntegrations(u.org_id);
        const previewUrl = url.searchParams.get('chat_url');
        const effectiveUrl = previewUrl ? validateServiceUrl(previewUrl) : cfg.CHAT_URL;
        const models = await listMaiaModels({
          CHAT_URL: effectiveUrl,
          CHAT_TOKEN: cfg.CHAT_TOKEN
        });
        return out({ models });
      }

      // Open or create the user's private DM with Maia IA (acting as a real system user/contact)
      if (m === 'POST' && p === '/api/assistant/conversation') {
        const cfg = getOrgIntegrations(u.org_id);
        if (!cfg.chat_enabled) {
          fail(503, 'Maia Chat não configurado. Peça ao administrador para configurar em Configurações → Integrações.');
        }
        const { id: cid, bot } = ensureAssistantConversation(u);
        return out({ id: cid, bot_id: bot.id, bot_name: bot.name }, 201);
      }

      // Instant ad-hoc Maia Meet conference room (for sidebar Conference hub)
      if (m === 'POST' && p === '/api/meet/instant') {
        const cfg = getOrgIntegrations(u.org_id);
        const inviteUrl = meetInvite(cfg);
        const roomId = new URL(inviteUrl).searchParams.get('room');
        audit(u.org_id, u.id, 'integration.meet_instant', roomId);
        return out({
          url: inviteUrl,
          room_id: roomId,
          warning: 'Sala Maia Meet criada. Compartilhe o link com os participantes autorizados.'
        });
      }

      // Contacts & presence (includes Maia IA bot automatically when Maia Chat is enabled)
      if (m === 'GET' && p === '/api/contacts') {
        const cfg = getOrgIntegrations(u.org_id);
        if (cfg.chat_enabled) ensureAssistantBot(u.org_id);
        const onlineUsers = new Set();
        for (const [, peer] of peers) {
          if (peer.user.org_id !== u.org_id) continue;
          const current = auth(peer.req);
          if (current && !current.device_locked_at) onlineUsers.add(current.id);
        }
        return out(
          all(
            `SELECT id, name, address, department, is_bot
             FROM users
             WHERE org_id = ? AND active = 1 AND (is_bot = 0 OR ? = 1)
             ORDER BY is_bot DESC, name`,
            u.org_id,
            cfg.chat_enabled ? 1 : 0
          ).map((x) => ({
            id: x.id,
            name: x.name,
            address: x.address,
            department: x.department,
            is_bot: Boolean(x.is_bot),
            online: x.is_bot ? true : onlineUsers.has(x.id)
          }))
        );
      }

      // Devices
      if (m === 'GET' && p === '/api/devices') {
        return out(
          all(
            'SELECT id, label, created, expires, revoked, last_seen, locked_at FROM devices WHERE user_id = ? ORDER BY created DESC',
            u.id
          ).map((x) => ({ ...x, current: x.id === u.device_id }))
        );
      }

      if (m === 'POST' && p === '/api/devices/revoke') {
        const b = await readJson(req);
        const did = str(b.id, 80);
        const result = run(
          'UPDATE devices SET revoked = ? WHERE id = ? AND user_id = ? AND revoked IS NULL',
          Date.now(),
          did,
          u.id
        );
        if (result.changes) {
          audit(u.org_id, u.id, 'device.revoked', did);
          closeDeviceSockets(did);
        }
        return out({ ok: true });
      }

      // User's own registered Maia Remote workstations
      if (m === 'GET' && p === '/api/remote/devices') {
        return out(
          all(
            'SELECT id, label, remote_address, created FROM remote_devices WHERE user_id = ? AND org_id = ? ORDER BY created DESC',
            u.id,
            u.org_id
          )
        );
      }

      if (m === 'POST' && p === '/api/remote/devices') {
        const b = await readJson(req);
        const label = str(b.label, 80);
        const digits = normalizeRemoteAddress(b.address);
        if (!digits) fail(400, 'Endereço Remote inválido (informe 9 dígitos)');
        const count = get('SELECT count(*) AS n FROM remote_devices WHERE user_id = ?', u.id).n;
        if (count >= 20) fail(400, 'Limite de 20 computadores Remote cadastrados');
        const dup = get(
          'SELECT 1 FROM remote_devices WHERE user_id = ? AND remote_address = ?',
          u.id,
          digits
        );
        if (dup) fail(409, 'Endereço Remote já cadastrado neste perfil');
        const rid = id();
        const now = Date.now();
        run(
          'INSERT INTO remote_devices(id, org_id, user_id, label, remote_address, created) VALUES(?,?,?,?,?,?)',
          rid,
          u.org_id,
          u.id,
          label,
          digits,
          now
        );
        audit(u.org_id, u.id, 'remote.device_bound', rid);
        return out({ id: rid, label, remote_address: digits, created: now }, 201);
      }

      const remoteDevDel = p.match(/^\/api\/remote\/devices\/([a-f0-9-]+)$/);
      if (remoteDevDel && m === 'DELETE') {
        const rid = remoteDevDel[1];
        const resDel = run(
          'DELETE FROM remote_devices WHERE id = ? AND user_id = ? AND org_id = ?',
          rid,
          u.id,
          u.org_id
        );
        if (!resDel.changes) fail(404, 'Dispositivo Remote não encontrado');
        audit(u.org_id, u.id, 'remote.device_unbound', rid);
        return out({ ok: true });
      }

      // Admin access-request approval queue
      if (m === 'GET' && p === '/api/admin/access-requests') {
        requireAdmin(u);
        const now = Date.now();
        run("DELETE FROM access_requests WHERE status = 'pending' AND expires <= ?", now);
        const rows = all(
          `SELECT r.id, r.name, r.email, r.phone, r.department, r.device_label, r.status,
                  r.created, r.expires, r.responded_at,
                  eu.id AS existing_user_id, eu.address AS existing_user_address, eu.active AS existing_user_active
           FROM access_requests r
           LEFT JOIN users eu ON eu.org_id = r.org_id AND eu.email = r.email
           WHERE r.org_id = ?
           ORDER BY CASE WHEN r.status = 'pending' THEN 0 ELSE 1 END, r.created DESC
           LIMIT 50`,
          u.org_id
        );
        return out(rows);
      }

      const adminAccessMatch = p.match(/^\/api\/admin\/access-requests\/([a-f0-9-]+)\/(approve|reject)$/);
      if (adminAccessMatch && m === 'POST') {
        requireAdmin(u);
        const [, reqId, action] = adminAccessMatch;

        if (action === 'reject') {
          const row = get(
            "SELECT id FROM access_requests WHERE id = ? AND org_id = ? AND status = 'pending'",
            reqId,
            u.org_id
          );
          if (!row) fail(404, 'Solicitação pendente não encontrada');
          run(
            "UPDATE access_requests SET status = 'rejected', responded_at = ?, responded_by = ? WHERE id = ?",
            Date.now(),
            u.id,
            reqId
          );
          audit(u.org_id, u.id, 'access_request.rejected', reqId);
          notifyAdminsPending(u.org_id);
          return out({ ok: true, status: 'rejected' });
        }

        // Approve request: create user (or authorize new device for existing active user)
        const approved = transaction(db, () => {
          const now = Date.now();
          const rr = get(
            "SELECT * FROM access_requests WHERE id = ? AND org_id = ? AND status = 'pending' AND expires > ?",
            reqId,
            u.org_id,
            now
          );
          if (!rr) fail(404, 'Solicitação pendente não encontrada ou expirada');

          let targetUser = get(
            'SELECT id, address, active, phone, department FROM users WHERE org_id = ? AND email = ?',
            u.org_id,
            rr.email
          );
          let createdNew = false;

          if (targetUser) {
            if (!targetUser.active) {
              fail(409, 'Esta conta está desativada. Reative o usuário antes de aprovar.');
            }
            const quotas = getOrgQuotas(u.org_id);
            const activeDevices = get(
              'SELECT count(*) AS n FROM devices WHERE user_id = ? AND revoked IS NULL AND expires > ?',
              targetUser.id,
              now
            ).n;
            if (activeDevices >= quotas.max_devices_per_user) {
              fail(403, 'Usuário atingiu o limite de dispositivos ativos');
            }
          } else {
            const quotas = getOrgQuotas(u.org_id);
            if (quotas.active_users >= quotas.max_users) {
              fail(403, 'Limite de usuários da organização atingido');
            }
            const uid = id();
            const workAddr = address(db);
            run(
              'INSERT INTO users(id, org_id, address, name, email, phone, department, role) VALUES(?,?,?,?,?,?,?,?)',
              uid,
              u.org_id,
              workAddr,
              rr.name,
              rr.email,
              rr.phone || '',
              rr.department || '',
              'member'
            );
            audit(u.org_id, u.id, 'user.created', uid);
            targetUser = { id: uid, address: workAddr };
            createdNew = true;
          }

          run(
            "UPDATE access_requests SET status = 'approved', approved_user_id = ?, responded_at = ?, responded_by = ? WHERE id = ?",
            targetUser.id,
            now,
            u.id,
            reqId
          );
          const fallbackCode = activateCode(db, targetUser.id);
          audit(u.org_id, u.id, 'access_request.approved', `${reqId}:${targetUser.id}`);
          const orgName = get('SELECT name FROM organizations WHERE id = ?', u.org_id).name;
          return {
            userId: targetUser.id,
            address: targetUser.address,
            email: rr.email,
            name: rr.name,
            orgName,
            fallbackCode,
            createdNew
          };
        });

        notifyAdminsPending(u.org_id);

        // Optional SMTP welcome/approval email (never fails approval if SMTP is absent or unreachable)
        let emailSent = false;
        if (isMailerConfigured(env)) {
          try {
            const mailRes = await sendMail(env, {
              to: approved.email,
              subject: `Maia Work — Acesso aprovado (${approved.orgName})`,
              text: [
                `Olá ${approved.name},`,
                '',
                `Seu acesso ao Maia Work da empresa ${approved.orgName} foi aprovado.`,
                `Seu Maia ID permanente: ${approved.address.slice(0, 3)} ${approved.address.slice(3, 6)} ${approved.address.slice(6, 9)}`,
                '',
                `Se você deixou o navegador aberto na tela de espera, o acesso será liberado automaticamente em ${origin}.`,
                `Caso esteja em outro navegador, você também pode usar este código de ativação (válido por 15 minutos):`,
                approved.fallbackCode
              ].join('\n')
            });
            emailSent = Boolean(mailRes.sent);
          } catch (mailErr) {
            console.error('SMTP notification failed:', mailErr.message);
          }
        }

        return out({
          ok: true,
          status: 'approved',
          user_id: approved.userId,
          address: approved.address,
          created_new_user: approved.createdNew,
          email_sent: emailSent,
          fallback_code: approved.fallbackCode
        });
      }

      // Administration
      if (m === 'GET' && p === '/api/admin/users') {
        requireAdmin(u);
        return out(
          all(
            'SELECT id, name, email, phone, department, address, active, role FROM users WHERE org_id = ? AND is_bot = 0 ORDER BY name',
            u.org_id
          )
        );
      }

      if (m === 'POST' && p === '/api/admin/users') {
        requireAdmin(u);
        const b = await readJson(req);
        const name = str(b.name);
        const email = str(b.email).toLowerCase();
        if (!/^[^ @]+@[^ @]+\.[^ @]+$/.test(email)) fail(400, 'E-mail inválido');
        if (get('SELECT 1 FROM users WHERE org_id = ? AND email = ?', u.org_id, email)) {
          fail(409, 'E-mail já cadastrado');
        }
        const uid = id();
        const code = transaction(db, () => {
          const quotas = getOrgQuotas(u.org_id);
          if (quotas.active_users >= quotas.max_users) {
            fail(403, 'Limite de usuários da organização atingido');
          }
          run(
            'INSERT INTO users(id, org_id, address, name, email, phone, department, role) VALUES(?,?,?,?,?,?,?,?)',
            uid,
            u.org_id,
            address(db),
            name,
            email,
            String(b.phone || '').slice(0, 40),
            String(b.department || '').slice(0, 100),
            'member'
          );
          audit(u.org_id, u.id, 'user.created', uid);
          return activateCode(db, uid);
        });
        return out({ id: uid, code }, 201);
      }

      if (m === 'POST' && p === '/api/admin/activate') {
        requireAdmin(u);
        const b = await readJson(req);
        const uid = str(b.id, 80);
        if (!get('SELECT 1 FROM users WHERE id = ? AND org_id = ? AND active = 1', uid, u.org_id)) {
          fail(404, 'Usuário não encontrado');
        }
        audit(u.org_id, u.id, 'activation.issued', uid);
        return out({ code: activateCode(db, uid) });
      }

      if (m === 'POST' && p === '/api/admin/disable') {
        requireAdmin(u);
        const b = await readJson(req);
        const uid = str(b.id, 80);
        if (uid === u.id) fail(400, 'Não desative sua conta');
        if (!get('SELECT 1 FROM users WHERE id = ? AND org_id = ? AND role = ?', uid, u.org_id, 'member')) {
          fail(404, 'Usuário não encontrado');
        }
        transaction(db, () => {
          run('UPDATE users SET active = 0 WHERE id = ?', uid);
          run('UPDATE devices SET revoked = ? WHERE user_id = ?', Date.now(), uid);
          run('DELETE FROM activations WHERE user_id = ?', uid);
          audit(u.org_id, u.id, 'user.disabled', uid);
        });
        closeUserSockets(uid);
        return out({ ok: true });
      }

      if (m === 'POST' && p === '/api/admin/enable') {
        requireAdmin(u);
        const b = await readJson(req);
        const uid = str(b.id, 80);
        if (!get('SELECT 1 FROM users WHERE id = ? AND org_id = ? AND role = ?', uid, u.org_id, 'member')) {
          fail(404, 'Usuário não encontrado');
        }
        transaction(db, () => {
          const quotas = getOrgQuotas(u.org_id);
          const target = get('SELECT active FROM users WHERE id = ?', uid);
          if (!target.active && quotas.active_users >= quotas.max_users) {
            fail(403, 'Limite de usuários da organização atingido');
          }
          run('UPDATE users SET active = 1 WHERE id = ?', uid);
          audit(u.org_id, u.id, 'user.enabled', uid);
        });
        return out({ ok: true });
      }

      if (m === 'POST' && p === '/api/admin/role') {
        requireAdmin(u);
        const b = await readJson(req);
        const uid = str(b.id, 80);
        const role = str(b.role, 20);
        if (!['admin', 'member'].includes(role)) fail(400, 'Papel inválido');
        const target = get(
          'SELECT id, role, active FROM users WHERE id = ? AND org_id = ? AND active = 1',
          uid,
          u.org_id
        );
        if (!target) fail(404, 'Usuário não encontrado');
        transaction(db, () => {
          if (target.role === 'admin' && role === 'member') {
            const admins = get(
              "SELECT count(*) AS n FROM users WHERE org_id = ? AND role = 'admin' AND active = 1",
              u.org_id
            ).n;
            if (admins <= 1) {
              fail(400, 'A organização deve manter pelo menos um administrador ativo');
            }
          }
          run('UPDATE users SET role = ? WHERE id = ?', role, uid);
          audit(u.org_id, u.id, 'user.role_updated', `${uid}:${role}`);
        });
        return out({ ok: true, id: uid, role });
      }

      if (m === 'GET' && p === '/api/admin/quotas') {
        requireAdmin(u);
        return out(getOrgQuotas(u.org_id));
      }

      if (m === 'PATCH' && p === '/api/admin/quotas') {
        requireAdmin(u);
        const b = await readJson(req);
        const current = getOrgQuotas(u.org_id);
        const quotaBytes =
          b.quota_bytes !== undefined ? Number(b.quota_bytes) : current.quota_bytes;
        const maxUsers = b.max_users !== undefined ? Number(b.max_users) : current.max_users;
        const maxDevices =
          b.max_devices_per_user !== undefined
            ? Number(b.max_devices_per_user)
            : current.max_devices_per_user;
        const retentionDays =
          b.retention_days !== undefined ? Number(b.retention_days) : current.retention_days;
        const allowZipUploads =
          b.allow_zip_uploads !== undefined ? (b.allow_zip_uploads ? 1 : 0) : current.allow_zip_uploads ? 1 : 0;

        if (
          !Number.isSafeInteger(quotaBytes) ||
          quotaBytes < 1024 ||
          quotaBytes > 100 * 1024 * 1024 * 1024
        ) {
          fail(400, 'Cota de armazenamento inválida');
        }
        if (!Number.isSafeInteger(maxUsers) || maxUsers < 2 || maxUsers > 10_000) {
          fail(400, 'Limite de usuários inválido');
        }
        if (!Number.isSafeInteger(maxDevices) || maxDevices < 1 || maxDevices > 50) {
          fail(400, 'Limite de dispositivos inválido');
        }
        if (!Number.isSafeInteger(retentionDays) || retentionDays < 0 || retentionDays > 3650) {
          fail(400, 'Retenção inválida');
        }

        transaction(db, () => {
          run(
            `INSERT INTO org_settings(org_id, quota_bytes, max_users, max_devices_per_user, retention_days, allow_zip_uploads)
             VALUES(?,?,?,?,?,?)
             ON CONFLICT(org_id) DO UPDATE SET
               quota_bytes = excluded.quota_bytes,
               max_users = excluded.max_users,
               max_devices_per_user = excluded.max_devices_per_user,
               retention_days = excluded.retention_days,
               allow_zip_uploads = excluded.allow_zip_uploads`,
            u.org_id,
            quotaBytes,
            maxUsers,
            maxDevices,
            retentionDays,
            allowZipUploads
          );
          audit(
            u.org_id,
            u.id,
            'org.quotas_updated',
            `bytes=${quotaBytes},users=${maxUsers},devices=${maxDevices},retention=${retentionDays},zip=${allowZipUploads}`
          );
        });
        return out(getOrgQuotas(u.org_id));
      }

      if (m === 'GET' && p === '/api/admin/audit') {
        requireAdmin(u);
        const lim = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 100));
        const before = Number(url.searchParams.get('before')) || 0;
        const format = (url.searchParams.get('format') || 'json').toLowerCase();
        const rows = before
          ? all(
              `SELECT a.id, a.actor_id, COALESCE(u.name, a.actor_id) AS actor_name, a.event, a.target, a.created
               FROM audit a
               LEFT JOIN users u ON u.id = a.actor_id
               WHERE a.org_id = ? AND a.id < ?
               ORDER BY a.id DESC LIMIT ?`,
              u.org_id,
              before,
              lim
            )
          : all(
              `SELECT a.id, a.actor_id, COALESCE(u.name, a.actor_id) AS actor_name, a.event, a.target, a.created
               FROM audit a
               LEFT JOIN users u ON u.id = a.actor_id
               WHERE a.org_id = ?
               ORDER BY a.id DESC LIMIT ?`,
              u.org_id,
              lim
            );

        if (format === 'csv') {
          const lines = ['id,created_iso,actor_id,actor_name,event,target'];
          for (const r of rows) {
            lines.push(
              [
                r.id,
                new Date(r.created).toISOString(),
                r.actor_id,
                r.actor_name,
                r.event,
                r.target
              ]
                .map(escapeCsvField)
                .join(',')
            );
          }
          res.writeHead(200, {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': 'attachment; filename="maia-work-audit.csv"'
          });
          return res.end(lines.join('\n') + '\n');
        }
        return out(rows);
      }

      // Scoped message search (strictly restricted to user's own non-deleted messages in user's org)
      if (m === 'GET' && p === '/api/search') {
        const q = str(url.searchParams.get('q') || '', 120);
        const cid = url.searchParams.get('conversation_id') || '';
        const lim = Math.min(50, Math.max(1, Number(url.searchParams.get('limit')) || 30));
        const pattern = `%${escapeLike(q.toLowerCase())}%`;

        let sql = `
          SELECT
            x.seq, x.id, x.conversation_id, x.sender_id, x.body, x.created, x.kind,
            sender.name AS sender,
            c.type AS conversation_type,
            CASE WHEN c.type = 'direct' THEN (
              SELECT u2.name FROM users u2
              JOIN members m2 ON u2.id = m2.user_id
              WHERE m2.conversation_id = c.id AND u2.id <> ?
            ) ELSE c.title END AS conversation_title
          FROM messages x
          JOIN conversations c ON c.id = x.conversation_id
          JOIN members m ON m.conversation_id = c.id AND m.user_id = ?
          JOIN users sender ON sender.id = x.sender_id
          LEFT JOIN attachments a ON a.message_id = x.id
          WHERE c.org_id = ?
            AND x.deleted_at IS NULL
            AND (lower(x.body) LIKE ? ESCAPE '\\' OR lower(COALESCE(a.name, '')) LIKE ? ESCAPE '\\')
        `;
        const params = [u.id, u.id, u.org_id, pattern, pattern];
        if (cid) {
          getMember(u, cid);
          sql += ' AND x.conversation_id = ?';
          params.push(cid);
        }
        sql += ' ORDER BY x.seq DESC LIMIT ?';
        params.push(lim);
        return out(all(sql, ...params));
      }

      // Active / ringing calls for the authenticated user
      if (m === 'GET' && p === '/api/calls/active') {
        expireStaleCalls();
        return out(
          all(
            `SELECT cl.*, usr.name AS caller_name, c.type AS conversation_type,
                    CASE WHEN c.type = 'direct' THEN (
                      SELECT u2.name FROM users u2 JOIN members m2 ON u2.id = m2.user_id
                      WHERE m2.conversation_id = c.id AND u2.id <> ?
                    ) ELSE c.title END AS conversation_title
             FROM calls cl
             JOIN conversations c ON c.id = cl.conversation_id
             JOIN members m ON m.conversation_id = c.id AND m.user_id = ?
             JOIN users usr ON usr.id = cl.caller_id
             WHERE cl.org_id = ? AND cl.status IN ('ringing','active')
             ORDER BY cl.created DESC`,
            u.id,
            u.id,
            u.org_id
          )
        );
      }

      // Call lifecycle actions: POST /api/calls/:id/(accept|decline|end)
      const callActionMatch = p.match(/^\/api\/calls\/([a-f0-9-]+)\/(accept|decline|end)$/);
      if (callActionMatch && m === 'POST') {
        const [, callId, action] = callActionMatch;
        expireStaleCalls();
        const call = get('SELECT * FROM calls WHERE id = ? AND org_id = ?', callId, u.org_id);
        if (!call) fail(404, 'Chamada não encontrada');
        const conv = getMember(u, call.conversation_id);

        if (action === 'accept') {
          if (!['ringing', 'active'].includes(call.status)) {
            fail(409, 'Chamada já foi encerrada');
          }
          clearCallTimer(callId);
          run(
            "UPDATE calls SET status = 'active', answered_at = COALESCE(answered_at, ?) WHERE id = ?",
            Date.now(),
            callId
          );
          audit(u.org_id, u.id, 'call.accepted', callId);
          const updated = getCallWithMeta(callId);
          broadcast(memberIds(call.conversation_id), { type: 'call.accepted', call: updated });
          return out({ call: updated, url: updated.room_url, room_id: updated.room_id });
        }

        if (action === 'decline') {
          if (call.status !== 'ringing') fail(409, 'Chamada não está tocando');
          if (conv.type === 'direct' || call.caller_id === u.id) {
            clearCallTimer(callId);
            run("UPDATE calls SET status = 'declined', ended_at = ? WHERE id = ?", Date.now(), callId);
            insertSystemMessage(u, call.conversation_id, `${u.name} recusou a chamada.`);
          }
          audit(u.org_id, u.id, 'call.declined', callId);
          const updated = getCallWithMeta(callId);
          broadcast(memberIds(call.conversation_id), { type: 'call.declined', call: updated });
          notifyChange(call.conversation_id);
          return out({ call: updated });
        }

        if (action === 'end') {
          if (!['ringing', 'active'].includes(call.status)) return out({ call: getCallWithMeta(callId) });
          clearCallTimer(callId);
          run("UPDATE calls SET status = 'ended', ended_at = ? WHERE id = ?", Date.now(), callId);
          insertSystemMessage(u, call.conversation_id, `Chamada encerrada por ${u.name}.`);
          audit(u.org_id, u.id, 'call.ended', callId);
          const updated = getCallWithMeta(callId);
          broadcast(memberIds(call.conversation_id), { type: 'call.ended', call: updated });
          notifyChange(call.conversation_id);
          return out({ call: updated });
        }
      }

      // Remote consent response: POST /api/remote-requests/:id/respond
      const remoteRespondMatch = p.match(/^\/api\/remote-requests\/([a-f0-9-]+)\/respond$/);
      if (remoteRespondMatch && m === 'POST') {
        const reqId = remoteRespondMatch[1];
        const rr = get('SELECT * FROM remote_requests WHERE id = ? AND org_id = ?', reqId, u.org_id);
        if (!rr) fail(404, 'Solicitação não encontrada');
        getMember(u, rr.conversation_id);
        // STRICT CONSENT INVARIANT: only the target user can approve or decline!
        if (rr.target_user_id !== u.id) {
          fail(403, 'Apenas o usuário destinatário pode aprovar ou recusar o acesso remoto');
        }
        if (rr.status !== 'pending') fail(409, 'Solicitação já respondida');
        if (Date.now() - rr.created > REMOTE_REQUEST_TTL_MS) {
          run("UPDATE remote_requests SET status = 'expired' WHERE id = ?", reqId);
          fail(410, 'Solicitação expirada');
        }

        const b = await readJson(req);
        const decision = str(b.decision, 20);
        if (!['approve', 'decline'].includes(decision)) fail(400, 'Decisão inválida');

        if (decision === 'decline') {
          run(
            "UPDATE remote_requests SET status = 'declined', responded_at = ? WHERE id = ?",
            Date.now(),
            reqId
          );
          insertSystemMessage(u, rr.conversation_id, `${u.name} recusou a solicitação de suporte remoto.`);
          audit(u.org_id, u.id, 'remote.declined', reqId);
          const updated = get('SELECT * FROM remote_requests WHERE id = ?', reqId);
          broadcast(memberIds(rr.conversation_id), {
            type: 'remote.updated',
            conversation: rr.conversation_id,
            request: updated
          });
          notifyChange(rr.conversation_id);
          return out({ request: updated });
        }

        // Approve: require explicit remote device binding or explicit 9-digit Remote address
        let digits = null;
        let label = '';
        if (b.device_id) {
          const dev = get(
            'SELECT label, remote_address FROM remote_devices WHERE id = ? AND user_id = ? AND org_id = ?',
            str(b.device_id, 80),
            u.id,
            u.org_id
          );
          if (!dev) fail(404, 'Dispositivo Remote não encontrado');
          digits = dev.remote_address;
          label = dev.label;
        } else {
          digits = normalizeRemoteAddress(b.address);
          label = String(b.label || '').trim().slice(0, 80);
        }
        if (!digits) fail(400, 'Informe o endereço de 9 dígitos do Maia Remote para aprovar');

        const inviteUrl = remoteInvite(getOrgIntegrations(u.org_id), digits);
        run(
          "UPDATE remote_requests SET status = 'approved', target_label = ?, target_remote_address = ?, responded_at = ? WHERE id = ?",
          label,
          digits,
          Date.now(),
          reqId
        );
        insertSystemMessage(
          u,
          rr.conversation_id,
          `${u.name} aprovou a solicitação de suporte remoto${label ? ` (${label})` : ''}. A confirmação final ainda ocorre no Maia Remote.`
        );
        audit(u.org_id, u.id, 'remote.approved', reqId);
        const updated = get('SELECT * FROM remote_requests WHERE id = ?', reqId);
        broadcast(memberIds(rr.conversation_id), {
          type: 'remote.updated',
          conversation: rr.conversation_id,
          request: updated
        });
        notifyChange(rr.conversation_id);
        return out({ request: updated, url: inviteUrl });
      }

      // Conversations list & creation (auto-pins user's private Maia IA DM when Maia Chat is configured)
      if (m === 'GET' && p === '/api/conversations') {
        if (getOrgIntegrations(u.org_id).chat_enabled) {
          ensureAssistantConversation(u);
        }
        return out(
          all(
            `SELECT
               c.id,
               c.type,
               m.role AS my_role,
               CASE WHEN c.type = 'direct' THEN (
                 SELECT name FROM users JOIN members mm ON users.id = mm.user_id
                 WHERE mm.conversation_id = c.id AND users.id <> ?
               ) ELSE c.title END AS title,
               CASE WHEN c.type = 'direct' THEN (
                 SELECT users.id FROM users JOIN members mm ON users.id = mm.user_id
                 WHERE mm.conversation_id = c.id AND users.id <> ?
               ) ELSE NULL END AS peer_id,
               CASE WHEN c.type = 'direct' THEN COALESCE((
                 SELECT users.is_bot FROM users JOIN members mm ON users.id = mm.user_id
                 WHERE mm.conversation_id = c.id AND users.id <> ?
               ), 0) ELSE 0 END AS is_assistant,
               (SELECT count(*) FROM members mm WHERE mm.conversation_id = c.id) AS member_count,
               (SELECT count(*) FROM messages x WHERE x.conversation_id = c.id AND x.seq > m.last_read AND x.sender_id <> ? AND x.kind <> 'system' AND x.deleted_at IS NULL) AS unread,
               (SELECT max(seq) FROM messages x WHERE x.conversation_id = c.id) AS latest,
               (SELECT x.body FROM messages x WHERE x.conversation_id = c.id ORDER BY x.seq DESC LIMIT 1) AS last_body,
               (SELECT x.kind FROM messages x WHERE x.conversation_id = c.id ORDER BY x.seq DESC LIMIT 1) AS last_kind,
               (SELECT x.created FROM messages x WHERE x.conversation_id = c.id ORDER BY x.seq DESC LIMIT 1) AS last_created,
               (SELECT x.deleted_at FROM messages x WHERE x.conversation_id = c.id ORDER BY x.seq DESC LIMIT 1) AS last_deleted_at,
               (SELECT a.name FROM messages x LEFT JOIN attachments a ON a.message_id = x.id WHERE x.conversation_id = c.id ORDER BY x.seq DESC LIMIT 1) AS last_attachment
             FROM conversations c
             JOIN members m ON m.conversation_id = c.id
             WHERE c.org_id = ? AND m.user_id = ?
             ORDER BY is_assistant DESC, latest DESC, title`,
            u.id,
            u.id,
            u.id,
            u.id,
            u.org_id,
            u.id
          ).map((row) => ({ ...row, is_assistant: Boolean(row.is_assistant) }))
        );
      }

      if (m === 'POST' && p === '/api/conversations') {
        const b = await readJson(req);
        if (!['direct', 'group'].includes(b.type) || !Array.isArray(b.members) || b.members.length > 100) {
          fail(400, 'Conversa inválida');
        }
        const ids = [...new Set([u.id, ...b.members])];
        if (ids.length < 2 || (b.type === 'direct' && ids.length !== 2)) {
          fail(400, 'Selecione contatos');
        }
        for (const uid of ids) {
          if (
            typeof uid !== 'string' ||
            !get('SELECT 1 FROM users WHERE id = ? AND org_id = ? AND active = 1', uid, u.org_id)
          ) {
            fail(404, 'Contato inválido');
          }
        }
        const cid = transaction(db, () => {
          const directKey = b.type === 'direct' ? ids.slice().sort().join(':') : null;
          const existing =
            directKey && get('SELECT id FROM conversations WHERE direct_key = ?', directKey);
          if (existing) return existing.id;
          const newId = id();
          const title = b.type === 'group' ? str(b.title, 120) : '';
          const now = Date.now();
          run(
            'INSERT INTO conversations(id, org_id, type, title, direct_key) VALUES(?,?,?,?,?)',
            newId,
            u.org_id,
            b.type,
            title,
            directKey
          );
          for (const uid of ids) {
            const role = b.type === 'group' && uid === u.id ? 'owner' : 'member';
            run(
              'INSERT INTO members(conversation_id, user_id, role, joined_at) VALUES(?,?,?,?)',
              newId,
              uid,
              role,
              now
            );
          }
          if (b.type === 'group') {
            audit(u.org_id, u.id, 'group.created', newId);
          }
          return newId;
        });
        notifyChange(cid);
        return out({ id: cid }, 201);
      }

      // Single conversation rename: PATCH /api/conversations/:id
      const convOnlyMatch = p.match(/^\/api\/conversations\/([a-f0-9-]+)$/);
      if (convOnlyMatch && m === 'PATCH') {
        const cid = convOnlyMatch[1];
        const conv = getMember(u, cid);
        if (conv.type !== 'group') fail(400, 'Apenas grupos podem ser renomeados');
        if (conv.member_role !== 'owner' && u.role !== 'admin') {
          fail(403, 'Apenas o responsável pelo grupo ou administrador pode editar');
        }
        const b = await readJson(req);
        const title = str(b.title, 120);
        transaction(db, () => {
          run('UPDATE conversations SET title = ? WHERE id = ?', title, cid);
          audit(u.org_id, u.id, 'group.renamed', cid);
        });
        insertSystemMessage(u, cid, `${u.name} renomeou o grupo para "${title}".`);
        notifyChange(cid);
        return out({ id: cid, title });
      }

      // Edit or soft-delete a specific message: PATCH/DELETE /api/conversations/:id/messages/:msgId
      const msgItemMatch = p.match(/^\/api\/conversations\/([a-f0-9-]+)\/messages\/([a-f0-9-]+)$/);
      if (msgItemMatch && (m === 'PATCH' || m === 'DELETE')) {
        const [, cid, msgId] = msgItemMatch;
        const conv = getMember(u, cid);
        const target = get(
          'SELECT * FROM messages WHERE id = ? AND conversation_id = ?',
          msgId,
          cid
        );
        if (!target) fail(404, 'Mensagem não encontrada');

        if (m === 'PATCH') {
          if (target.sender_id !== u.id) fail(403, 'Apenas o autor pode editar esta mensagem');
          if (target.kind !== 'text' || target.deleted_at) {
            fail(400, 'Esta mensagem não pode ser editada');
          }
          const b = await readJson(req);
          const body = str(b.body, MAX_MESSAGE_CHARS);
          const now = Date.now();
          transaction(db, () => {
            run('UPDATE messages SET body = ?, edited_at = ? WHERE id = ?', body, now, msgId);
            audit(u.org_id, u.id, 'message.edited', msgId);
          });
          notifyChange(cid);
          return out(get('SELECT * FROM messages WHERE id = ?', msgId));
        }

        // DELETE (soft delete + physical attachment purge)
        if (target.kind === 'system') fail(400, 'Mensagens do sistema não podem ser removidas');
        if (target.deleted_at) return out({ ok: true, id: msgId, deleted_at: target.deleted_at });
        const canDelete =
          target.sender_id === u.id || u.role === 'admin' || conv.member_role === 'owner';
        if (!canDelete) fail(403, 'Sem permissão para excluir esta mensagem');

        const now = Date.now();
        const att = get('SELECT id FROM attachments WHERE message_id = ?', msgId);
        transaction(db, () => {
          if (att) run('DELETE FROM attachments WHERE id = ?', att.id);
          run('UPDATE messages SET body = ?, deleted_at = ? WHERE id = ?', '', now, msgId);
          audit(u.org_id, u.id, 'message.deleted', msgId);
        });
        if (att) {
          try {
            unlinkSync(join(files, att.id));
          } catch {
            // File may already be missing
          }
        }
        notifyChange(cid);
        return out({ ok: true, id: msgId, deleted_at: now });
      }

      // Remove/leave group member: DELETE /api/conversations/:id/members/:userId
      const removeMemberMatch = p.match(/^\/api\/conversations\/([a-f0-9-]+)\/members\/([a-f0-9-]+)$/);
      if (removeMemberMatch && m === 'DELETE') {
        const [, cid, targetId] = removeMemberMatch;
        const conv = getMember(u, cid);
        if (conv.type !== 'group') fail(400, 'Apenas grupos permitem editar membros');
        const isSelf = targetId === u.id;
        if (!isSelf && conv.member_role !== 'owner' && u.role !== 'admin') {
          fail(403, 'Apenas o responsável pelo grupo ou administrador pode remover membros');
        }
        const targetRow = get(
          `SELECT m.user_id, m.role, usr.name
           FROM members m
           JOIN users usr ON usr.id = m.user_id
           WHERE m.conversation_id = ? AND m.user_id = ?`,
          cid,
          targetId
        );
        if (!targetRow) fail(404, 'Membro não encontrado');

        const remainingBefore = memberIds(cid);
        if (remainingBefore.length <= 1) {
          fail(400, 'O grupo precisa manter ao menos um participante');
        }

        transaction(db, () => {
          run('DELETE FROM members WHERE conversation_id = ? AND user_id = ?', cid, targetId);
          run(
            'DELETE FROM device_receipts WHERE conversation_id = ? AND user_id = ?',
            cid,
            targetId
          );
          const owners = get(
            "SELECT count(*) AS n FROM members WHERE conversation_id = ? AND role = 'owner'",
            cid
          ).n;
          if (owners === 0) {
            const nextOwner = get(
              'SELECT user_id FROM members WHERE conversation_id = ? ORDER BY joined_at ASC, user_id ASC LIMIT 1',
              cid
            );
            if (nextOwner) {
              run(
                "UPDATE members SET role = 'owner' WHERE conversation_id = ? AND user_id = ?",
                cid,
                nextOwner.user_id
              );
            }
          }
          audit(
            u.org_id,
            u.id,
            isSelf ? 'group.member_left' : 'group.member_removed',
            `${cid}:${targetId}`
          );
        });
        insertSystemMessage(
          u,
          cid,
          isSelf ? `${u.name} saiu do grupo.` : `${u.name} removeu ${targetRow.name} do grupo.`
        );
        notifyChange(cid, [targetId]);
        return out({ ok: true });
      }

      // Conversation actions
      const match = p.match(
        /^\/api\/conversations\/([a-f0-9-]+)\/(messages|read|delivered|upload|meet|members|typing|calls|remote-requests|assistant-reply)$/
      );
      if (match) {
        const [, cid, action] = match;
        const conv = getMember(u, cid);

        // Stream Maia IA reply directly inside the user's private DM with the Maia IA bot user
        if (m === 'POST' && action === 'assistant-reply') {
          if (conv.type !== 'direct') fail(400, 'Assistente disponível apenas na conversa direta com Maia IA');
          const bot = get(
            `SELECT u.* FROM users u JOIN members m ON m.user_id = u.id
             WHERE m.conversation_id = ? AND u.id <> ? AND u.is_bot = 1`,
            cid,
            u.id
          );
          if (!bot) fail(400, 'Esta conversa não é com o assistente Maia IA');
          const cfg = getOrgIntegrations(u.org_id);
          if (!cfg.chat_enabled) fail(503, 'Maia Chat não configurado');
          if (aiBusy.has(u.id)) fail(429, 'Aguarde a resposta anterior da Maia IA');
          aiBusy.add(u.id);

          // Gather recent turns strictly from THIS private Maia IA DM (never coworker chats)
          const recent = all(
            `SELECT sender_id, body FROM messages
             WHERE conversation_id = ? AND deleted_at IS NULL AND kind = 'text' AND body <> ''
             ORDER BY seq DESC LIMIT 12`,
            cid
          ).reverse();
          if (!recent.length) {
            aiBusy.delete(u.id);
            fail(400, 'Envie uma mensagem para a Maia IA primeiro');
          }
          const chatMessages = recent.map((row) => ({
            role: row.sender_id === bot.id ? 'assistant' : 'user',
            content: row.body
          }));

          const controller = new AbortController();
          res.on('close', () => {
            if (!res.writableEnded) controller.abort();
          });

          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no'
          });

          try {
            const fullAnswer = await streamMaia(cfg, chatMessages, {
              signal: controller.signal,
              onDelta(delta) {
                if (!res.writableEnded) {
                  res.write(`data: ${JSON.stringify({ delta })}\n\n`);
                }
              }
            });
            let saved = null;
            if (fullAnswer && fullAnswer.trim()) {
              saved = insertMessage(bot, cid, fullAnswer.trim(), 'ai:' + id(), { kind: 'text' }).message;
              audit(u.org_id, u.id, 'integration.chat_bot_reply', cid);
              notifyChange(cid);
            }
            if (!res.writableEnded) {
              if (saved) res.write(`data: ${JSON.stringify({ message: saved })}\n\n`);
              res.write('data: [DONE]\n\n');
              res.end();
            }
          } catch (err) {
            if (!controller.signal.aborted && !res.writableEnded) {
              res.write(
                `data: ${JSON.stringify({ error: err.status ? err.message : 'Maia Chat indisponível' })}\n\n`
              );
              res.write('data: [DONE]\n\n');
              res.end();
            }
          } finally {
            aiBusy.delete(u.id);
          }
          return;
        }

        if (m === 'POST' && action === 'typing') {
          limit(`typing:${u.id}:${cid}`, 30);
          const others = memberIds(cid).filter((uid) => uid !== u.id);
          broadcast(others, { type: 'typing', conversation: cid, user_id: u.id, name: u.name });
          return out({ ok: true });
        }

        if (m === 'POST' && action === 'calls') {
          expireStaleCalls();
          const b = await readJson(req);
          const mode = b.mode === 'audio' ? 'audio' : 'video';
          const existing = get(
            "SELECT id FROM calls WHERE conversation_id = ? AND status IN ('ringing','active')",
            cid
          );
          if (existing) fail(409, 'Já existe uma chamada ativa nesta conversa');

          const roomUrl = meetInvite(getOrgIntegrations(u.org_id));
          const roomId = new URL(roomUrl).searchParams.get('room');
          const callId = id();
          const now = Date.now();
          run(
            "INSERT INTO calls(id, org_id, conversation_id, caller_id, room_id, room_url, mode, status, created) VALUES(?,?,?,?,?,?,?,'ringing',?)",
            callId,
            u.org_id,
            cid,
            u.id,
            roomId,
            roomUrl,
            mode,
            now
          );
          insertSystemMessage(
            u,
            cid,
            `${u.name} iniciou uma chamada de ${mode === 'audio' ? 'áudio' : 'vídeo'} (Maia Meet).`
          );
          audit(u.org_id, u.id, 'call.started', callId);

          const callObj = getCallWithMeta(callId);
          const timer = setTimeout(() => {
            callTimers.delete(callId);
            if (closing) return;
            const resUp = run(
              "UPDATE calls SET status = 'missed', ended_at = ? WHERE id = ? AND status = 'ringing'",
              Date.now(),
              callId
            );
            if (resUp.changes) {
              const missed = getCallWithMeta(callId);
              broadcast(memberIds(cid), { type: 'call.missed', call: missed });
            }
          }, callRingMs);
          timer.unref();
          callTimers.set(callId, timer);

          broadcast(memberIds(cid), { type: 'call.ringing', call: callObj });
          notifyChange(cid);
          return out(
            {
              call: callObj,
              url: roomUrl,
              room_id: roomId,
              warning:
                'Chamada redireciona para o Maia Meet; o link da sala não substitui autenticação no Work.'
            },
            201
          );
        }

        if (m === 'GET' && action === 'remote-requests') {
          run(
            "UPDATE remote_requests SET status = 'expired' WHERE conversation_id = ? AND status = 'pending' AND created < ?",
            cid,
            Date.now() - REMOTE_REQUEST_TTL_MS
          );
          const cfg = getOrgIntegrations(u.org_id);
          const rows = all(
            `SELECT rr.*, req_u.name AS requester_name, tgt_u.name AS target_name
             FROM remote_requests rr
             JOIN users req_u ON req_u.id = rr.requester_id
             JOIN users tgt_u ON tgt_u.id = rr.target_user_id
             WHERE rr.conversation_id = ? AND rr.org_id = ?
             ORDER BY rr.created DESC LIMIT 20`,
            cid,
            u.org_id
          ).map((row) => ({
            ...row,
            connect_url:
              row.status === 'approved' && row.target_remote_address && cfg.REMOTE_URL
                ? remoteInvite(cfg, row.target_remote_address)
                : null
          }));
          return out(rows);
        }

        if (m === 'POST' && action === 'remote-requests') {
          const cfg = getOrgIntegrations(u.org_id);
          if (!cfg.REMOTE_URL) fail(503, 'Integração Maia Remote não configurada');
          const b = await readJson(req);
          const targetId = str(b.target_user_id, 80);
          if (targetId === u.id) fail(400, 'Selecione outro participante da conversa');
          const targetMember = get(
            'SELECT u.id, u.name FROM members m JOIN users u ON u.id = m.user_id WHERE m.conversation_id = ? AND m.user_id = ? AND u.active = 1',
            cid,
            targetId
          );
          if (!targetMember) fail(404, 'Participante não encontrado nesta conversa');
          const reason = String(b.reason || '').trim().slice(0, 200);
          const reqId = id();
          const now = Date.now();
          run(
            "INSERT INTO remote_requests(id, org_id, conversation_id, requester_id, target_user_id, reason, status, created) VALUES(?,?,?,?,?,?,'pending',?)",
            reqId,
            u.org_id,
            cid,
            u.id,
            targetId,
            reason,
            now
          );
          insertSystemMessage(
            u,
            cid,
            `${u.name} solicitou suporte remoto para ${targetMember.name}${reason ? ` — ${reason}` : ''}.`
          );
          audit(u.org_id, u.id, 'remote.requested', reqId);
          const createdReq = get(
            `SELECT rr.*, req_u.name AS requester_name, tgt_u.name AS target_name
             FROM remote_requests rr
             JOIN users req_u ON req_u.id = rr.requester_id
             JOIN users tgt_u ON tgt_u.id = rr.target_user_id
             WHERE rr.id = ?`,
            reqId
          );
          broadcast(memberIds(cid), {
            type: 'remote.requested',
            conversation: cid,
            request: createdReq
          });
          notifyChange(cid);
          return out({ request: createdReq }, 201);
        }

        if (m === 'GET' && action === 'members') {
          const onlineUsers = new Set();
          for (const [, peer] of peers) {
            if (peer.user.org_id !== u.org_id) continue;
            const current = auth(peer.req);
            if (current && !current.device_locked_at) onlineUsers.add(current.id);
          }
          const rows = all(
            `SELECT usr.id, usr.name, usr.address, usr.department, m.role, m.last_delivered, m.last_read, m.joined_at
             FROM members m
             JOIN users usr ON usr.id = m.user_id
             WHERE m.conversation_id = ?
             ORDER BY CASE WHEN m.role = 'owner' THEN 0 ELSE 1 END, usr.name`,
            cid
          ).map((r) => ({ ...r, online: onlineUsers.has(r.id) }));
          return out(rows);
        }

        if (m === 'POST' && action === 'members') {
          if (conv.type !== 'group') fail(400, 'Apenas grupos permitem adicionar membros');
          if (conv.member_role !== 'owner' && u.role !== 'admin') {
            fail(403, 'Apenas o responsável pelo grupo ou administrador pode adicionar membros');
          }
          const b = await readJson(req);
          if (!Array.isArray(b.members) || !b.members.length || b.members.length > 50) {
            fail(400, 'Selecione contatos válidos');
          }
          const existingIds = new Set(memberIds(cid));
          const toAdd = [...new Set(b.members)].filter((uid) => !existingIds.has(uid));
          if (!toAdd.length) return out({ added: [] });
          if (existingIds.size + toAdd.length > 100) {
            fail(400, 'Limite de 100 participantes por grupo');
          }
          const names = [];
          for (const uid of toAdd) {
            const found =
              typeof uid === 'string' &&
              get('SELECT id, name FROM users WHERE id = ? AND org_id = ? AND active = 1', uid, u.org_id);
            if (!found) fail(404, 'Contato inválido');
            names.push(found.name);
          }
          const now = Date.now();
          transaction(db, () => {
            for (const uid of toAdd) {
              run(
                "INSERT INTO members(conversation_id, user_id, role, joined_at) VALUES(?,?,'member',?)",
                cid,
                uid,
                now
              );
            }
            audit(u.org_id, u.id, 'group.members_added', `${cid}:${toAdd.join(',')}`);
          });
          insertSystemMessage(u, cid, `${u.name} adicionou ${names.join(', ')} ao grupo.`);
          notifyChange(cid);
          return out({ added: toAdd }, 201);
        }

        if (m === 'GET' && action === 'messages') {
          const after = Math.max(0, Number(url.searchParams.get('after')) || 0);
          const before = Math.max(0, Number(url.searchParams.get('before')) || 0);
          const lim = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 100));
          const baseSql = `
            SELECT
              x.*,
              u.name AS sender,
              a.id AS attachment_id,
              a.name AS attachment_name,
              a.size AS attachment_size,
              a.mime AS attachment_mime,
              a.duration_ms AS attachment_duration_ms,
              rep.body AS reply_body,
              rep.deleted_at AS reply_deleted_at,
              ru.name AS reply_sender,
              (SELECT count(*) FROM members rr WHERE rr.conversation_id = x.conversation_id AND rr.user_id <> x.sender_id AND rr.last_delivered >= x.seq) AS delivered_count,
              (SELECT count(*) FROM members rr WHERE rr.conversation_id = x.conversation_id AND rr.user_id <> x.sender_id AND rr.last_read >= x.seq) AS read_count
            FROM messages x
            JOIN users u ON u.id = x.sender_id
            LEFT JOIN attachments a ON a.message_id = x.id
            LEFT JOIN messages rep ON rep.id = x.reply_to_id
            LEFT JOIN users ru ON ru.id = rep.sender_id
            WHERE x.conversation_id = ?`;

          let rows;
          let hasMore = false;
          if (after) {
            rows = all(baseSql + ' AND x.seq > ? ORDER BY x.seq ASC LIMIT ?', cid, after, lim + 1);
            if (rows.length > lim) {
              hasMore = true;
              rows = rows.slice(0, lim);
            }
          } else if (before) {
            rows = all(
              baseSql + ' AND x.seq < ? ORDER BY x.seq DESC LIMIT ?',
              cid,
              before,
              lim + 1
            );
            if (rows.length > lim) {
              hasMore = true;
              rows = rows.slice(0, lim);
            }
            rows.reverse();
          } else {
            rows = all(baseSql + ' ORDER BY x.seq DESC LIMIT ?', cid, lim + 1);
            if (rows.length > lim) {
              hasMore = true;
              rows = rows.slice(0, lim);
            }
            rows.reverse();
          }
          return out(rows, 200, { 'X-Has-More': hasMore ? 'true' : 'false' });
        }

        if (m === 'POST' && action === 'messages') {
          const b = await readJson(req);
          const replyToId = b.reply_to_id ? str(b.reply_to_id, 80) : null;
          const { message: msg, created } = insertMessage(
            u,
            cid,
            str(b.body, MAX_MESSAGE_CHARS),
            str(b.client_id, 100),
            { kind: 'text', replyToId }
          );
          if (created) notifyChange(cid);
          return out(msg, 201);
        }

        if (m === 'POST' && action === 'delivered') {
          const b = await readJson(req);
          const seq = Number(b.seq);
          const maxSeq = get('SELECT max(seq) AS n FROM messages WHERE conversation_id = ?', cid).n || 0;
          if (!Number.isSafeInteger(seq) || seq < 0 || seq > maxSeq) {
            fail(400, 'Sequência inválida');
          }
          const now = Date.now();
          const changed = transaction(db, () => {
            run(
              `INSERT INTO device_receipts(conversation_id, device_id, user_id, last_delivered, last_read, updated_at)
               VALUES(?,?,?,?,0,?)
               ON CONFLICT(conversation_id, device_id) DO UPDATE SET
                 last_delivered = MAX(device_receipts.last_delivered, excluded.last_delivered),
                 updated_at = excluded.updated_at`,
              cid,
              u.device_id,
              u.id,
              seq,
              now
            );
            return run(
              'UPDATE members SET last_delivered = ? WHERE conversation_id = ? AND user_id = ? AND last_delivered < ?',
              seq,
              cid,
              u.id,
              seq
            );
          });
          if (changed.changes) {
            broadcast(memberIds(cid), { type: 'delivered', conversation: cid, seq });
          }
          return out({ ok: true });
        }

        if (m === 'POST' && action === 'read') {
          const b = await readJson(req);
          const seq = Number(b.seq);
          const maxSeq = get('SELECT max(seq) AS n FROM messages WHERE conversation_id = ?', cid).n || 0;
          if (!Number.isSafeInteger(seq) || seq < 0 || seq > maxSeq) {
            fail(400, 'Sequência inválida');
          }
          const now = Date.now();
          const changed = transaction(db, () => {
            run(
              `INSERT INTO device_receipts(conversation_id, device_id, user_id, last_delivered, last_read, updated_at)
               VALUES(?,?,?,?,?,?)
               ON CONFLICT(conversation_id, device_id) DO UPDATE SET
                 last_delivered = MAX(device_receipts.last_delivered, excluded.last_delivered),
                 last_read = MAX(device_receipts.last_read, excluded.last_read),
                 updated_at = excluded.updated_at`,
              cid,
              u.device_id,
              u.id,
              seq,
              seq,
              now
            );
            return run(
              'UPDATE members SET last_read = MAX(last_read, ?), last_delivered = MAX(last_delivered, ?) WHERE conversation_id = ? AND user_id = ? AND last_read < ?',
              seq,
              seq,
              cid,
              u.id,
              seq
            );
          });
          if (changed.changes) {
            broadcast(memberIds(cid), { type: 'read', conversation: cid, seq });
          }
          return out({ ok: true });
        }

        if (m === 'POST' && action === 'upload') {
          const name = str(url.searchParams.get('name'), 180).replace(/[\x00-\x1f\x7f/\\]/g, '_');
          const clientId = str(url.searchParams.get('client_id'), 100);
          const requestedKind = url.searchParams.get('kind') === 'audio' ? 'audio' : 'file';
          const rawCaption = url.searchParams.get('caption') || '';
          const caption = rawCaption.trim().slice(0, 2000);
          const rawDuration = url.searchParams.get('duration_ms');
          const durationMs =
            rawDuration !== null && /^\d+$/.test(rawDuration)
              ? Math.min(3_600_000, Number(rawDuration))
              : null;

          if (!ALLOWED_EXT_RE.test(name)) {
            if (/\.(docm|xlsm|pptm|dotm|xltm|potm)$/i.test(name)) {
              fail(415, 'Documentos Office com macros (.docm/.xlsm/.pptm) são bloqueados por segurança');
            }
            fail(415, 'Tipo de arquivo não permitido');
          }

          const data = await readRaw(req, MAX_UPLOAD_BYTES);
          if (!data.length) fail(400, 'Arquivo vazio');

          const freshUser = must(req);
          getMember(freshUser, cid);
          const quotas = getOrgQuotas(freshUser.org_id);

          const ext = name.split('.').pop().toLowerCase();
          const declaredMime =
            requestedKind === 'audio' && ext === 'webm' ? 'audio/webm' : MIME_BY_EXT[ext];

          const inspection = inspectMagicBytes(data, declaredMime, {
            allowZip: Boolean(quotas.allow_zip_uploads)
          });
          if (!inspection.allowed) {
            audit(freshUser.org_id, freshUser.id, 'attachment.rejected', inspection.reason || 'mime');
            const reasonMessages = {
              OFFICE_MACRO_BLOCKED: 'Documento Office com macro ou conteúdo ativo bloqueado por segurança',
              ODF_MACRO_BLOCKED: 'Documento LibreOffice com macro/script bloqueado por segurança',
              ZIP_DISABLED_BY_POLICY: 'Envio de arquivos .zip está desativado pelo administrador',
              ZIP_DANGEROUS_ENTRY_BLOCKED: 'Arquivo .zip bloqueado por conter executáveis, scripts ou macros',
              ZIP_HIDDEN_EXECUTABLE_BLOCKED: 'Arquivo .zip bloqueado por conter executável oculto',
              ZIP_PATH_TRAVERSAL_BLOCKED: 'Arquivo .zip inválido (caminho inseguro detectado)',
              ZIP_BOMB_BLOCKED: 'Arquivo .zip bloqueado por tamanho descompactado excessivo',
              INVALID_JSON: 'Arquivo .json inválido'
            };
            fail(
              415,
              reasonMessages[inspection.reason] || 'Conteúdo não corresponde ao tipo permitido'
            );
          }

          const scan = scanAttachment(data, inspection.detectedMime, env);
          if (!scan.clean) {
            audit(freshUser.org_id, freshUser.id, 'attachment.blocked', scan.reason || scan.status);
            fail(422, 'Arquivo bloqueado pela verificação de segurança');
          }

          const existing = get(
            'SELECT * FROM messages WHERE sender_id = ? AND client_id = ?',
            freshUser.id,
            clientId
          );
          if (existing) {
            if (existing.conversation_id !== cid) fail(409, 'Identificador repetido');
            return out(existing);
          }

          if (quotas.used_bytes + data.length > quotas.quota_bytes) {
            fail(413, 'Cota de armazenamento da organização atingida');
          }

          const aid = id();
          const filePath = join(files, aid);
          writeFileSync(filePath, data, { flag: 'wx', mode: 0o600 });

          let result;
          try {
            result = insertMessage(freshUser, cid, caption, clientId, {
              kind: requestedKind,
              attachment: {
                id: aid,
                name,
                size: data.length,
                mime: inspection.detectedMime,
                scanStatus: scan.status,
                sha256: sha256Hex(data),
                durationMs
              }
            });
          } catch (err) {
            try {
              unlinkSync(filePath);
            } catch {
              // Ignore cleanup failure
            }
            throw err;
          }

          if (!result.created) {
            try {
              unlinkSync(filePath);
            } catch {
              // Ignore cleanup failure
            }
            return out(result.message, 200);
          }

          notifyChange(cid);
          return out(result.message, 201);
        }

        if (m === 'POST' && action === 'meet') {
          const inviteUrl = meetInvite(getOrgIntegrations(u.org_id));
          const roomId = new URL(inviteUrl).searchParams.get('room');
          audit(u.org_id, u.id, 'integration.meet_invite', cid);
          return out({
            url: inviteUrl,
            room_id: roomId,
            warning:
              'Link externo do Maia Meet; o acesso à sala depende do Maia Meet e não autentica via Work.'
          });
        }
      }

      // Private attachment download (missing file returns 404, never 500)
      if (m === 'GET' && /^\/api\/attachments\/[a-f0-9-]+$/.test(p)) {
        const aid = p.split('/').pop();
        const a = get(
          'SELECT a.*, x.conversation_id FROM attachments a JOIN messages x ON x.id = a.message_id WHERE a.id = ?',
          aid
        );
        if (!a) fail(404, 'Arquivo não encontrado');
        getMember(u, a.conversation_id);
        const filePath = join(files, aid);
        let st;
        try {
          st = statSync(filePath);
        } catch {
          fail(404, 'Arquivo não encontrado');
        }
        if (!st.isFile()) fail(404, 'Arquivo não encontrado');
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': st.size,
          'Content-Disposition':
            "attachment; filename*=UTF-8''" +
            encodeURIComponent(a.name).replace(/['()*]/g, (ch) => '%' + ch.charCodeAt(0).toString(16))
        });
        const stream = createReadStream(filePath);
        stream.on('error', () => {
          if (!res.headersSent) out({ error: 'Arquivo não encontrado' }, 404);
          else res.destroy();
        });
        return stream.pipe(res);
      }

      // Maia Remote direct URL handoff
      if (m === 'POST' && p === '/api/integrations/remote') {
        const b = await readJson(req);
        const digits = normalizeRemoteAddress(b.address);
        const inviteUrl = remoteInvite(getOrgIntegrations(u.org_id), b.address);
        audit(u.org_id, u.id, 'integration.remote_request', digits || 'invalid');
        return out({
          url: inviteUrl,
          address: digits,
          warning:
            'A sessão depende de aprovação explícita no dispositivo destino no Maia Remote. O Maia ID do Work não é o endereço do computador.'
        });
      }

      // Private per-user Maia Chat history
      if (m === 'GET' && p === '/api/integrations/chat/history') {
        return out(
          all(
            'SELECT id, prompt, answer, created FROM ai_history WHERE user_id = ? AND org_id = ? ORDER BY created DESC LIMIT 30',
            u.id,
            u.org_id
          )
        );
      }

      if (m === 'DELETE' && p === '/api/integrations/chat/history') {
        run('DELETE FROM ai_history WHERE user_id = ? AND org_id = ?', u.id, u.org_id);
        audit(u.org_id, u.id, 'integration.chat_history_cleared', u.id);
        return out({ ok: true });
      }

      // Maia Chat non-streaming
      if (m === 'POST' && p === '/api/integrations/chat') {
        const b = await readJson(req);
        const prompt = str(b.prompt, MAX_MESSAGE_CHARS);
        const saveHistory = b.save_history !== false;
        const cfg = getOrgIntegrations(u.org_id);
        if (aiBusy.has(u.id)) fail(429, 'Aguarde a resposta anterior');
        aiBusy.add(u.id);
        try {
          const answer = await askMaia(cfg, prompt);
          if (saveHistory && answer) {
            run(
              'INSERT INTO ai_history(id, org_id, user_id, prompt, answer, created) VALUES(?,?,?,?,?,?)',
              id(),
              u.org_id,
              u.id,
              prompt,
              answer,
              Date.now()
            );
          }
          audit(u.org_id, u.id, 'integration.chat', 'single');
          return out({ answer });
        } finally {
          aiBusy.delete(u.id);
        }
      }

      // Maia Chat SSE streaming
      if (m === 'POST' && p === '/api/integrations/chat/stream') {
        const b = await readJson(req);
        const prompt = str(b.prompt, MAX_MESSAGE_CHARS);
        const saveHistory = b.save_history !== false;
        const cfg = getOrgIntegrations(u.org_id);
        if (!cfg.chat_enabled) {
          fail(503, 'Maia Chat não configurado');
        }
        if (aiBusy.has(u.id)) fail(429, 'Aguarde a resposta anterior');
        aiBusy.add(u.id);

        const controller = new AbortController();
        res.on('close', () => {
          if (!res.writableEnded) controller.abort();
        });

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no'
        });

        try {
          const fullAnswer = await streamMaia(cfg, prompt, {
            signal: controller.signal,
            onDelta(delta) {
              if (!res.writableEnded) {
                res.write(`data: ${JSON.stringify({ delta })}\n\n`);
              }
            }
          });
          if (saveHistory && fullAnswer) {
            run(
              'INSERT INTO ai_history(id, org_id, user_id, prompt, answer, created) VALUES(?,?,?,?,?,?)',
              id(),
              u.org_id,
              u.id,
              prompt,
              fullAnswer,
              Date.now()
            );
          }
          audit(u.org_id, u.id, 'integration.chat', 'stream');
          if (!res.writableEnded) {
            res.write('data: [DONE]\n\n');
            res.end();
          }
        } catch (err) {
          if (!controller.signal.aborted && !res.writableEnded) {
            res.write(
              `data: ${JSON.stringify({ error: err.status ? err.message : 'Maia Chat indisponível' })}\n\n`
            );
            res.write('data: [DONE]\n\n');
            res.end();
          }
        } finally {
          aiBusy.delete(u.id);
        }
        return;
      }

      // Maia RAG explicitly disabled until per-document ACL enforcement is tested
      if (p === '/api/integrations/rag') {
        assertRagDisabled();
      }

      fail(404, 'Não encontrado');
    } catch (e) {
      if (!res.headersSent) {
        const headers = e.retryAfter ? { 'Retry-After': String(e.retryAfter) } : {};
        out({ error: e.status ? e.message : 'Erro interno' }, e.status || 500, headers);
      } else {
        res.destroy();
      }
      if (!e.status) console.error('Internal error:', e.code || e.name);
    }
  });

  server.requestTimeout = 35_000;
  server.headersTimeout = 10_000;

  server.on('upgrade', (req, socket, head) => {
    const u = auth(req);
    if (
      req.url !== '/ws' ||
      req.headers.origin !== origin ||
      !u ||
      u.device_locked_at ||
      peers.size >= 500
    ) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const peer = { req, user: u, alive: true };
      peers.set(ws, peer);
      ws.on('pong', () => {
        peer.alive = true;
      });
      ws.on('message', () => ws.close(1008, 'Receive-only'));
      ws.on('error', () => ws.terminate());
      ws.on('close', () => {
        peers.delete(ws);
        if (!closing) broadcast(orgUserIds(u.org_id), { type: 'presence' });
      });
      ws.send(JSON.stringify({ type: 'ready' }));
      broadcast(orgUserIds(u.org_id), { type: 'presence' });
    });
  });

  server.on('close', () => {
    closing = true;
    clearInterval(rateTimer);
    for (const t of callTimers.values()) clearTimeout(t);
    callTimers.clear();
    for (const ws of peers.keys()) ws.terminate();
    peers.clear();
    wss.close();
    db.close();
  });

  return { server, db, origin };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const { server } = createApp();
  server.listen(Number(process.env.PORT || 3085), process.env.HOST || '127.0.0.1', () => {
    console.log('Maia Work listening');
  });
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => server.close(() => process.exit(0)));
  }
}
