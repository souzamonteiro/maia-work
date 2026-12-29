# Architecture
One process per pilot installation. SQLite remains source of truth; sockets only hint at committed changes. Deploy dedicated database/files per company first, despite tenant checks.

```mermaid
flowchart LR
  P[Desktop / mobile browser PWA] -->|HTTPS REST| N[Nginx / Maia Edge]
  P <-->|WSS change hints| N
  N --> W[Work Node process]
  W --> I[Identity and administration]
  W --> M[Messaging and membership]
  I --> D[(SQLite WAL)]
  M --> D
  M --> F[(Private files)]
  W -->|Restricted adapter| C[Maia Chat]
  P -. Room invite .-> V[Maia Meet]
  P -. Consent boundary .-> R[Maia Remote]
  C -. ACL required: disabled .-> K[Maia RAG]
```

```mermaid
erDiagram
 ORGANIZATIONS ||--o{ USERS : contains
 ORGANIZATIONS ||--o{ CONVERSATIONS : owns
 USERS ||--o{ DEVICES : activates
 USERS ||--o{ ACTIVATIONS : receives
 USERS ||--o{ MEMBERS : joins
 CONVERSATIONS ||--o{ MEMBERS : contains
 CONVERSATIONS ||--o{ MESSAGES : contains
 USERS ||--o{ MESSAGES : sends
 MESSAGES ||--o| ATTACHMENTS : includes
 MEMBERS {
   string conversation_id FK
   string user_id FK
   int last_read
 }
 MESSAGES {
   int seq PK
   string id UK
   string client_id
 }
```

```mermaid
sequenceDiagram
 participant A as Sender
 participant W as Work
 participant D as SQLite
 participant B as Recipient
 A->>W: POST message (client_id)
 W->>W: authenticate + verify membership
 W->>D: transaction INSERT or existing id
 D-->>W: commit
 W-->>A: 201 message
 W-->>B: WSS changed (if online)
 B->>W: GET history / after
 W-->>B: durable message
 B->>W: POST read(seq)
 W->>D: monotonic watermark
 W-->>A: read event
 Note over B,W: Offline recipients retrieve from DB after reconnect
```

## Data and consistency
All tenant identifiers are derived from authenticated user, never accepted from client. Conversation scope enforced through member join, including file download. Direct conversation key sorted user UUIDs; group membership fixed in 0.1.0. Message IDs UUID; global sequence is ordering cursor, not contiguous per conversation. Duplicate client IDs scoped to sender. Current PWA loads latest 100, older page on demand; API offers after-cursor. On reconnect latest history is refreshed rather than guaranteeing full replay of skipped pages. Read watermark is not an independent device delivery receipt. An active foreground conversation marks fetched page read (not proof of human attention).

## Scaling
Replace synchronous DB calls with async repositories and Postgres, then object storage, shared presence and distributed outbox/event stream. Retain sequence/cursor contract and org/member checks. Introduce transactional outbox before horizontal scaling; never treat sockets as authoritative. For backup coordinate SQLite online snapshot plus filesystem quiescence; current script requires stop. Do not use NFS to share WAL.
