# EcoSystem pilot checklist
## Before installing
- Agree with Elton on scope (text, groups, attachments; meeting/AI optional), who owns server and data, authorized devices, internal/external access, support and retention.
- Name two admins; no personal data in initial testing. For internal PCs that prohibit phones, provision with out-of-band codes. Shared PCs use distinct OS profiles, logout between users.
- Install Node 24, dedicated service account, TLS, backup destination, firewall. Test DNS and local HTTPS if offline WAN operation is required.
- Start with 5–10 representatives; do not load all staff immediately. Verify revocation and disabled employee access.
## Acceptance scenarios
1. Two browser profiles activate separately; re-open with no new login; revoke one and verify it cannot access.
2. Admin creates people, direct and group conversations; unauthorized user cannot see messages or download.
3. Send while recipient offline; reconnect, load history, unread and read watermark.
4. Attach approved PDF/image; wrong MIME and >10 MiB rejected; download requires membership.
5. Mobile portrait and desktop keyboard usability; PWA install; no expectation of messages in closed browser.
6. Backup while stopped, restore to separate empty test directory, compare DB integrity and attachment sample.
7. If enabled: Meet room link with two devices, Remote authorization and decline; Chat prompt with fake data only, RAG remains disabled.
## Pilot measures
Daily active users / enrolled, messages per active user, incident count, latency p50/p95 measured by test, failed uploads, support tickets, satisfaction interviews, time to acknowledge work request. Track weekly, avoid surveillance of private message content.
## Go/no-go
No serious privacy, access-control, recovery, or availability issue; written approval from Elton. Define actual thresholds with customer after baseline; collect only necessary metrics.
