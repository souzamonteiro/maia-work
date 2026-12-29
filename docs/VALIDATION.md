# Validation record — 2026-12-28
Actual execution in Node v24.24.0, npm 11.21.3. `npm ci/install`: ws 8.23.4 installed; npm audit --omit=dev reported zero known vulnerabilities at execution time (not a security certification). All JS syntax checks passed.

- Real HTTP and WebSocket integration test passed: enrollment, one-time code, contacts, missing auth, cross-tenant and non-member denial, CSRF origin denial, direct conversation deduplication, notification, message deduplication, unread/read, private attachment download, disabled and revoked devices, wrong attachment type and RAG gate.
- Integration contract test passed (mocked Chat API), Meet and Remote URL construction.
- SQLite reopen persistence and integrity check passed.
- Browser smoke test supplied (`python tests/browser-smoke.py` with Playwright Chromium installed). Attempt in current environment failed BEFORE browser launch: system Chromium wrapper pointed to missing executable. Browser behavior, mobile layout, actual HTTPS and real services remain unverified.
- Not tested: production deployment, real employee data, upstream service live calls, stress/concurrency/backup restoration, push, antivirus, real browser PWA install.
