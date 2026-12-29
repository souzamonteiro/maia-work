#!/bin/sh
set -eu
[ "$#" = 2 ] || { echo "Usage (service stopped): backup.sh DATA_DIR /absolute/new-backup.tar.gz"; exit 1; }
src=$(cd "$1" && pwd)
case "$2" in /*) ;; *) echo "Use absolute archive path"; exit 1;; esac
[ ! -e "$2" ] || { echo "Archive exists"; exit 1; }
case "$2" in "$src"/*) echo "Archive must be outside data directory"; exit 1;; esac
[ -f "$src/work.sqlite" ] || { echo "Missing work.sqlite"; exit 1; }
umask 077
tar -czf "$2" -C "$src" .
tar -tzf "$2" >/dev/null
echo "Backup created; encrypt and test restore."
