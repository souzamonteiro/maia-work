# ADR 0004 — Private file storage
Accepted. Random object names, metadata in DB, size and signature allowlist, authorized download. Files and DB are not a single transaction: crash orphan reconciliation needed. Stop service for consistent file + DB backup. Antivirus/quota before general deployment.
