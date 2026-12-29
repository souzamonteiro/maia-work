# Maia Work
**Internal communication for teams — messages, people, collaboration and Maia intelligence.**

Initial engineering release 0.1.0 (pre-production pilot candidate), prepared for EcoSystem. One responsive HTML/CSS/JavaScript PWA, Node.js 24, SQLite WAL and WebSocket. No Meta, WhatsApp or proprietary mobile account required. English engineering documentation; Portuguese initial UI.

## Quick start (macOS/Linux/Windows with Node 24)
```sh
npm ci
cp .env.example .env
npm run bootstrap -- "EcoSystem" "Administrador" admin@example.com
npm start
```
Open http://127.0.0.1:3085 and enter the CLI activation code within 15 minutes. Under Settings → Administration, create a second employee; enter their code in a different browser profile. Select Contacts → Conversar, or create a group. For a phone or another PC, configure HTTPS with the actual origin before use. Do NOT change HOST to a public address while in HTTP development mode.

```sh
npm test
```

## Implemented / not implemented
|Area|Status|
|---|---|
|Initial enrollment, hashed single-use code, 30-day HttpOnly cookie, unique 9-digit user ID, devices and revocation|Implemented|
|Company boundary, contact directory, admin enrollment and disable, fixed group membership|Implemented|
|Durable text, upload/download of allowlisted files ≤10 MiB, idempotent server requests, history and unread/read watermark|Implemented|
|WebSocket notifications, reconnect, online status (contact directory)|Implemented|
|PWA with public shell cache; offline message queue and background push|Shell implemented; offline messaging and push pending|
|Maia Meet room link and chat share; Remote consent flow via external app|URL adapters; no direct call signaling or native control implemented here|
|Maia Chat API|Optional one-question assistant, non-streaming; no persistent AI history|
|Maia RAG|Disabled interface (503); ACL integration required|
|Audio message recorder, editable group membership, explicit delivery ACK, edit/delete, search, E2EE, multi-instance|Roadmap|
|Production certification|Not done; review SECURITY.md and pilot checklist|

## Structure
- `client/`: web/PWA (no framework).
- `server/`: HTTP, SQLite, auth, messages, uploads, upstream adapters.
- `tests/`: real HTTP/WS integration and mocked upstream contract tests.
- `contracts/`: HTTP and event contracts.
- `deploy/`: Nginx, systemd, backup and Maia Edge guidance.
- `docs/`: design, audit, pilot, commercial roadmap and ADRs.

Start with [AGENTS.md](AGENTS.md), [Architecture](docs/ARCHITECTURE.md), [Upstream audit](docs/UPSTREAM-AUDIT.md), [Pilot](docs/PILOT.md), [Security](SECURITY.md), [Roadmap](ROADMAP.md).
The source is a new repository candidate; no GitHub repository has been created or modified. Review Apache-2.0 attribution and project publication terms before pushing.

```sh
git init -b main
git add .
git commit -m "Initial Maia Work MVP"
# gh repo create souzamonteiro/maia-work --private --source=. --remote=origin --push
```
