# HTTP contract v0.1
All paths under /api except /ws and public shell. JSON except raw upload/download. Every mutation requires exact Origin. Session via cookie maia_session. UTC epoch milliseconds. IDs opaque UUIDs except public 9 digits. Errors {"error":"message"} with 400/401/403/404/409/413/415/429/502/503. 201 on create.

|Method/path|Body/query|Result|
|---|---|---|
|GET /health|-|status|
|POST /activate|code,label|ok + Set-Cookie|
|GET /me|-|id,name,address,role,department,organization,integrations|
|POST /logout|{}|ok + cleared cookie|
|GET /contacts|-|id,name,address,department,online[]|
|GET /devices|-|id,label,created,expires,revoked,current[]|
|POST /devices/revoke|id|ok|
|GET /admin/users|-|org users including email/phone, admin only|
|POST /admin/users|name,email,phone?,department?|id,code|
|POST /admin/activate|id|code|
|POST /admin/disable|id|ok|
|GET /conversations|-|id,type,title,unread,latest[]|
|POST /conversations|type direct/group,members[] user IDs,title for group|id|
|GET /conversations/{id}/messages|after or before sequence (optional), limit fixed 100|seq,id,conversation_id,sender_id,client_id,body,created,sender,attachment info,read_count[]|
|POST /conversations/{id}/messages|body,client_id|message|
|POST /conversations/{id}/read|seq|ok|
|POST /conversations/{id}/upload|name,client_id query; raw body ≤10 MiB|message|
|GET /attachments/{id}|-|private binary download|
|POST /conversations/{id}/meet|{}|url,warning|
|POST /integrations/remote|address (Remote ID)|url|
|POST /integrations/chat|prompt|answer|
|POST /integrations/rag|not supported|503|

Client generates stable UUID client_id for retries within one sender. Server deduplicates. Work numeric user ID does not grant access, and group/direct members are fixed for 0.1.0. Code issuance returns secret once; admin conveys it privately. Integration credentials are never returned.
