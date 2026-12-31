# HTTP contract v0.5
All paths under `/api` except `/ws` and public shell (`/`, `/theme.js`, `/app.js`, `/style.css`, `/manifest.webmanifest`, `/sw.js`, `/icon*.png`). JSON except raw upload/download, CSV audit export, and SSE chat stream. Every non-GET/HEAD mutation requires exact `Origin`. Session via cookie `maia_session` (`HttpOnly; SameSite=Strict`; `Secure` under HTTPS, sliding renewal while active). Pending self-service onboarding uses temporary `HttpOnly` cookie `maia_pending_req`. UTC epoch milliseconds. IDs opaque UUIDs except public 9-digit Work address. Errors `{"error":"message"}` with `400/401/403/404/409/410/413/415/422/423/429/502/503`. `429` includes `Retry-After`. `423` indicates a screen-locked device. `201` on create.

|Method/path|Body/query|Result|
|---|---|---|
|GET /health|-|status,version,uptime_ms,schema_version,ws_peers|
|GET /setup/status|-|initialized,organization,mailer_configured|
|POST /setup|organization,name,email,phone?,label?|ok,organization,address + Set-Cookie (201; atomic one-time setup when 0 users exist, 409 thereafter)|
|POST /access-requests|name,email,phone,department?,label?|id,status,expires + Set-Cookie `maia_pending_req` (201; notifies online admins via WS)|
|GET /access-requests/status|-|pending/approved/rejected/none status for caller's `maia_pending_req` cookie|
|POST /access-requests/claim|{}|ok + Set-Cookie `maia_session` (single-use claim once approved by admin)|
|POST /access-requests/cancel|{}|ok + clears `maia_pending_req` cookie|
|POST /activate|code,label|ok + Set-Cookie (enforces per-user device quota)|
|GET /me|-|id,device_id,name,address,role,department,organization,locked,has_pin,pending_access_requests,integrations (allowed while locked)|
|POST /logout|{}|ok + cleared cookie (allowed while locked)|
|POST /device/rotate|{}|ok + rotated Set-Cookie (invalidates previous token and closes old WS)|
|POST /device/pin|pin (4-12 chars or empty to clear), current_pin?|ok,has_pin|
|POST /device/lock|{}|ok,locked (closes WS; blocks non-unlock endpoints with 423)|
|POST /device/unlock|pin?|ok,locked (rate-limited; allowed while locked)|
|GET /org|-|company profile (name,cnpj,email,phone,website,address_line,description)|
|PATCH /admin/org|name?,cnpj?,email?,phone?,website?,address_line?,description?|updated company profile (admin only)|
|GET /admin/integrations|-|meet_url,remote_url,chat_url,chat_model,has_chat_token,rag (admin only; token never returned)|
|PATCH /admin/integrations|meet_url?,remote_url?,chat_url?,chat_model?,chat_token?,clear_chat_token?|updated integrations + dynamic CSP `frame-src` (admin only)|
|GET /admin/integrations/chat-models|chat_url?|available models from Maia Chat `GET /v1/models` (admin only)|
|POST /assistant/conversation|{}|opens/creates private DM with org's `Maia IA` bot user (201)|
|POST /meet/instant|{}|ad-hoc Maia Meet room url,room_id (32-char hex),warning|
|GET /contacts|-|id,name,address,department,is_bot,online[] (includes `Maia IA` when Chat configured)|
|GET /devices|-|id,label,created,expires,revoked,last_seen,locked_at,current[]|
|POST /devices/revoke|id|ok (closes WS, writes audit)|
|GET /remote/devices|-|user's own registered Maia Remote workstations[]|
|POST /remote/devices|label,address (9 digits)|workstation (201; max 20 per user)|
|DELETE /remote/devices/{id}|-|ok|
|GET /admin/access-requests|-|pending and recent self-service access requests (admin only)|
|POST /admin/access-requests/{id}/approve|{}|ok,user_id,address,created_new_user,email_sent,fallback_code (admin only)|
|POST /admin/access-requests/{id}/reject|{}|ok,status (admin only)|
|GET /admin/users|-|org users including email/phone, admin only|
|POST /admin/users|name,email,phone?,department?|id,code (201; enforces org max_users quota)|
|POST /admin/activate|id|code|
|POST /admin/disable|id|ok (revokes devices, clears activations, closes WS)|
|POST /admin/enable|id|ok (reactivates member, enforces max_users)|
|POST /admin/role|id,role (`admin`\|`member`)|ok,id,role (prevents demoting last active admin)|
|GET /admin/quotas|-|used_bytes,quota_bytes,active_users,max_users,max_devices_per_user,retention_days,total_messages,total_attachments|
|PATCH /admin/quotas|quota_bytes?,max_users?,max_devices_per_user?,retention_days?|updated quotas|
|GET /admin/audit|limit?,before?,format=json\|csv|org audit events (CSV neutralizes spreadsheet formulas)|
|GET /search|q,conversation_id?,limit?|scoped search strictly within caller's non-deleted memberships in caller's org|
|GET /calls/active|-|ringing/active Maia Meet calls for caller's conversations[]|
|POST /calls/{id}/accept|{}|call,url,room_id|
|POST /calls/{id}/decline|{}|call|
|POST /calls/{id}/end|{}|call|
|POST /remote-requests/{id}/respond|decision (`approve`\|`decline`), device_id? or address?|request,url? (target user ONLY; 403 for all others)|
|GET /conversations|-|id,type,my_role,title,peer_id,member_count,unread,latest,last_body,last_kind,last_created,last_deleted_at,last_attachment[]|
|POST /conversations|type direct/group,members[] user IDs,title for group|id (201)|
|PATCH /conversations/{id}|title|id,title (group owner or org admin only)|
|GET /conversations/{id}/members|-|id,name,address,department,role,online,last_delivered,last_read,joined_at[]|
|POST /conversations/{id}/members|members[] user IDs|added[] (201; group owner or org admin only)|
|DELETE /conversations/{id}/members/{userId}|-|ok (self leave, or owner/admin remove; auto-promotes next owner)|
|GET /conversations/{id}/messages|after or before sequence (optional), limit 1..100|message[] + `X-Has-More: true\|false` header (`kind`, `edited_at`, `deleted_at`, `reply_to_id`, `delivered_count`, `read_count`, attachment metadata)|
|POST /conversations/{id}/messages|body,client_id,reply_to_id?|message (201; idempotent per sender+client_id; reply_to_id must be in same conversation)|
|PATCH /conversations/{id}/messages/{msgId}|body|updated message (author-only for non-deleted text messages)|
|DELETE /conversations/{id}/messages/{msgId}|-|ok,id,deleted_at (soft delete + physical attachment purge; author, group owner, or admin)|
|POST /conversations/{id}/delivered|seq|ok (per-device + per-member monotonic delivery receipt)|
|POST /conversations/{id}/read|seq|ok (per-device + per-member monotonic read receipt)|
|POST /conversations/{id}/typing|{}|ok (ephemeral rate-limited WS hint; never persisted)|
|POST /conversations/{id}/upload|name,client_id,kind?,duration_ms? query; raw body <=10 MiB|message (201, or 200 on duplicate client_id; magic-byte + scanner + org quota enforced)|
|POST /conversations/{id}/meet|{}|url,room_id (32-char hex compatible with Maia Meet),warning|
|POST /conversations/{id}/calls|mode (`audio`\|`video`)|call,url,room_id,warning (201; ringing timeout auto-marks missed)|
|POST /conversations/{id}/assistant-reply|{}|SSE stream of Maia IA reply inside caller's private Maia IA DM; commits durable bot message (`rag_enabled: false`)|
|GET /conversations/{id}/remote-requests|-|recent Remote consent requests in conversation[]|
|POST /conversations/{id}/remote-requests|target_user_id,reason?|request (201)|
|GET /attachments/{id}|-|private binary download (`application/octet-stream`, `Content-Disposition: attachment`; 404 if missing on disk)|
|POST /integrations/remote|address (9-digit Remote ID, spaces/hyphens accepted)|url,address,warning|
|GET /integrations/chat/history|-|caller's private AI history (last 30, strictly user-scoped)|
|DELETE /integrations/chat/history|-|ok (clears caller's private AI history)|
|POST /integrations/chat|prompt,save_history?|answer (non-streaming, `rag_enabled: false`)|
|POST /integrations/chat/stream|prompt,save_history?|SSE `text/event-stream` (`data: {"delta":"..."}` + `data: [DONE]`, `rag_enabled: false`)|
|POST /integrations/rag|not supported|503 (disabled until document ACL enforcement is verified)|
