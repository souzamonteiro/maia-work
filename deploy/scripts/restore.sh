#!/bin/sh
set -eu
[ "$#" = 2 ] || { echo "Usage: restore.sh /absolute/backup.tar.gz /absolute/empty-target-dir"; exit 1; }
archive="$1"
target="$2"
[ -f "$archive" ] || { echo "Archive not found: $archive"; exit 1; }
case "$target" in /*) ;; *) echo "Use absolute target directory path"; exit 1;; esac

if [ -e "$target" ]; then
  if [ ! -d "$target" ] || [ -n "$(ls -A "$target" 2>/dev/null)" ]; then
    echo "Target directory must not exist or must be empty: $target"
    exit 1
  fi
else
  mkdir -p "$target"
fi

chmod 700 "$target"
umask 077
tar -xzf "$archive" -C "$target"

[ -f "$target/work.sqlite" ] || { echo "Restored archive missing work.sqlite"; exit 1; }
chmod 600 "$target/work.sqlite"
[ -d "$target/files" ] && chmod 700 "$target/files" || true

# Verify SQLite integrity and confirm every attachment row has a file on disk.
node - "$target/work.sqlite" "$target/files" <<'EOF'
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const [dbPath, filesDir] = process.argv.slice(2);
const db = new DatabaseSync(dbPath);
try {
  const integrity = db.prepare('PRAGMA integrity_check').get();
  if (integrity?.integrity_check !== 'ok') {
    console.error('SQLite integrity_check failed:', integrity);
    process.exit(1);
  }
  const rows = db.prepare('SELECT id, name FROM attachments').all();
  let missing = 0;
  for (const row of rows) {
    if (!existsSync(join(filesDir, row.id))) {
      console.error(`Missing attachment file: ${row.id} (${row.name})`);
      missing += 1;
    }
  }
  if (missing > 0) {
    console.error(`Restore verification failed: ${missing} missing attachment file(s).`);
    process.exit(1);
  }
  const counts = {
    orgs: db.prepare('SELECT count(*) AS n FROM organizations').get().n,
    users: db.prepare('SELECT count(*) AS n FROM users').get().n,
    messages: db.prepare('SELECT count(*) AS n FROM messages').get().n,
    attachments: rows.length
  };
  console.log('Restore verified OK:', JSON.stringify(counts));
} finally {
  db.close();
}
EOF
