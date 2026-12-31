// Versioned SQLite schema migrations for Maia Work.
import { readFileSync } from 'node:fs';

const SCHEMA_V1_URL = new URL('./schema.sql', import.meta.url);

function hasColumn(db, table, column) {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all();
  return rows.some((row) => row.name === column);
}

export const LATEST_SCHEMA_VERSION = 5;

export const MIGRATIONS = [
  {
    version: 1,
    name: 'initial-mvp-schema',
    up(db) {
      db.exec(readFileSync(SCHEMA_V1_URL, 'utf8'));
    }
  },
  {
    version: 2,
    name: 'quotas-receipts-groups-lock-scanner-search',
    up(db) {
      // Organization quotas & retention (separate table preserves v1 organizations column layout)
      db.exec(`
        CREATE TABLE IF NOT EXISTS org_settings(
          org_id TEXT PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
          quota_bytes INTEGER NOT NULL DEFAULT 1073741824,
          max_users INTEGER NOT NULL DEFAULT 250,
          max_devices_per_user INTEGER NOT NULL DEFAULT 10,
          retention_days INTEGER NOT NULL DEFAULT 0
        );
      `);

      // Devices: activity timestamp & shared-PC screen lock / PIN
      if (!hasColumn(db, 'devices', 'last_seen')) {
        db.exec('ALTER TABLE devices ADD COLUMN last_seen INTEGER NOT NULL DEFAULT 0');
      }
      if (!hasColumn(db, 'devices', 'locked_at')) {
        db.exec('ALTER TABLE devices ADD COLUMN locked_at INTEGER');
      }
      if (!hasColumn(db, 'devices', 'pin_hash')) {
        db.exec('ALTER TABLE devices ADD COLUMN pin_hash TEXT');
      }

      // Members: group roles, delivery watermark & join timestamp
      if (!hasColumn(db, 'members', 'role')) {
        db.exec("ALTER TABLE members ADD COLUMN role TEXT NOT NULL DEFAULT 'member'");
      }
      if (!hasColumn(db, 'members', 'last_delivered')) {
        db.exec('ALTER TABLE members ADD COLUMN last_delivered INTEGER NOT NULL DEFAULT 0');
      }
      if (!hasColumn(db, 'members', 'joined_at')) {
        db.exec('ALTER TABLE members ADD COLUMN joined_at INTEGER NOT NULL DEFAULT 0');
      }

      // Backfill existing read watermarks as delivered too
      db.exec('UPDATE members SET last_delivered = last_read WHERE last_delivered < last_read');

      // Per-device delivery and read receipts
      db.exec(`
        CREATE TABLE IF NOT EXISTS device_receipts(
          conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
          device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          last_delivered INTEGER NOT NULL DEFAULT 0,
          last_read INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY(conversation_id, device_id)
        );
        CREATE INDEX IF NOT EXISTS device_receipts_conv_user
          ON device_receipts(conversation_id, user_id);
      `);

      // Messages: kind (text | file | audio | system)
      if (!hasColumn(db, 'messages', 'kind')) {
        db.exec("ALTER TABLE messages ADD COLUMN kind TEXT NOT NULL DEFAULT 'text'");
      }
      // Backfill existing attachment messages as 'file'
      db.exec(`
        UPDATE messages
        SET kind = 'file'
        WHERE kind = 'text' AND id IN (SELECT message_id FROM attachments)
      `);

      // Attachments: scanner metadata, sha256, optional audio duration
      if (!hasColumn(db, 'attachments', 'scan_status')) {
        db.exec("ALTER TABLE attachments ADD COLUMN scan_status TEXT NOT NULL DEFAULT 'clean'");
      }
      if (!hasColumn(db, 'attachments', 'sha256')) {
        db.exec("ALTER TABLE attachments ADD COLUMN sha256 TEXT NOT NULL DEFAULT ''");
      }
      if (!hasColumn(db, 'attachments', 'duration_ms')) {
        db.exec('ALTER TABLE attachments ADD COLUMN duration_ms INTEGER');
      }

      // Audit index for efficient per-org reverse chronological export
      db.exec('CREATE INDEX IF NOT EXISTS audit_org_created ON audit(org_id, created DESC)');

      // Promote org admins (or first member) as owner in existing group conversations that lack an owner
      db.exec(`
        UPDATE members
        SET role = 'owner'
        WHERE conversation_id IN (SELECT id FROM conversations WHERE type = 'group')
          AND conversation_id NOT IN (SELECT conversation_id FROM members WHERE role = 'owner')
          AND user_id IN (SELECT id FROM users WHERE role = 'admin')
      `);
    }
  },
  {
    version: 3,
    name: 'edits-deletes-replies-calls-remote-consent-ai-history',
    up(db) {
      // Message editing, soft deletion, and same-conversation reply pointers
      if (!hasColumn(db, 'messages', 'edited_at')) {
        db.exec('ALTER TABLE messages ADD COLUMN edited_at INTEGER');
      }
      if (!hasColumn(db, 'messages', 'deleted_at')) {
        db.exec('ALTER TABLE messages ADD COLUMN deleted_at INTEGER');
      }
      if (!hasColumn(db, 'messages', 'reply_to_id')) {
        db.exec('ALTER TABLE messages ADD COLUMN reply_to_id TEXT REFERENCES messages(id) ON DELETE SET NULL');
      }

      // Maia Meet call invitation lifecycle (ringing -> active | declined | missed | ended)
      db.exec(`
        CREATE TABLE IF NOT EXISTS calls(
          id TEXT PRIMARY KEY,
          org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
          conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
          caller_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          room_id TEXT NOT NULL,
          room_url TEXT NOT NULL,
          mode TEXT NOT NULL DEFAULT 'video' CHECK(mode IN ('audio','video')),
          status TEXT NOT NULL DEFAULT 'ringing' CHECK(status IN ('ringing','active','declined','missed','ended')),
          created INTEGER NOT NULL,
          answered_at INTEGER,
          ended_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS calls_conv_status ON calls(conversation_id, status, created DESC);
      `);

      // User-registered Maia Remote workstations (strictly separate from Work 9-digit user ID)
      db.exec(`
        CREATE TABLE IF NOT EXISTS remote_devices(
          id TEXT PRIMARY KEY,
          org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          label TEXT NOT NULL,
          remote_address TEXT NOT NULL,
          created INTEGER NOT NULL,
          UNIQUE(user_id, remote_address)
        );
        CREATE INDEX IF NOT EXISTS remote_devices_user ON remote_devices(user_id);
      `);

      // Explicit in-chat Remote support consent requests (adds Work-level audit & approval before Maia Remote handoff)
      db.exec(`
        CREATE TABLE IF NOT EXISTS remote_requests(
          id TEXT PRIMARY KEY,
          org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
          conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
          requester_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          target_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          target_label TEXT NOT NULL DEFAULT '',
          target_remote_address TEXT NOT NULL DEFAULT '',
          reason TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','declined','expired')),
          created INTEGER NOT NULL,
          responded_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS remote_requests_conv ON remote_requests(conversation_id, created DESC);
      `);

      // Private per-user Maia Chat assistant history (explicit opt-in prompts only; never shared across users)
      db.exec(`
        CREATE TABLE IF NOT EXISTS ai_history(
          id TEXT PRIMARY KEY,
          org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          prompt TEXT NOT NULL,
          answer TEXT NOT NULL,
          created INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS ai_history_user_created ON ai_history(user_id, created DESC);
      `);
    }
  },
  {
    version: 4,
    name: 'self-service-access-requests',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS access_requests(
          id TEXT PRIMARY KEY,
          org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          email TEXT NOT NULL,
          phone TEXT NOT NULL DEFAULT '',
          department TEXT NOT NULL DEFAULT '',
          device_label TEXT NOT NULL DEFAULT 'Navegador',
          request_hash TEXT UNIQUE NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','claimed')),
          approved_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
          created INTEGER NOT NULL,
          expires INTEGER NOT NULL,
          responded_at INTEGER,
          responded_by TEXT REFERENCES users(id) ON DELETE SET NULL
        );
        CREATE INDEX IF NOT EXISTS access_requests_org_status ON access_requests(org_id, status, created DESC);
      `);
    }
  },
  {
    version: 5,
    name: 'org-profile-integrations-and-assistant-bot',
    up(db) {
      // Bot flag on users so Maia IA acts as a real contact/conversation without counting against human quotas
      if (!hasColumn(db, 'users', 'is_bot')) {
        db.exec('ALTER TABLE users ADD COLUMN is_bot INTEGER NOT NULL DEFAULT 0');
      }

      // Company profile metadata and admin-configurable integration endpoints in org_settings
      const orgCols = [
        ['cnpj', "TEXT NOT NULL DEFAULT ''"],
        ['email', "TEXT NOT NULL DEFAULT ''"],
        ['phone', "TEXT NOT NULL DEFAULT ''"],
        ['website', "TEXT NOT NULL DEFAULT ''"],
        ['address_line', "TEXT NOT NULL DEFAULT ''"],
        ['description', "TEXT NOT NULL DEFAULT ''"],
        ['meet_url', "TEXT NOT NULL DEFAULT ''"],
        ['remote_url', "TEXT NOT NULL DEFAULT ''"],
        ['chat_url', "TEXT NOT NULL DEFAULT ''"],
        ['chat_model', "TEXT NOT NULL DEFAULT ''"],
        ['chat_token', "TEXT NOT NULL DEFAULT ''"]
      ];
      for (const [col, def] of orgCols) {
        if (!hasColumn(db, 'org_settings', col)) {
          db.exec(`ALTER TABLE org_settings ADD COLUMN ${col} ${def}`);
        }
      }
    }
  },
  {
    version: 6,
    name: 'org-attachment-policy-allow-zip',
    up(db) {
      if (!hasColumn(db, 'org_settings', 'allow_zip_uploads')) {
        db.exec('ALTER TABLE org_settings ADD COLUMN allow_zip_uploads INTEGER NOT NULL DEFAULT 1');
      }
    }
  }
];

export function getSchemaVersion(db) {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version || 0);
}

export function applyMigrations(db) {
  let current = getSchemaVersion(db);
  const applied = [];

  for (const migration of MIGRATIONS) {
    if (migration.version <= current) continue;
    db.exec('BEGIN IMMEDIATE');
    try {
      migration.up(db);
      db.exec(`PRAGMA user_version = ${migration.version}`);
      db.exec('COMMIT');
      current = migration.version;
      applied.push({ version: migration.version, name: migration.name });
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  return { version: current, applied };
}
