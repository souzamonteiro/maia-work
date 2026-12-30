import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { createApp } from '../server/index.js';
import { id, address, activateCode } from '../server/identity.js';

function startTestServer(t, extraEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'maia-work-v3-'));
  const origin = 'http://127.0.0.1:3085';
  const app = createApp({
    DB_PATH: join(dir, 'work.sqlite'),
    FILES_PATH: join(dir, 'files'),
    PUBLIC_ORIGIN: origin,
    DEV_HTTP: '1',
    MEET_URL: 'https://meet.example/',
    REMOTE_URL: 'https://remote.example/',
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
    const data = type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
    return {
      status: res.status,
      headers: res.headers,
      cookie: res.headers.get('set-cookie')?.split(';')[0],
      data
    };
  };
}

test('v3: message replies (same-conv enforced), edits, soft delete with physical attachment purge, and typing hint', async (t) => {
  const { server, db, origin, dir, sockets } = startTestServer(t);
  const base = await listen(server);
  const req = makeClient(base, origin);

  const o = id();
  db.prepare('INSERT INTO organizations VALUES(?,?)').run(o, 'MsgOrg');
  const alice = seedUser(db, o, 'Alice', 'admin');
  const bob = seedUser(db, o, 'Bob', 'member');
  const carol = seedUser(db, o, 'Carol', 'member');

  const A = (await req('/api/activate', 'POST', { code: alice.code, label: 'A' })).cookie;
  const B = (await req('/api/activate', 'POST', { code: bob.code, label: 'B' })).cookie;

  const cidAB = (await req('/api/conversations', 'POST', { type: 'direct', members: [bob.uid] }, A)).data.id;
  const cidAC = (await req('/api/conversations', 'POST', { type: 'direct', members: [carol.uid] }, A)).data.id;

  const m1 = (await req(`/api/conversations/${cidAB}/messages`, 'POST', { body: 'Texto original', client_id: 'v3-1' }, A)).data;
  const mOther = (await req(`/api/conversations/${cidAC}/messages`, 'POST', { body: 'Privado AC', client_id: 'v3-other' }, A)).data;

  // Reply to same-conversation message succeeds
  const reply = await req(
    `/api/conversations/${cidAB}/messages`,
    'POST',
    { body: 'Respondendo!', client_id: 'v3-2', reply_to_id: m1.id },
    B
  );
  assert.equal(reply.status, 201);
  assert.equal(reply.data.reply_to_id, m1.id);

  // Cross-conversation reply_to_id must be rejected with 404 (no cross-conversation probing)
  const crossReply = await req(
    `/api/conversations/${cidAB}/messages`,
    'POST',
    { body: 'Probe', client_id: 'v3-probe', reply_to_id: mOther.id },
    B
  );
  assert.equal(crossReply.status, 404);

  // Non-author cannot edit m1 (403); author edits m1 successfully
  assert.equal(
    (await req(`/api/conversations/${cidAB}/messages/${m1.id}`, 'PATCH', { body: 'Hack' }, B)).status,
    403
  );
  const edited = await req(`/api/conversations/${cidAB}/messages/${m1.id}`, 'PATCH', { body: 'Texto corrigido' }, A);
  assert.equal(edited.status, 200);
  assert.equal(edited.data.body, 'Texto corrigido');
  assert.ok(edited.data.edited_at > 0);

  // Upload an attachment and then soft-delete -> attachment file physically removed from disk
  const up = await req(
    `/api/conversations/${cidAB}/upload?name=erro.txt&client_id=v3-att`,
    'POST',
    Buffer.from('arquivo enviado por engano'),
    B
  );
  const attId = db.prepare('SELECT id FROM attachments WHERE message_id = ?').get(up.data.id).id;
  assert.equal(existsSync(join(dir, 'files', attId)), true);

  const del = await req(`/api/conversations/${cidAB}/messages/${up.data.id}`, 'DELETE', undefined, B);
  assert.equal(del.status, 200);
  assert.equal(existsSync(join(dir, 'files', attId)), false, 'Deleted attachment must be purged from disk');
  assert.equal((await req(`/api/attachments/${attId}`, 'GET', undefined, A)).status, 404);

  // Soft-deleted message must not appear in /api/search
  await req(`/api/conversations/${cidAB}/messages/${m1.id}`, 'DELETE', undefined, A);
  assert.equal((await req('/api/search?q=corrigido', 'GET', undefined, A)).data.length, 0);

  // Ephemeral typing indicator broadcasts over WS without persisting
  const wsB = new WebSocket(base.replace('http', 'ws') + '/ws', { origin, headers: { cookie: B } });
  sockets.push(wsB);
  await once(wsB, 'open');
  const typingEvt = new Promise((resolve) =>
    wsB.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.type === 'typing' && m.conversation === cidAB) resolve(m);
    })
  );
  assert.equal((await req(`/api/conversations/${cidAB}/typing`, 'POST', {}, A)).status, 200);
  const received = await typingEvt;
  assert.equal(received.user_id, alice.uid);
});

test('v3: Maia Meet call lifecycle (ringing -> accept -> end, decline, and auto-missed timeout)', async (t) => {
  const { server, db, origin, sockets } = startTestServer(t, { CALL_RING_MS: '600' });
  const base = await listen(server);
  const req = makeClient(base, origin);

  const o = id();
  db.prepare('INSERT INTO organizations VALUES(?,?)').run(o, 'CallOrg');
  const alice = seedUser(db, o, 'Alice', 'admin');
  const bob = seedUser(db, o, 'Bob', 'member');
  const A = (await req('/api/activate', 'POST', { code: alice.code, label: 'A' })).cookie;
  const B = (await req('/api/activate', 'POST', { code: bob.code, label: 'B' })).cookie;
  const cid = (await req('/api/conversations', 'POST', { type: 'direct', members: [bob.uid] }, A)).data.id;

  const wsB = new WebSocket(base.replace('http', 'ws') + '/ws', { origin, headers: { cookie: B } });
  sockets.push(wsB);
  await once(wsB, 'open');

  const events = [];
  wsB.on('message', (raw) => events.push(JSON.parse(raw)));

  // 1. Start call -> ringing + 32-char room ID + duplicate call 409
  const c1 = await req(`/api/conversations/${cid}/calls`, 'POST', { mode: 'video' }, A);
  assert.equal(c1.status, 201);
  assert.match(c1.data.room_id, /^[a-f0-9]{32}$/);
  assert.equal(c1.data.call.status, 'ringing');
  assert.equal((await req(`/api/conversations/${cid}/calls`, 'POST', { mode: 'audio' }, A)).status, 409);

  // Active calls lists the ringing call
  const active = (await req('/api/calls/active', 'GET', undefined, B)).data;
  assert.equal(active.length, 1);
  assert.equal(active[0].id, c1.data.call.id);

  // Accept -> active -> end
  const acc = await req(`/api/calls/${c1.data.call.id}/accept`, 'POST', {}, B);
  assert.equal(acc.status, 200);
  assert.equal(acc.data.call.status, 'active');
  assert.equal((await req(`/api/calls/${c1.data.call.id}/end`, 'POST', {}, A)).data.call.status, 'ended');

  // 2. Start second call -> decline
  const c2 = await req(`/api/conversations/${cid}/calls`, 'POST', { mode: 'audio' }, A);
  assert.equal((await req(`/api/calls/${c2.data.call.id}/decline`, 'POST', {}, B)).data.call.status, 'declined');

  // 3. Start third call -> auto-missed after CALL_RING_MS (600ms)
  const c3 = await req(`/api/conversations/${cid}/calls`, 'POST', { mode: 'video' }, A);
  await new Promise((r) => setTimeout(r, 750));
  const afterTimeout = (await req('/api/calls/active', 'GET', undefined, B)).data;
  assert.equal(afterTimeout.length, 0);
  assert.equal(db.prepare('SELECT status FROM calls WHERE id = ?').get(c3.data.call.id).status, 'missed');
  assert.ok(events.some((e) => e.type === 'call.ringing'));
  assert.ok(events.some((e) => e.type === 'call.missed'));
});

test('v3: Maia Remote workstation binding and strict target-only consent handoff', async (t) => {
  const { server, db, origin } = startTestServer(t);
  const base = await listen(server);
  const req = makeClient(base, origin);

  const o = id();
  db.prepare('INSERT INTO organizations VALUES(?,?)').run(o, 'RemoteOrg');
  const admin = seedUser(db, o, 'Admin', 'admin');
  const bob = seedUser(db, o, 'Bob', 'member');
  const A = (await req('/api/activate', 'POST', { code: admin.code, label: 'A' })).cookie;
  const B = (await req('/api/activate', 'POST', { code: bob.code, label: 'B' })).cookie;
  const cid = (await req('/api/conversations', 'POST', { type: 'direct', members: [bob.uid] }, A)).data.id;

  // Bob registers his workstation Remote ID
  const dev = await req('/api/remote/devices', 'POST', { label: 'PC Balcão', address: '482 910 331' }, B);
  assert.equal(dev.status, 201);
  assert.equal(dev.data.remote_address, '482910331');

  // Admin requests Remote support for Bob
  const rr = await req(
    `/api/conversations/${cid}/remote-requests`,
    'POST',
    { target_user_id: bob.uid, reason: 'Atualizar driver' },
    A
  );
  assert.equal(rr.status, 201);
  const reqId = rr.data.request.id;

  // STRICT CONSENT INVARIANT: Admin (even as org admin & requester) CANNOT approve on Bob's behalf!
  const bypassAttempt = await req(
    `/api/remote-requests/${reqId}/respond`,
    'POST',
    { decision: 'approve', address: '482910331' },
    A
  );
  assert.equal(bypassAttempt.status, 403);

  // Bob explicitly approves using his registered workstation
  const approved = await req(
    `/api/remote-requests/${reqId}/respond`,
    'POST',
    { decision: 'approve', device_id: dev.data.id },
    B
  );
  assert.equal(approved.status, 200);
  assert.equal(approved.data.request.status, 'approved');
  assert.equal(new URL(approved.data.url).searchParams.get('connect'), '482910331');

  // Bob deletes his registered workstation
  assert.equal((await req(`/api/remote/devices/${dev.data.id}`, 'DELETE', undefined, B)).status, 200);
  assert.equal((await req('/api/remote/devices', 'GET', undefined, B)).data.length, 0);
});

test('v3: Maia Chat private per-user history isolation, session rotation, and admin role management', async (t) => {
  const mockChat = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'Resposta privada IA' } }]
      })
    );
  });
  mockChat.listen(0, '127.0.0.1');
  await once(mockChat, 'listening');
  const chatBase = 'http://127.0.0.1:' + mockChat.address().port;
  t.after(async () => {
    mockChat.closeAllConnections();
    await new Promise((r) => mockChat.close(r));
  });

  const { server, db, origin, sockets } = startTestServer(t, {
    CHAT_URL: chatBase,
    CHAT_MODEL: 'maia-local',
    CHAT_TOKEN: 'tok'
  });
  const base = await listen(server);
  const req = makeClient(base, origin);

  const o = id();
  db.prepare('INSERT INTO organizations VALUES(?,?)').run(o, 'SecOrg');
  const admin = seedUser(db, o, 'Admin', 'admin');
  const bob = seedUser(db, o, 'Bob', 'member');
  const A = (await req('/api/activate', 'POST', { code: admin.code, label: 'A' })).cookie;
  const B = (await req('/api/activate', 'POST', { code: bob.code, label: 'B' })).cookie;

  // 1. Private AI history isolation
  assert.equal((await req('/api/integrations/chat', 'POST', { prompt: 'Resumo secreto A' }, A)).status, 200);
  assert.equal((await req('/api/integrations/chat/history', 'GET', undefined, A)).data.length, 1);
  assert.equal((await req('/api/integrations/chat/history', 'GET', undefined, B)).data.length, 0);
  assert.equal((await req('/api/integrations/chat/history', 'DELETE', undefined, A)).status, 200);
  assert.equal((await req('/api/integrations/chat/history', 'GET', undefined, A)).data.length, 0);

  // 2. Session rotation invalidates previous cookie & closes old WS immediately
  const wsA = new WebSocket(base.replace('http', 'ws') + '/ws', { origin, headers: { cookie: A } });
  sockets.push(wsA);
  await once(wsA, 'open');
  const wsClosed = once(wsA, 'close');

  const rotated = await req('/api/device/rotate', 'POST', {}, A);
  assert.equal(rotated.status, 200);
  assert.ok(rotated.cookie && rotated.cookie !== A);
  await wsClosed;
  assert.equal((await req('/api/me', 'GET', undefined, A)).status, 401);
  assert.equal((await req('/api/me', 'GET', undefined, rotated.cookie)).status, 200);

  // 3. Admin role management: last active admin cannot demote self; promote Bob -> can demote
  assert.equal((await req('/api/admin/role', 'POST', { id: admin.uid, role: 'member' }, rotated.cookie)).status, 400);
  assert.equal((await req('/api/admin/role', 'POST', { id: bob.uid, role: 'admin' }, rotated.cookie)).status, 200);
  assert.equal((await req('/api/admin/users', 'GET', undefined, B)).status, 200);
  assert.equal((await req('/api/admin/role', 'POST', { id: bob.uid, role: 'member' }, rotated.cookie)).status, 200);
  assert.equal((await req('/api/admin/users', 'GET', undefined, B)).status, 403);
});
