# Maia Work — instructions for Antigravity and Codex
## Mission
Ship a reliable internal communication MVP for EcoSystem, using Maia ecosystem services rather than replacing them. First keep current Node 24, HTML/CSS/ES modules, native SQLite, ws and systemd/Nginx. No React, Docker, external Meta API, extra DB or ORM without owner approval and ADR. Use Portuguese UI, English code/docs.
## Required workflow
1. Read README, SECURITY, docs/UPSTREAM-AUDIT, ARCHITECTURE, PILOT, contracts and ROADMAP.
2. Run npm ci and npm test. Inspect actual code; distinguish verified implementation from roadmap. Use private test data.
3. Work in one small issue-specific branch; preserve API and migrations. Add tests reproducing the failure before fixing. Run npm test; add integration/e2e tests for any new behavior. Record test output and limitations.
4. Antigravity: focus on functional UI, responsive behavior, and missing acceptance scenarios. Do not replace validated persistence/authorization to simplify UI.
5. Codex: inspect diff for tenancy leaks, revocation, async races, path traversal, upload size, XSS, CSRF, WS backpressure, history/order, idempotency and failure recovery. Review every new dependency and license. Never claim tests ran if they did not.
## Non-negotiable invariants
- User organizational identity and membership must be server-derived. All endpoints, WS fanout, attachment operations and integration calls enforce permission. No user IDs in cookie; no secrets in localStorage or git.
- Public 9-digit Work identifier is not authentication or Remote address. Activation codes are random, hashed, expiring, single-use; device credentials revocable. Keep TLS and exact origin checks. Never turn off checks to unblock a demo.
- Commit message before event. Duplicate client_id must not insert two messages. Reconnect must support full cursor replay; test disconnect during commit/event.
- No unsafe innerHTML with user data; no inline scripts. No private shell cache. Keep UI accessible and visually distinct from WhatsApp.
- Files private and download-only, names generated on server, validate size/content; add quotas and scanner. No upload directly to public client directory.
- Chat sends only explicit prompts; RAG disabled until ACL enforcement tested. Remote consent not bypassed; Meet link is not authentication.
- Preserve upstream license and modified-file attribution. No GitHub push, production deploy, external messaging or actual staff data unless Roberto explicitly authorizes.
## Ordered backlog
P0: add browser E2E and tests for rate limits, concurrent revoke, stale session, upload disguise, large requests, missing file, reconnect/pagination; fix failures. Add versioned migrations and real backup restore. Add per-company quotas, attachment scanner and shared-PC lock; validate deployment on Linux.
P1: editable group membership, per-device delivery/read semantics, robust cursor replay and retries, audio recording, admin UX, search, retention and monitoring.
P2: contract tests against pinned Meet/Remote/Chat, calls and consent UI, push, streamed AI. RAG permission model with negative tests before switch.
P3: evaluate load evidence before Postgres, redis or object storage. Document upgrade and rollback.
## Definition of done
Tests pass on Node 24; show actual outputs. Document API changes, data migration, rollback and known gaps. Include a manual pilot acceptance step. No secrets or real records in commits. A working demo is not a production certification.
