import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createApp } from '../server/index.js';
import { id, address, activateCode } from '../server/identity.js';
import { meetInvite, remoteInvite, normalizeRemoteAddress, streamMaia } from '../server/integrations.js';

test('P2 contract: Maia Meet room ID matches upstream /^[a-zA-Z0-9]{3,32}$/ validation', () => {
  const upstreamMeetServer = '/home/roberto/projects/maia-meet/signaling/src/server.js';
  const upstreamMeetClient = '/home/roberto/projects/maia-meet/client/js/app.js';
  const meetRegex = /^[a-zA-Z0-9]{3,32}$/;

  if (existsSync(upstreamMeetServer) && existsSync(upstreamMeetClient)) {
    const serverSrc = readFileSync(upstreamMeetServer, 'utf8');
    const clientSrc = readFileSync(upstreamMeetClient, 'utf8');
    assert.ok(serverSrc.includes('[a-zA-Z0-9]{3,32}'), 'Pinned Maia Meet signaling room regex check');
    assert.ok(clientSrc.includes("searchParams.get('room')"), 'Pinned Maia Meet room query param check');
    assert.ok(clientSrc.includes('[a-zA-Z0-9]{3,32}'), 'Pinned Maia Meet client room regex check');
  }

  for (let i = 0; i < 20; i++) {
    const href = meetInvite({ MEET_URL: 'https://meet.example/' });
    const room = new URL(href).searchParams.get('room');
    assert.match(room, meetRegex, `Room ID "${room}" must satisfy Maia Meet 3-32 alphanumeric rule`);
    assert.equal(room.length, 32);
  }
});

test('P2 contract: Maia Remote handoff URL matches upstream /?connect=<9digits> and normalization', () => {
  const upstreamRemoteClient = '/home/roberto/projects/maia-remote/client/js/app.js';
  const upstreamRemoteRegistry = '/home/roberto/projects/maia-remote/server/src/registry.js';

  if (existsSync(upstreamRemoteClient) && existsSync(upstreamRemoteRegistry)) {
    const clientSrc = readFileSync(upstreamRemoteClient, 'utf8');
    const regSrc = readFileSync(upstreamRemoteRegistry, 'utf8');
    assert.ok(clientSrc.includes("queryParams.get('connect')"), 'Pinned Maia Remote connect query param');
    assert.ok(regSrc.includes('normalizeAddress'), 'Pinned Maia Remote normalizeAddress helper');
  }

  assert.equal(normalizeRemoteAddress('123 456 789'), '123456789');
  assert.equal(normalizeRemoteAddress('123-456-789'), '123456789');
  assert.equal(normalizeRemoteAddress('12345678'), null);

  const url = new URL(remoteInvite({ REMOTE_URL: 'https://remote.example/' }, '987 654 321'));
  assert.equal(url.searchParams.get('connect'), '987654321');
});

test('P2 contract: Maia Chat SSE streaming and non-streaming enforce rag_enabled:false and bearer auth', async (t) => {
  const upstreamChatRoute = '/home/roberto/projects/maia-chat/server/routes/chat.js';
  if (existsSync(upstreamChatRoute)) {
    const chatSrc = readFileSync(upstreamChatRoute, 'utf8');
    assert.ok(chatSrc.includes('body.rag_enabled !== false'), 'Pinned Maia Chat rag_enabled opt-out check');
    assert.ok(chatSrc.includes('text/event-stream'), 'Pinned Maia Chat SSE content type check');
    assert.ok(chatSrc.includes('data: [DONE]'), 'Pinned Maia Chat SSE terminator check');
  }

  // Real local mock Maia Chat server implementing OpenAI/Maia Chat non-stream & SSE protocol
  const seenRequests = [];
  const mockChat = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    seenRequests.push({ url: req.url, auth: req.headers.authorization, body });

    if (req.url !== '/v1/chat/completions' || req.headers.authorization !== 'Bearer secret-token') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'Unauthorized' } }));
    }

    if (body.stream === false) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          id: 'chatcmpl-test',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'Resposta direta' } }]
        })
      );
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform'
    });
    const tokens = ['Olá, ', 'equipe ', 'EcoSystem!'];
    for (const tok of tokens) {
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-stream',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { content: tok }, finish_reason: null }]
        })}\n\n`
      );
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });

  mockChat.listen(0, '127.0.0.1');
  await once(mockChat, 'listening');
  const chatBase = 'http://127.0.0.1:' + mockChat.address().port;

  const dir = mkdtempSync(join(tmpdir(), 'maia-work-p2-'));
  const origin = 'http://127.0.0.1:3085';
  const app = createApp({
    DB_PATH: join(dir, 'work.sqlite'),
    FILES_PATH: join(dir, 'files'),
    PUBLIC_ORIGIN: origin,
    DEV_HTTP: '1',
    CHAT_URL: chatBase,
    CHAT_MODEL: 'maia-local',
    CHAT_TOKEN: 'secret-token'
  });

  t.after(async () => {
    app.server.closeAllConnections();
    mockChat.closeAllConnections();
    await new Promise((r) => app.server.close(r));
    await new Promise((r) => mockChat.close(r));
    rmSync(dir, { recursive: true, force: true });
  });

  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const workBase = 'http://127.0.0.1:' + app.server.address().port;

  // Seed user and activate
  const o = id();
  app.db.prepare('INSERT INTO organizations VALUES(?,?)').run(o, 'ChatOrg');
  const uid = id();
  app.db
    .prepare('INSERT INTO users(id,org_id,address,name,email,role) VALUES(?,?,?,?,?,?)')
    .run(uid, o, address(app.db), 'Admin', 'admin@chat.test', 'admin');
  const code = activateCode(app.db, uid);

  const actRes = await fetch(workBase + '/api/activate', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ code, label: 'test' })
  });
  const cookie = actRes.headers.get('set-cookie').split(';')[0];

  // 1. Direct streamMaia helper check
  const deltas = [];
  const full = await streamMaia(
    { CHAT_URL: chatBase, CHAT_MODEL: 'maia-local', CHAT_TOKEN: 'secret-token' },
    'Resuma o turno',
    { onDelta: (d) => deltas.push(d) }
  );
  assert.equal(full, 'Olá, equipe EcoSystem!');
  assert.deepEqual(deltas, ['Olá, ', 'equipe ', 'EcoSystem!']);

  // 2. End-to-end HTTP SSE via POST /api/integrations/chat/stream
  const sseRes = await fetch(workBase + '/api/integrations/chat/stream', {
    method: 'POST',
    headers: { origin, cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'Qual a pauta?' })
  });
  assert.equal(sseRes.status, 200);
  assert.match(sseRes.headers.get('content-type') || '', /text\/event-stream/);
  const sseText = await sseRes.text();
  assert.ok(sseText.includes('"delta":"Olá, "'));
  assert.ok(sseText.includes('"delta":"EcoSystem!"'));
  assert.ok(sseText.includes('data: [DONE]'));

  // 3. End-to-end non-streaming via POST /api/integrations/chat
  const jsonRes = await fetch(workBase + '/api/integrations/chat', {
    method: 'POST',
    headers: { origin, cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'Teste direto' })
  });
  assert.equal(jsonRes.status, 200);
  assert.equal((await jsonRes.json()).answer, 'Resposta direta');

  // Verify every upstream request enforced rag_enabled: false and single explicit user prompt
  assert.equal(seenRequests.length, 3);
  for (const r of seenRequests) {
    assert.equal(r.body.rag_enabled, false);
    assert.equal(r.body.messages.length, 1);
    assert.equal(r.body.messages[0].role, 'user');
    assert.equal(r.auth, 'Bearer secret-token');
  }
});
