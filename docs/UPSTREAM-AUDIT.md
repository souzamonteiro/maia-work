# Upstream source audit — 2026-12-28

Read-only shallow clones from github.com/souzamonteiro; actual source inspection, not merely repository descriptions. Scope: interfaces and relevant components, not exhaustive security audit or upstream execution. All four LICENSE files contain Apache-2.0; retained license and NOTICE. No change made to upstream.

|Project / checked commit|Files inspected|Finding / decision|
|---|---|---|
|[Maia Connect](https://github.com/souzamonteiro/maia-connect/tree/b2bb8ea41e7a9375ce68a6fcd7c54b772621c08c)|README.md; packages/persistence/src/database.ts; packages/media/src/mime.ts; apps/api/src/whatsapp-emulator-routes.ts; apps/web/public/ directory|SQLite WAL and transaction initialization directly adapted to JS; file magic check ported and extended. Emulator uses Meta Graph and signed webhook simulation with tenant-specific channels: do not reuse as corporate transport. Frontend concept only, original Work UI.|
|[Maia Remote](https://github.com/souzamonteiro/maia-remote/tree/8ef80aeabbb59ee1541a7d0547fba4d7b4791187)|README.md; server/src/registry.js; desktop/src/identity.js|Nine-digit cryptographic random address generation adapted. Desktop stores Ed25519 keypair in local file; browser is not desktop, use random hashed revocable session credentials instead. Remote link documented as /?connect=...; never equate Work ID with Remote device address.|
|[Maia Meet](https://github.com/souzamonteiro/maia-meet/tree/00ff55d2bc72f33439ed67c6bb53b01426f27d2d)|README.md; client/js/app.js; client/js/room.js|Client accepts room query parameter and share URL; generate unpredictable room link. README says working small-room mesh, SFU remains pre-alpha; do not promise SFU production readiness. No assumption that invite URL enforces Work membership.|
|[Maia Chat](https://github.com/souzamonteiro/maia-chat/tree/2df43ee20bd3db6850d549c218863fe4f41540ea)|README.md API, auth, RAG sections; server/routes/chat.js|OpenAI-compatible /v1/chat/completions; bearer scopes and rag_enabled flag. RAG configured deployment-wide; collection is not per-user ACL. Disable retrieval and avoid auto-forward of workplace conversation. API client lives on server; test with mock, not live credentials.|

## Reuse inventory
- server/db.js: Connect database constructor and immediate transaction pattern; adapted to functions, relational schema specific to Work.
- server/media.js: Connect inspectMagicBytes port, UTF-8 validation strengthened, WebM prefix added; still only classification, not malware screening.
- server/identity.js: Remote 9-digit random allocation adapted to DB uniqueness.
- server/integrations.js: contract-driven new implementation; no media engine imported.

## Validation backlog
1. Run current upstream tests in their own repositories; check versioned contracts for room access and invitations.
2. Keep Meet and Remote off by default; use restricted origin/tenant deployment and verify end-user consent.
3. Create scoped Chat token and test streaming, timeouts and key rotation against a test instance.
4. Audit Maia RAG source separately; design resource ACL/tenant filter before any enablement. No RAG source URL was supplied.
5. Re-audit changes by commit before updating; do not vendor whole repos, binaries or upstream dependencies.
