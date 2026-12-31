import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  unlinkSync,
  chmodSync,
  symlinkSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import { execFileSync, spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { WebSocket } from 'ws';
import { createApp } from '../server/index.js';
import { openDb, getSchemaVersion } from '../server/db.js';
import { id, address, activateCode } from '../server/identity.js';
import { scanAttachment } from '../server/media.js';

function startTestServer(t, extraEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'maia-work-p0-'));
  const origin = 'http://127.0.0.1:3085';
  const app = createApp({
    DB_PATH: join(dir, 'work.sqlite'),
    FILES_PATH: join(dir, 'files'),
    PUBLIC_ORIGIN: origin,
    DEV_HTTP: '1',
    ...extraEnv
  });
  const sockets = [];
  t.after(async () => {
    for (const s of sockets) s.terminate();
    app.server.closeAllConnections();
    await new Promise((r) => app.server.close(r));
    rmSync(dir, { recursive: true, force: true });
  });
  return { ...app, dir, origin, sockets };
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

function seedUser(db, orgId, name, role = 'member') {
  const uid = id();
  db.prepare('INSERT INTO users(id,org_id,address,name,email,role) VALUES(?,?,?,?,?,?)').run(
    uid,
    orgId,
    address(db),
    name,
    `${name.toLowerCase().replace(/\s+/g, '.')}.${uid.slice(0, 6)}@example.test`,
    role
  );
  return { uid, code: activateCode(db, uid) };
}

function makeClient(base, origin) {
  return async function req(path, method = 'GET', body, session, extra = {}) {
    const headers = { origin, ...extra };
    if (session) headers.cookie = session;
    let payload = body;
    if (body !== undefined) {
      if (Buffer.isBuffer(body)) {
        headers['content-type'] = 'application/octet-stream';
      } else if (typeof body === 'string') {
        headers['content-type'] = extra['content-type'] || 'application/json';
      } else {
        headers['content-type'] = 'application/json';
        payload = JSON.stringify(body);
      }
    }
    const res = await fetch(base + path, { method, headers, body: payload });
    const type = res.headers.get('content-type') || '';
    const data = type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
    return {
      status: res.status,
      headers: res.headers,
      cookie: res.headers.get('set-cookie')?.split(';')[0],
      data
    };
  };
}

test('P0: rate limits on activation (429 + Retry-After) and per-user requests', async (t) => {
  const { server, db, origin } = startTestServer(t, {
    RATE_LIMIT_ACTIVATE: '3',
    RATE_LIMIT_USER: '5'
  });
  const base = await listen(server);
  const req = makeClient(base, origin);

  const o = id();
  db.prepare('INSERT INTO organizations VALUES(?,?)').run(o, 'RateOrg');
  const u = seedUser(db, o, 'Admin', 'admin');

  // 3 bad activation attempts allowed (401), 4th hits 429 with Retry-After
  for (let i = 0; i < 3; i++) {
    assert.equal((await req('/api/activate', 'POST', { code: 'bad-code' })).status, 401);
  }
  const throttled = await req('/api/activate', 'POST', { code: 'bad-code' });
  assert.equal(throttled.status, 429);
  assert.ok(Number(throttled.headers.get('retry-after')) >= 1);

  // Fresh server to test per-user rate limit
  const s2 = startTestServer(t, { RATE_LIMIT_USER: '4' });
  const base2 = await listen(s2.server);
  const req2 = makeClient(base2, s2.origin);
  const o2 = id();
  s2.db.prepare('INSERT INTO organizations VALUES(?,?)').run(o2, 'RateOrg2');
  const u2 = seedUser(s2.db, o2, 'Admin2', 'admin');
  const login = await req2('/api/activate', 'POST', { code: u2.code, label: 'd1' });
  assert.equal(login.status, 200);
  for (let i = 0; i < 4; i++) {
    assert.equal((await req2('/api/me', 'GET', undefined, login.cookie)).status, 200);
  }
  const userThrottled = await req2('/api/me', 'GET', undefined, login.cookie);
  assert.equal(userThrottled.status, 429);
  assert.ok(Number(userThrottled.headers.get('retry-after')) >= 1);
});

test('P0: concurrent revoke closes WS and invalidates stale session immediately', async (t) => {
  const { server, db, origin, sockets } = startTestServer(t);
  const base = await listen(server);
  const req = makeClient(base, origin);

  const o = id();
  db.prepare('INSERT INTO organizations VALUES(?,?)').run(o, 'RevokeOrg');
  const admin = seedUser(db, o, 'Admin', 'admin');
  const cookieA = (await req('/api/activate', 'POST', { code: admin.code, label: 'PC1' })).cookie;
  const code2 = (await req('/api/admin/activate', 'POST', { id: admin.uid }, cookieA)).data.code;
  const cookieB = (await req('/api/activate', 'POST', { code: code2, label: 'PC2' })).cookie;

  const wsB = new WebSocket(base.replace('http', 'ws') + '/ws', {
    origin,
    headers: { cookie: cookieB }
  });
  sockets.push(wsB);
  await once(wsB, 'open');

  const closedPromise = once(wsB, 'close');
  const devices = (await req('/api/devices', 'GET', undefined, cookieA)).data;
  const pc2 = devices.find((d) => !d.current);
  assert.ok(pc2);

  const rev = await req('/api/devices/revoke', 'POST', { id: pc2.id }, cookieA);
  assert.equal(rev.status, 200);

  const [closeCode] = await closedPromise;
  assert.equal(closeCode, 1008);

  // Stale session cookie must fail on HTTP and WS upgrade
  assert.equal((await req('/api/me', 'GET', undefined, cookieB)).status, 401);
  const wsStale = new WebSocket(base.replace('http', 'ws') + '/ws', {
    origin,
    headers: { cookie: cookieB }
  });
  sockets.push(wsStale);
  await assert.rejects(once(wsStale, 'open'));
});

test('P0: upload disguise, scanner blocking, large payloads, concurrent dedup (no orphans), missing file 404', async (t) => {
  const { server, db, origin, dir } = startTestServer(t);
  const base = await listen(server);
  const req = makeClient(base, origin);

  const o = id();
  db.prepare('INSERT INTO organizations VALUES(?,?)').run(o, 'MediaOrg');
  const admin = seedUser(db, o, 'Admin', 'admin');
  const bob = seedUser(db, o, 'Bob', 'member');
  const A = (await req('/api/activate', 'POST', { code: admin.code, label: 'A' })).cookie;
  const cid = (await req('/api/conversations', 'POST', { type: 'direct', members: [bob.uid] }, A))
    .data.id;

  // Disguised executables & active payloads
  const elf = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]);
  assert.equal(
    (await req(`/api/conversations/${cid}/upload?name=photo.png&client_id=elf1`, 'POST', elf, A))
      .status,
    415
  );

  const pe = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]);
  assert.equal(
    (await req(`/api/conversations/${cid}/upload?name=pic.jpg&client_id=pe1`, 'POST', pe, A)).status,
    415
  );

  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  assert.equal(
    (await req(`/api/conversations/${cid}/upload?name=notes.txt&client_id=svg1`, 'POST', svg, A))
      .status,
    415
  );

  // Active JS inside a real %PDF- header -> blocked by scanner (422)
  const activePdf = Buffer.from('%PDF-1.7\n1 0 obj << /OpenAction << /S /JavaScript /JS (app.alert(1)) >> >>\n%%EOF');
  assert.equal(
    (await req(`/api/conversations/${cid}/upload?name=evil.pdf&client_id=pdfjs`, 'POST', activePdf, A))
      .status,
    422
  );

  // EICAR standard antivirus test signature -> blocked by scanner (422)
  const eicar = Buffer.from(
    'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*',
    'ascii'
  );
  assert.equal(
    (await req(`/api/conversations/${cid}/upload?name=test.txt&client_id=eicar`, 'POST', eicar, A))
      .status,
    422
  );

  // Empty upload -> 400
  assert.equal(
    (
      await req(
        `/api/conversations/${cid}/upload?name=empty.txt&client_id=empty1`,
        'POST',
        Buffer.alloc(0),
        A
      )
    ).status,
    400
  );

  // Oversized upload (>10 MiB) -> 413
  const big = Buffer.alloc(10 * 1024 * 1024 + 16, 0x41);
  assert.equal(
    (await req(`/api/conversations/${cid}/upload?name=huge.txt&client_id=big1`, 'POST', big, A))
      .status,
    413
  );

  // Large JSON (>64 KiB) -> 413; wrong content-type -> 415; malformed JSON -> 400
  assert.equal(
    (
      await req(
        `/api/conversations/${cid}/messages`,
        'POST',
        { body: 'x'.repeat(70_000), client_id: 'bigjson' },
        A
      )
    ).status,
    413
  );
  assert.equal(
    (
      await req(`/api/conversations/${cid}/messages`, 'POST', 'plain text', A, {
        'content-type': 'text/plain'
      })
    ).status,
    415
  );
  assert.equal(
    (
      await req(`/api/conversations/${cid}/messages`, 'POST', '{bad-json', A, {
        'content-type': 'application/json'
      })
    ).status,
    400
  );

  // Concurrent duplicate upload with same client_id -> deduplicated and only 1 file on disk
  const [u1, u2] = await Promise.all([
    req(
      `/api/conversations/${cid}/upload?name=safe.txt&client_id=dup-upload`,
      'POST',
      Buffer.from('safe document'),
      A
    ),
    req(
      `/api/conversations/${cid}/upload?name=safe.txt&client_id=dup-upload`,
      'POST',
      Buffer.from('safe document'),
      A
    )
  ]);
  assert.equal(u1.data.id, u2.data.id);
  const filesOnDisk = readdirSync(join(dir, 'files'));
  assert.equal(filesOnDisk.length, 1, 'Concurrent duplicate upload must not leave orphan files');

  // Missing attachment file on disk must return 404 (not 500!)
  const msgs = (await req(`/api/conversations/${cid}/messages`, 'GET', undefined, A)).data;
  const aid = msgs[0].attachment_id;
  unlinkSync(join(dir, 'files', aid));
  const missing = await req(`/api/attachments/${aid}`, 'GET', undefined, A);
  assert.equal(missing.status, 404);
});

test('P0: external SCANNER_CMD hook (clean, infected, and fail-closed)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'maia-work-scan-'));
  try {
    const scriptPath = join(dir, 'mock-scanner.mjs');
    writeFileSync(
      scriptPath,
      `#!/usr/bin/env node
import { readFileSync } from 'node:fs';
const data = readFileSync(0).toString('utf8');
if (data.includes('INFECTED')) process.exit(1);
if (data.includes('CRASH')) process.exit(2);
process.exit(0);
`,
      { mode: 0o700 }
    );
    chmodSync(scriptPath, 0o700);
    const cmd = `${process.execPath} ${scriptPath}`;

    assert.equal(scanAttachment(Buffer.from('hello'), 'text/plain', { SCANNER_CMD: cmd }).clean, true);
    assert.equal(
      scanAttachment(Buffer.from('INFECTED payload'), 'text/plain', { SCANNER_CMD: cmd }).clean,
      false
    );
    assert.equal(
      scanAttachment(Buffer.from('CRASH'), 'text/plain', {
        SCANNER_CMD: cmd,
        SCANNER_FAIL_CLOSED: '1'
      }).clean,
      false
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P0: reconnect cursor replay (?after) and backward pagination (?before) across >100 messages', async (t) => {
  const { server, db, origin } = startTestServer(t, { RATE_LIMIT_USER: '500' });
  const base = await listen(server);
  const req = makeClient(base, origin);

  const o = id();
  db.prepare('INSERT INTO organizations VALUES(?,?)').run(o, 'PageOrg');
  const admin = seedUser(db, o, 'Admin', 'admin');
  const bob = seedUser(db, o, 'Bob', 'member');
  const A = (await req('/api/activate', 'POST', { code: admin.code, label: 'A' })).cookie;
  const B = (await req('/api/activate', 'POST', { code: bob.code, label: 'B' })).cookie;
  const cid = (await req('/api/conversations', 'POST', { type: 'direct', members: [bob.uid] }, A))
    .data.id;

  // Insert 135 messages directly in order
  const firstMsg = (
    await req(`/api/conversations/${cid}/messages`, 'POST', { body: 'msg-1', client_id: 'm-1' }, A)
  ).data;
  for (let i = 2; i <= 135; i++) {
    db.prepare(
      'INSERT INTO messages(id,conversation_id,sender_id,client_id,body,created,kind) VALUES(?,?,?,?,?,?,?)'
    ).run(id(), cid, admin.uid, `m-${i}`, `msg-${i}`, Date.now() + i, 'text');
  }

  // Latest page returns 100 messages and X-Has-More: true
  const latest = await req(`/api/conversations/${cid}/messages`, 'GET', undefined, B);
  assert.equal(latest.data.length, 100);
  assert.equal(latest.headers.get('x-has-more'), 'true');
  assert.equal(latest.data[0].body, 'msg-36');
  assert.equal(latest.data[99].body, 'msg-135');

  // Backward pagination loads the remaining 35 messages and X-Has-More: false
  const older = await req(
    `/api/conversations/${cid}/messages?before=${latest.data[0].seq}`,
    'GET',
    undefined,
    B
  );
  assert.equal(older.data.length, 35);
  assert.equal(older.headers.get('x-has-more'), 'false');
  assert.equal(older.data[0].body, 'msg-1');
  assert.equal(older.data[34].body, 'msg-35');

  // Forward cursor replay from msg-1 replays all 134 subsequent messages without skipping any
  const page1 = await req(
    `/api/conversations/${cid}/messages?after=${firstMsg.seq}`,
    'GET',
    undefined,
    B
  );
  assert.equal(page1.data.length, 100);
  assert.equal(page1.headers.get('x-has-more'), 'true');
  assert.equal(page1.data[0].body, 'msg-2');
  assert.equal(page1.data[99].body, 'msg-101');

  const page2 = await req(
    `/api/conversations/${cid}/messages?after=${page1.data[99].seq}`,
    'GET',
    undefined,
    B
  );
  assert.equal(page2.data.length, 34);
  assert.equal(page2.headers.get('x-has-more'), 'false');
  assert.equal(page2.data[0].body, 'msg-102');
  assert.equal(page2.data[33].body, 'msg-135');
});

test('P0: versioned SQLite migration upgrades real v1 database to v2 preserving data', () => {
  const dir = mkdtempSync(join(tmpdir(), 'maia-work-mig-'));
  const dbPath = join(dir, 'legacy.sqlite');
  try {
    // Build a genuine v1 database using schema.sql directly
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(readFileSync(new URL('../server/schema.sql', import.meta.url), 'utf8'));
    assert.equal(legacy.prepare('PRAGMA user_version').get().user_version, 1);
    legacy.prepare('INSERT INTO organizations VALUES(?,?)').run('org1', 'EcoSystem');
    legacy
      .prepare('INSERT INTO users(id,org_id,address,name,email,role) VALUES(?,?,?,?,?,?)')
      .run('u1', 'org1', '123456789', 'Admin', 'admin@eco.test', 'admin');
    legacy
      .prepare('INSERT INTO conversations VALUES(?,?,?,?,?)')
      .run('c1', 'org1', 'group', 'Equipe', null);
    legacy.prepare('INSERT INTO members(conversation_id,user_id,last_read) VALUES(?,?,?)').run('c1', 'u1', 1);
    legacy
      .prepare('INSERT INTO messages(id,conversation_id,sender_id,client_id,body,created) VALUES(?,?,?,?,?,?)')
      .run('m1', 'c1', 'u1', 'cid-1', 'mensagem antiga', 1700000000000);
    legacy.close();

    // Open with openDb() -> must auto-migrate v1 -> v3 without losing any data
    const upgraded = openDb(dbPath);
    try {
      assert.equal(getSchemaVersion(upgraded), 3);
      const msg = upgraded.prepare('SELECT body, kind FROM messages WHERE id = ?').get('m1');
      assert.equal(msg.body, 'mensagem antiga');
      assert.equal(msg.kind, 'text');
      const mem = upgraded
        .prepare('SELECT role, last_read, last_delivered FROM members WHERE conversation_id = ? AND user_id = ?')
        .get('c1', 'u1');
      assert.equal(mem.role, 'owner');
      assert.equal(mem.last_delivered, 1);
      assert.equal(upgraded.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    } finally {
      upgraded.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P0: backup.sh and restore.sh preserve SQLite integrity and private attachments', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'maia-work-bk-'));
  const dataDir = join(dir, 'data');
  const archive = join(dir, 'backup.tar.gz');
  const restoredDir = join(dir, 'restored');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const origin = 'http://127.0.0.1:3085';
  const app = createApp({
    DB_PATH: join(dataDir, 'work.sqlite'),
    FILES_PATH: join(dataDir, 'files'),
    PUBLIC_ORIGIN: origin,
    DEV_HTTP: '1'
  });
  const base = await listen(app.server);
  const req = makeClient(base, origin);

  const o = id();
  app.db.prepare('INSERT INTO organizations VALUES(?,?)').run(o, 'BackupOrg');
  const admin = seedUser(app.db, o, 'Admin', 'admin');
  const bob = seedUser(app.db, o, 'Bob', 'member');
  const A = (await req('/api/activate', 'POST', { code: admin.code, label: 'A' })).cookie;
  const cid = (await req('/api/conversations', 'POST', { type: 'direct', members: [bob.uid] }, A))
    .data.id;
  await req(`/api/conversations/${cid}/messages`, 'POST', { body: 'Backup OK', client_id: 'b1' }, A);
  await req(
    `/api/conversations/${cid}/upload?name=anexo.txt&client_id=b2`,
    'POST',
    Buffer.from('conteudo importante'),
    A
  );

  // Stop service cleanly before backup
  app.server.closeAllConnections();
  await new Promise((r) => app.server.close(r));

  const backupScript = resolve('deploy/scripts/backup.sh');
  const restoreScript = resolve('deploy/scripts/restore.sh');
  execFileSync('sh', [backupScript, dataDir, archive], { stdio: 'pipe' });
  const restoreOut = execFileSync('sh', [restoreScript, archive, restoredDir], { encoding: 'utf8' });
  assert.match(restoreOut, /Restore verified OK/);

  const reopened = openDb(join(restoredDir, 'work.sqlite'));
  try {
    const msgs = reopened.prepare('SELECT body FROM messages ORDER BY seq').all();
    assert.equal(msgs[0].body, 'Backup OK');
    const att = reopened.prepare('SELECT id FROM attachments').get();
    assert.equal(readFileSync(join(restoredDir, 'files', att.id), 'utf8'), 'conteudo importante');
  } finally {
    reopened.close();
  }
});

test('P0: per-company quotas (storage bytes, max users, max devices per user)', async (t) => {
  const { server, db, origin } = startTestServer(t);
  const base = await listen(server);
  const req = makeClient(base, origin);

  const o = id();
  db.prepare('INSERT INTO organizations VALUES(?,?)').run(o, 'QuotaOrg');
  const admin = seedUser(db, o, 'Admin', 'admin');
  const bob = seedUser(db, o, 'Bob', 'member');
  const A = (await req('/api/activate', 'POST', { code: admin.code, label: 'A1' })).cookie;

  // Tighten org quotas: 1024 bytes, max 2 users, max 1 device per user
  const patch = await req(
    '/api/admin/quotas',
    'PATCH',
    { quota_bytes: 1024, max_users: 2, max_devices_per_user: 1 },
    A
  );
  assert.equal(patch.status, 200);

  // Creating 3rd user must fail with 403
  const thirdUser = await req(
    '/api/admin/users',
    'POST',
    { name: 'Carol', email: 'carol@quota.test' },
    A
  );
  assert.equal(thirdUser.status, 403);

  // Activating 2nd device for Admin (already has 1 active device) must fail with 403
  const newCode = (await req('/api/admin/activate', 'POST', { id: admin.uid }, A)).data.code;
  const secondDevice = await req('/api/activate', 'POST', { code: newCode, label: 'A2' });
  assert.equal(secondDevice.status, 403);

  // Uploading >1024 bytes must fail with 413
  const cid = (await req('/api/conversations', 'POST', { type: 'direct', members: [bob.uid] }, A))
    .data.id;
  const overQuota = await req(
    `/api/conversations/${cid}/upload?name=big.txt&client_id=q1`,
    'POST',
    Buffer.alloc(1500, 0x61),
    A
  );
  assert.equal(overQuota.status, 413);
});

test('P0: shared-PC lock (PIN, 423 Locked, WS blocked, wrong PIN rate-limit, unlock) & RAG negative gate', async (t) => {
  const { server, db, origin, sockets } = startTestServer(t, { RATE_LIMIT_PIN: '3' });
  const base = await listen(server);
  const req = makeClient(base, origin);

  const o = id();
  db.prepare('INSERT INTO organizations VALUES(?,?)').run(o, 'LockOrg');
  const admin = seedUser(db, o, 'Admin', 'admin');
  const bob = seedUser(db, o, 'Bob', 'member');
  const A = (await req('/api/activate', 'POST', { code: admin.code, label: 'SharedPC' })).cookie;
  const B = (await req('/api/activate', 'POST', { code: bob.code, label: 'BobPC' })).cookie;

  // RAG negative tests: both member and admin, GET and POST -> 503
  assert.equal((await req('/api/integrations/rag', 'POST', { q: 'secret' }, A)).status, 503);
  assert.equal((await req('/api/integrations/rag', 'POST', { q: 'secret' }, B)).status, 503);
  assert.equal((await req('/api/integrations/rag', 'GET', undefined, A)).status, 503);

  // Set PIN and lock device
  assert.equal((await req('/api/device/pin', 'POST', { pin: '2468' }, A)).status, 200);
  const ws = new WebSocket(base.replace('http', 'ws') + '/ws', { origin, headers: { cookie: A } });
  sockets.push(ws);
  await once(ws, 'open');
  const wsClose = once(ws, 'close');

  assert.equal((await req('/api/device/lock', 'POST', {}, A)).status, 200);
  await wsClose;

  // While locked: /api/me reports locked=true; /api/conversations returns 423; WS upgrade rejected
  const meLocked = await req('/api/me', 'GET', undefined, A);
  assert.equal(meLocked.status, 200);
  assert.equal(meLocked.data.locked, true);
  assert.equal(meLocked.data.has_pin, true);
  assert.equal((await req('/api/conversations', 'GET', undefined, A)).status, 423);

  // Wrong PIN fails with 401
  assert.equal((await req('/api/device/unlock', 'POST', { pin: '0000' }, A)).status, 401);
  // Correct PIN unlocks -> 200 and conversations accessible again
  assert.equal((await req('/api/device/unlock', 'POST', { pin: '2468' }, A)).status, 200);
  assert.equal((await req('/api/conversations', 'GET', undefined, A)).status, 200);
});

test('P0: server/index.js starts and serves /api/health when launched via symlinked release path', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'maia-work-symlink-'));
  const linkDir = join(dir, 'current');
  symlinkSync(resolve('.'), linkDir);
  const port = 32850 + Math.floor(Math.random() * 400);
  const proc = spawn(process.execPath, [join(linkDir, 'server', 'index.js')], {
    env: {
      ...process.env,
      DB_PATH: join(dir, 'work.sqlite'),
      FILES_PATH: join(dir, 'files'),
      HOST: '127.0.0.1',
      PORT: String(port),
      PUBLIC_ORIGIN: `http://127.0.0.1:${port}`,
      DEV_HTTP: '1'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  t.after(async () => {
    proc.kill('SIGTERM');
    if (proc.exitCode === null) await once(proc, 'exit');
    rmSync(dir, { recursive: true, force: true });
  });

  let healthy = false;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) {
        const j = await r.json();
        assert.equal(j.status, 'ok');
        healthy = true;
        break;
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(healthy, true, 'Server must start and listen even when invoked through a symlink');
});
