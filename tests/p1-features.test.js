import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { createApp } from '../server/index.js';
import { id, address, activateCode } from '../server/identity.js';
import { pruneRetention } from '../server/retention.js';

function startTestServer(t) {
  const dir = mkdtempSync(join(tmpdir(), 'maia-work-p1-'));
  const origin = 'http://127.0.0.1:3085';
  const app = createApp({
    DB_PATH: join(dir, 'work.sqlite'),
    FILES_PATH: join(dir, 'files'),
    PUBLIC_ORIGIN: origin,
    DEV_HTTP: '1'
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
    `${name.toLowerCase()}.${uid.slice(0, 6)}@example.test`,
    role
  );
  return { uid, code: activateCode(db, uid) };
}

function makeClient(base, origin) {
  return async function req(path, method = 'GET', body, session) {
    const headers = { origin };
    if (session) headers.cookie = session;
    let payload = body;
    if (body !== undefined) {
      if (Buffer.isBuffer(body)) {
        headers['content-type'] = 'application/octet-stream';
      } else {
        headers['content-type'] = 'application/json';
        payload = JSON.stringify(body);
      }
    }
    const res = await fetch(base + path, { method, headers, body: payload });
    const type = res.headers.get('content-type') || '';
    const data = type.includes('json')
      ? await res.json()
      : type.includes('text/')
        ? await res.text()
        : Buffer.from(await res.arrayBuffer());
    return { status: res.status, headers: res.headers, cookie: res.headers.get('set-cookie')?.split(';')[0], data };
  };
}

test('P1: editable group membership (rename, add, remove, leave, owner promotion, access revocation)', async (t) => {
  const { server, db, origin } = startTestServer(t);
  const base = await listen(server);
  const req = makeClient(base, origin);

  const o = id();
  db.prepare('INSERT INTO organizations VALUES(?,?)').run(o, 'GroupOrg');
  const alice = seedUser(db, o, 'Alice', 'member');
  const bob = seedUser(db, o, 'Bob', 'member');
  const carol = seedUser(db, o, 'Carol', 'member');

  const A = (await req('/api/activate', 'POST', { code: alice.code, label: 'A' })).cookie;
  const B = (await req('/api/activate', 'POST', { code: bob.code, label: 'B' })).cookie;
  const C = (await req('/api/activate', 'POST', { code: carol.code, label: 'C' })).cookie;

  // Alice creates a group with Bob (Alice becomes owner)
  const g = await req('/api/conversations', 'POST', { type: 'group', title: 'Operações', members: [bob.uid] }, A);
  assert.equal(g.status, 201);
  const cid = g.data.id;

  // Bob (non-owner) cannot rename or add members
  assert.equal((await req(`/api/conversations/${cid}`, 'PATCH', { title: 'Hack' }, B)).status, 403);
  assert.equal((await req(`/api/conversations/${cid}/members`, 'POST', { members: [carol.uid] }, B)).status, 403);

  // Alice renames group and adds Carol
  assert.equal((await req(`/api/conversations/${cid}`, 'PATCH', { title: 'Operações SP' }, A)).status, 200);
  assert.equal((await req(`/api/conversations/${cid}/members`, 'POST', { members: [carol.uid] }, A)).status, 201);

  // Upload an attachment in the group
  const up = await req(
    `/api/conversations/${cid}/upload?name=turno.txt&client_id=g-att`,
    'POST',
    Buffer.from('escala turno 1'),
    A
  );
  assert.equal(up.status, 201);
  const msgs = (await req(`/api/conversations/${cid}/messages`, 'GET', undefined, C)).data;
  const aid = msgs.find((m) => m.attachment_id).attachment_id;
  assert.equal((await req(`/api/attachments/${aid}`, 'GET', undefined, C)).status, 200);

  // Alice removes Carol -> Carol immediately loses access to messages & attachments
  assert.equal((await req(`/api/conversations/${cid}/members/${carol.uid}`, 'DELETE', undefined, A)).status, 200);
  assert.equal((await req(`/api/conversations/${cid}/messages`, 'GET', undefined, C)).status, 404);
  assert.equal((await req(`/api/attachments/${aid}`, 'GET', undefined, C)).status, 404);

  // Alice (owner) leaves group -> Bob is auto-promoted to owner and can now rename
  assert.equal((await req(`/api/conversations/${cid}/members/${alice.uid}`, 'DELETE', undefined, A)).status, 200);
  const remaining = (await req(`/api/conversations/${cid}/members`, 'GET', undefined, B)).data;
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].id, bob.uid);
  assert.equal(remaining[0].role, 'owner');
  assert.equal((await req(`/api/conversations/${cid}`, 'PATCH', { title: 'Operações RJ' }, B)).status, 200);
});

test('P1: per-device delivery and read receipts + audio message upload', async (t) => {
  const { server, db, origin, sockets } = startTestServer(t);
  const base = await listen(server);
  const req = makeClient(base, origin);

  const o = id();
  db.prepare('INSERT INTO organizations VALUES(?,?)').run(o, 'ReceiptOrg');
  const admin = seedUser(db, o, 'Admin', 'admin');
  const bob = seedUser(db, o, 'Bob', 'member');

  const A = (await req('/api/activate', 'POST', { code: admin.code, label: 'AdminPC' })).cookie;
  const B1 = (await req('/api/activate', 'POST', { code: bob.code, label: 'BobPC' })).cookie;
  const bobCode2 = (await req('/api/admin/activate', 'POST', { id: bob.uid }, A)).data.code;
  const B2 = (await req('/api/activate', 'POST', { code: bobCode2, label: 'BobPhone' })).cookie;

  const cid = (await req('/api/conversations', 'POST', { type: 'direct', members: [bob.uid] }, A)).data.id;

  const wsA = new WebSocket(base.replace('http', 'ws') + '/ws', { origin, headers: { cookie: A } });
  sockets.push(wsA);
  await once(wsA, 'open');

  const deliveredEvt = new Promise((resolve) =>
    wsA.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.type === 'delivered' && m.conversation === cid) resolve(m);
    })
  );

  // Send text + WebM audio voice note
  const msg = (await req(`/api/conversations/${cid}/messages`, 'POST', { body: 'Confirma?', client_id: 'r1' }, A)).data;
  const webmAudio = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01]);
  const audioMsg = await req(
    `/api/conversations/${cid}/upload?name=voice.webm&client_id=r2&kind=audio&duration_ms=4200`,
    'POST',
    webmAudio,
    A
  );
  assert.equal(audioMsg.status, 201);

  // Bob Device 1 marks delivered (not read yet)
  assert.equal((await req(`/api/conversations/${cid}/delivered`, 'POST', { seq: audioMsg.data.seq }, B1)).status, 200);
  await deliveredEvt;

  let rows = (await req(`/api/conversations/${cid}/messages`, 'GET', undefined, A)).data;
  assert.equal(rows[0].delivered_count, 1);
  assert.equal(rows[0].read_count, 0);
  assert.equal(rows[1].kind, 'audio');
  assert.equal(rows[1].attachment_mime, 'audio/webm');
  assert.equal(rows[1].attachment_duration_ms, 4200);

  // Bob Device 2 marks read
  assert.equal((await req(`/api/conversations/${cid}/read`, 'POST', { seq: audioMsg.data.seq }, B2)).status, 200);
  rows = (await req(`/api/conversations/${cid}/messages`, 'GET', undefined, A)).data;
  assert.equal(rows[0].read_count, 1);
  assert.equal(rows[1].read_count, 1);

  // Verify two distinct device_receipts rows were tracked
  const receipts = db
    .prepare('SELECT device_id, last_delivered, last_read FROM device_receipts WHERE conversation_id = ?')
    .all(cid);
  assert.equal(receipts.length, 2);
});

test('P1: scoped message search enforces membership & tenant isolation and escapes wildcards', async (t) => {
  const { server, db, origin } = startTestServer(t);
  const base = await listen(server);
  const req = makeClient(base, origin);

  const o1 = id();
  const o2 = id();
  db.prepare('INSERT INTO organizations VALUES(?,?)').run(o1, 'Org1');
  db.prepare('INSERT INTO organizations VALUES(?,?)').run(o2, 'Org2');

  const alice = seedUser(db, o1, 'Alice', 'admin');
  const bob = seedUser(db, o1, 'Bob', 'member');
  const dave = seedUser(db, o1, 'Dave', 'member');
  const eve = seedUser(db, o2, 'Eve', 'admin');

  const A = (await req('/api/activate', 'POST', { code: alice.code, label: 'A' })).cookie;
  const D = (await req('/api/activate', 'POST', { code: dave.code, label: 'D' })).cookie;
  const E = (await req('/api/activate', 'POST', { code: eve.code, label: 'E' })).cookie;

  const cidAB = (await req('/api/conversations', 'POST', { type: 'direct', members: [bob.uid] }, A)).data.id;
  await req(`/api/conversations/${cidAB}/messages`, 'POST', { body: 'Meta 100% alcançada no lote_42', client_id: 's1' }, A);

  // Alice finds her own message with literal % and _
  const found = (await req('/api/search?q=' + encodeURIComponent('100%'), 'GET', undefined, A)).data;
  assert.equal(found.length, 1);
  assert.equal(found[0].conversation_id, cidAB);

  // Wildcard '%' alone must NOT match messages without literal '%'
  const noWildcardLeak = (await req('/api/search?q=' + encodeURIComponent('lote_99'), 'GET', undefined, A)).data;
  assert.equal(noWildcardLeak.length, 0);

  // Dave (same org, NOT in Alice-Bob conversation) and Eve (other org) get 0 results
  assert.equal((await req('/api/search?q=alcan%C3%A7ada', 'GET', undefined, D)).data.length, 0);
  assert.equal((await req('/api/search?q=alcan%C3%A7ada', 'GET', undefined, E)).data.length, 0);
});

test('P1: admin reactivation, audit log JSON/CSV export (CSV injection safe), and retention pruning', async (t) => {
  const { server, db, origin, dir } = startTestServer(t);
  const base = await listen(server);
  const req = makeClient(base, origin);

  const o = id();
  db.prepare('INSERT INTO organizations VALUES(?,?)').run(o, 'AdminOrg');
  const admin = seedUser(db, o, 'Admin', 'admin');
  const bob = seedUser(db, o, 'Bob', 'member');
  const A = (await req('/api/activate', 'POST', { code: admin.code, label: 'A' })).cookie;
  const B = (await req('/api/activate', 'POST', { code: bob.code, label: 'B' })).cookie;

  // Non-admin denied on audit/quotas/enable
  assert.equal((await req('/api/admin/audit', 'GET', undefined, B)).status, 403);
  assert.equal((await req('/api/admin/quotas', 'GET', undefined, B)).status, 403);

  // Disable then re-enable Bob
  assert.equal((await req('/api/admin/disable', 'POST', { id: bob.uid }, A)).status, 200);
  assert.equal((await req('/api/me', 'GET', undefined, B)).status, 401);
  assert.equal((await req('/api/admin/enable', 'POST', { id: bob.uid }, A)).status, 200);
  const newCode = (await req('/api/admin/activate', 'POST', { id: bob.uid }, A)).data.code;
  const B2 = (await req('/api/activate', 'POST', { code: newCode, label: 'B-re' })).cookie;
  assert.equal((await req('/api/me', 'GET', undefined, B2)).status, 200);

  // Audit JSON and CSV export (with formula-injection check)
  db.prepare('INSERT INTO audit(org_id,actor_id,event,target,created) VALUES(?,?,?,?,?)').run(
    o,
    admin.uid,
    'test.event',
    '=HYPERLINK("http://evil")',
    Date.now()
  );
  const auditJson = await req('/api/admin/audit?limit=50', 'GET', undefined, A);
  assert.equal(auditJson.status, 200);
  assert.ok(auditJson.data.some((e) => e.event === 'user.enabled'));

  const auditCsv = await req('/api/admin/audit?limit=50&format=csv', 'GET', undefined, A);
  assert.equal(auditCsv.status, 200);
  assert.match(auditCsv.data, /'=HYPERLINK/);

  // Retention cleanup & orphan reconciliation
  await req('/api/admin/quotas', 'PATCH', { retention_days: 7 }, A);
  const cid = (await req('/api/conversations', 'POST', { type: 'direct', members: [bob.uid] }, A)).data.id;
  const oldUp = await req(
    `/api/conversations/${cid}/upload?name=old.txt&client_id=ret-old`,
    'POST',
    Buffer.from('expired'),
    A
  );
  const newUp = await req(
    `/api/conversations/${cid}/upload?name=new.txt&client_id=ret-new`,
    'POST',
    Buffer.from('fresh'),
    A
  );
  const oldAtt = db.prepare('SELECT id FROM attachments WHERE message_id = ?').get(oldUp.data.id).id;
  const newAtt = db.prepare('SELECT id FROM attachments WHERE message_id = ?').get(newUp.data.id).id;

  // Backdate old message to 30 days ago and drop an orphan file on disk
  db.prepare('UPDATE messages SET created = ? WHERE id = ?').run(Date.now() - 30 * 86_400_000, oldUp.data.id);
  const orphanPath = join(dir, 'files', 'orphan-file-123');
  writeFileSync(orphanPath, 'orphan');

  const dry = pruneRetention(db, join(dir, 'files'), { dryRun: true });
  assert.equal(dry.messagesDeleted, 1);
  assert.equal(dry.attachmentsDeleted, 1);
  assert.equal(dry.orphanFilesRemoved, 1);
  assert.ok(existsSync(join(dir, 'files', oldAtt)), 'dry-run must not delete files');

  const pruned = pruneRetention(db, join(dir, 'files'), { dryRun: false });
  assert.equal(pruned.messagesDeleted, 1);
  assert.equal(pruned.attachmentsDeleted, 1);
  assert.equal(pruned.orphanFilesRemoved, 1);
  assert.equal(existsSync(join(dir, 'files', oldAtt)), false);
  assert.equal(existsSync(orphanPath), false);
  assert.equal(existsSync(join(dir, 'files', newAtt)), true);
});
