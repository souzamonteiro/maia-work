# Maia Work
**Internal communication for teams — messages, people, collaboration and Maia intelligence.**

Pilot-ready release **0.5.0** (P0 + P1 + P2 + v0.3/v0.4/v0.5 ecosystem integration), prepared for EcoSystem. One responsive HTML/CSS/JavaScript PWA (light & dark themes), Node.js 24, SQLite WAL with versioned migrations (`v1 → v5`), and WebSocket. Zero-CLI web onboarding (first-run company setup + self-service employee access requests with live 1-click admin approval and optional SMTP notifications), **Maia IA as a real assistant contact/chat**, **embedded Maia Meet conference rooms**, **Maia Remote hub**, and **admin company/integrations editor**. No Meta, WhatsApp, or proprietary mobile account required. English engineering documentation; Portuguese UI.

## Quick start (macOS/Linux/Windows with Node 24)
```sh
npm ci
cp .env.example .env
npm start
```
Open `http://127.0.0.1:3085` (or `https://work.maiaplatform.org` behind Nginx/Maia Edge) and complete **Configuração inicial da empresa** directly in the browser — no CLI required. Then open a second browser profile or phone, fill in full name, email, and phone under **Solicitar acesso**, and click **Aprovar** in the admin's real-time **Aprovações** banner: the new device automatically enters with its permanent 9-digit Maia ID. *(CLI `npm run bootstrap` and manual one-time codes remain available as fallback.)*

```sh
npm test           # 28 integration, security, onboarding, ecosystem, load & contract tests
npm run test:e2e   # Real headless Chromium zero-CLI desktop + mobile E2E test
npm run migrate    # Run pending SQLite schema migrations explicitly
npm run retention  # Enforce per-org retention_days & clean orphan files (supports --dry-run)
```

## Implemented / roadmap status
|Area|Status|
|---|---|
|Enrollment, hashed single-use 15-min code, 30-day HttpOnly cookie, session rotation, unique 9-digit Work ID, devices & revocation|Implemented|
|Shared-PC screen lock (optional scrypt PIN, inactivity auto-lock, server-side `423 Locked` + WS close)|Implemented|
|Company boundary, contact directory with live presence, admin create/disable/reactivate/role management, org quotas & audit log (JSON + CSV)|Implemented|
|Editable group membership (rename, add/remove members, leave, owner auto-promotion, immediate access revocation)|Implemented|
|Durable text, replies/quotes, edits, soft delete (with physical attachment purge), upload/download of allowlisted files ≤10 MiB, attachment scanner (heuristics + optional `SCANNER_CMD`), idempotent requests & client retry queue|Implemented|
|Audio message recorder (`MediaRecorder`), safe authenticated Blob audio & image previews (downloads remain `application/octet-stream`)|Implemented|
|Per-device delivery & read receipts (`delivered_count`, `read_count`), cursor replay (`?after=`), backward pagination (`?before=` + `X-Has-More`), typing indicators, scoped message search|Implemented|
|Versioned SQLite migrations (`v1 → v3`), retention pruning CLI, verified `backup.sh` & `restore.sh` scripts, concurrency/load benchmark (p50/p95)|Implemented|
|Responsive light/dark PWA with public shell cache (`sw.js`) & opt-in privacy-safe browser notifications|Implemented; background Web Push (closed browser) pending|
|Maia Meet call invitations (ringing/accept/decline/missed/ended + 32-char room ID matching upstream contract)|Implemented + pinned contract tests|
|Maia Remote workstation binding & strict target-only in-chat consent handoff (`/?connect=`)|Implemented + pinned contract tests|
|Maia Chat API (non-streaming + SSE streaming, opt-in manual message prefill, private per-user history, `rag_enabled: false`)|Implemented + mocked SSE contract tests|
|Maia RAG|Explicitly disabled (`503`); see [docs/RAG-ACL-DESIGN.md](docs/RAG-ACL-DESIGN.md)|
|Web Push (closed browser), E2EE, multi-instance Postgres/Redis/object storage|Roadmap (P3)|
|Production certification|Not done; review [SECURITY.md](SECURITY.md) and [docs/PILOT.md](docs/PILOT.md)|

## Structure
- `client/`: responsive zero-framework PWA (`index.html`, `theme.js`, `style.css`, `app.js`, `sw.js`).
- `server/`: HTTP/WS server, versioned SQLite migrations, identity/PIN, magic-byte & scanner, retention, upstream adapters.
- `tests/`: real HTTP/WS integration, P0 security, P1 features, P2 upstream contracts, v3 features, concurrency/load benchmark, and headless Chromium E2E.
- `contracts/`: HTTP, OpenAPI 3.1, and AsyncAPI WebSocket contracts.
- `deploy/`: Nginx, systemd, verified backup/restore scripts, and Maia Edge guidance.
- `docs/`: architecture, upstream audit, pilot checklist, validation record, RAG ACL design, and ADRs.

Start with [AGENTS.md](AGENTS.md), [Architecture](docs/ARCHITECTURE.md), [Upstream audit](docs/UPSTREAM-AUDIT.md), [Pilot](docs/PILOT.md), [Security](SECURITY.md), [Validation](docs/VALIDATION.md), [Roadmap](ROADMAP.md).
Review Apache-2.0 attribution ([NOTICE](NOTICE)) and project publication terms before pushing.
