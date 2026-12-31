import { readdirSync, unlinkSync, existsSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openDb, transaction } from './db.js';

/**
 * Enforces per-organization retention_days and reconciles orphan attachment files.
 * Only organizations with retention_days > 0 have old messages pruned.
 */
export function pruneRetention(db, filesDir, { now = Date.now(), dryRun = false } = {}) {
  const dir = resolve(filesDir);
  const orgs = db
    .prepare(
      `SELECT o.id, o.name, s.retention_days
       FROM organizations o
       JOIN org_settings s ON s.org_id = o.id
       WHERE s.retention_days > 0`
    )
    .all();

  const summary = {
    dryRun,
    organizationsChecked: orgs.length,
    messagesDeleted: 0,
    attachmentsDeleted: 0,
    orphanFilesRemoved: 0
  };

  const filesToDelete = [];

  for (const org of orgs) {
    const cutoff = now - org.retention_days * 86_400_000;
    const expiredMessages = db
      .prepare(
        `SELECT m.id, a.id AS attachment_id
         FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
         LEFT JOIN attachments a ON a.message_id = m.id
         WHERE c.org_id = ? AND m.created < ?`
      )
      .all(org.id, cutoff);

    if (!expiredMessages.length) continue;

    summary.messagesDeleted += expiredMessages.length;
    for (const row of expiredMessages) {
      if (row.attachment_id) {
        summary.attachmentsDeleted += 1;
        filesToDelete.push(row.attachment_id);
      }
    }

    if (!dryRun) {
      transaction(db, () => {
        const delAtt = db.prepare('DELETE FROM attachments WHERE message_id = ?');
        const delMsg = db.prepare('DELETE FROM messages WHERE id = ?');
        for (const row of expiredMessages) {
          if (row.attachment_id) delAtt.run(row.id);
          delMsg.run(row.id);
        }
        db.prepare(
          'INSERT INTO audit(org_id, actor_id, event, target, created) VALUES(?,?,?,?,?)'
        ).run(
          org.id,
          'system',
          'retention.pruned',
          `messages=${expiredMessages.length}`,
          now
        );
      });
    }
  }

  if (!dryRun) {
    for (const aid of filesToDelete) {
      const p = join(dir, aid);
      try {
        if (existsSync(p)) unlinkSync(p);
      } catch {
        // Ignore already-missing files during retention cleanup.
      }
    }
  }

  // Reconcile orphan files on disk that have no corresponding attachments row.
  if (existsSync(dir)) {
    const known = new Set(db.prepare('SELECT id FROM attachments').all().map((r) => r.id));
    for (const entry of readdirSync(dir)) {
      if (!known.has(entry)) {
        summary.orphanFilesRemoved += 1;
        if (!dryRun) {
          try {
            unlinkSync(join(dir, entry));
          } catch {
            // Ignore race if file already removed.
          }
        }
      }
    }
  }

  return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const dryRun = process.argv.includes('--dry-run');
  const db = openDb(process.env.DB_PATH || 'data/work.sqlite');
  const filesDir = process.env.FILES_PATH || 'data/files';
  try {
    const result = pruneRetention(db, filesDir, { dryRun });
    console.log(JSON.stringify(result, null, 2));
  } finally {
    db.close();
  }
}
