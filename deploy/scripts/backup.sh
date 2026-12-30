#!/bin/sh
set -eu
[ "$#" = 2 ] || { echo "Usage (service stopped): backup.sh DATA_DIR /absolute/new-backup.tar.gz"; exit 1; }
src=$(cd "$1" && pwd)
case "$2" in /*) ;; *) echo "Use absolute archive path"; exit 1;; esac
[ ! -e "$2" ] || { echo "Archive exists"; exit 1; }
case "$2" in "$src"/*) echo "Archive must be outside data directory"; exit 1;; esac
[ -f "$src/work.sqlite" ] || { echo "Missing work.sqlite"; exit 1; }
umask 077
# Checkpoint WAL cleanly before archiving if node is available.
if command -v node >/dev/null 2>&1; then
  node -e "import('node:sqlite').then(({DatabaseSync})=>{const db=new DatabaseSync(process.argv[1]);db.exec('PRAGMA wal_checkpoint(TRUNCATE)');const r=db.prepare('PRAGMA integrity_check').get();db.close();if(r.integrity_check!=='ok')process.exit(1)})" "$src/work.sqlite"
fi
tar -czf "$2" -C "$src" .
tar -tzf "$2" >/dev/null
echo "Backup created and verified: $2 (encrypt before offsite storage and test restore)."
