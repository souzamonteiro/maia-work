# Security and release gate
Report issues privately to the repository owner, not in public logs. No real employee data until owner approves pilot, backup restore, retention and consent.

## Controls in initial release
- TLS required except explicit loopback dev mode; same-origin mutation and WS origin checks; HttpOnly SameSite=Strict cookie; Secure under HTTPS.
- 256-bit opaque activation/session secrets, SHA-256 stored digests, single-use activation expires in 15 min, 30-day device credentials. Address is public ID not credential. Admin issues codes out of band, never log or forward via public channels.
- Parameterized SQL, tenant/member authorization, admin role, disabled-account checks, session revalidation before WS broadcast and heartbeat, frame/body limits, rate limits, prepared SQL, text DOM rendering and CSP.
- Private attachment directory, generated file names, extension and signature allowlist, downloads only as octet-stream/attachment, no executable/SVG/HTML; no antivirus yet.
- No browser upstream credentials; no implicit disclosure of messages to LLM; RAG disabled. Remote does not bypass its own confirmation.

## Remaining risks / required pre-pilot actions
- Single host and local disk, no E2EE; server administrator can read stored data. Encrypt disk/backups, restrict OS access, access logs and retention. Privacy policy and legal review (LGPD). No compliance certification.
- Activation endpoint throttles by socket IP (proxy shares bucket); add Nginx per-client rate limits and validate trusted proxy policy. Per-user limits in memory reset on restart. Add quotas for bytes/disk and user/device count.
- Signature detection is not malware detection. Add scanner/quarantine before allowing general documents; PDF and media may contain hostile payloads. Do not use sensitive attachments until approved.
- Same-origin cookies are bearer credentials, not cryptographic device keys. Shared computers need OS profile separation and mandatory logout; implement screen lock/reauth/session rotation. All devices of a user share read status.
- No automated delete/retention, user reactivation, admin role management, mutable group membership, E2EE, security log export, per-user RAG authorization or MFA.
- Verify dependencies with npm audit in your network, browser e2e, concurrent sessions, large upload abuse, authorization fuzzing, recovery and load tests. Test real Nginx TLS, proxy and WS; test Android/iOS. No claim of penetration test.
- Meet URL is a capability link, not Work identity federation. Remote address is separate. Enforce consent and external service authorization; keep disabled until verified.
- RAG must enforce authorization before retrieval, not rely on model instructions. Separate tenant collections or enforce document ACL filters; malicious documents are untrusted text.
