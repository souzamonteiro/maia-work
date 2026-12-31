import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createApp } from '../server/index.js';

function startTestServer(t, extraEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'maia-work-v5-'));
  const origin = 'http://127.0.0.1:3085';
  const app = createApp({
    DB_PATH: join(dir, 'work.sqlite'),
    FILES_PATH: join(dir, 'files'),
    PUBLIC_ORIGIN: origin,
    DEV_HTTP: '1',
    ...extraEnv
  });
  t.after(async () => {
    app.server.closeAllConnections();
    await new Promise((r) => app.server.close(r));
    rmSync(dir, { recursive: true, force: true });
  });
  return { ...app, dir, origin };
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

function makeClient(base, origin) {
  return async function req(path, method = 'GET', body, cookie) {
    const headers = { origin };
    if (cookie) headers.cookie = cookie;
    let payload;
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(base + path, { method, headers, body: payload });
    const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    const ct = res.headers.get('content-type') || '';
    const data = ct.includes('json') ? await res.json() : await res.text();
    return { status: res.status, headers: res.headers, setCookies, data };
  };
}

function cookiePair(setCookies, name) {
  const found = setCookies.find((c) => c.startsWith(name + '='));
  return found ? found.split(';')[0] : null;
}

test('v5: company profile editing, admin integrations config (write-only token + dynamic Meet CSP), Maia IA as real user DM, and instant Meet', async (t) => {
  // Local mock Maia Chat server (optional auth, /v1/models + streaming /v1/chat/completions)
  const seenChatBodies = [];
  const mockChat = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ object: 'list', data: [{ id: 'qwen2.5:3b' }, { id: 'llama3.2:3b' }] }));
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    seenChatBodies.push(body);
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write(
      `data: ${JSON.stringify({
        choices: [{ delta: { content: 'Olá! ' } }]
      })}\n\n`
    );
    res.write(
      `data: ${JSON.stringify({
        choices: [{ delta: { content: 'Sou a Maia IA no Maia Work.' } }]
      })}\n\n`
    );
    res.write('data: [DONE]\n\n');
    res.end();
  });
  mockChat.listen(0, '127.0.0.1');
  await once(mockChat, 'listening');
  const chatBase = 'http://127.0.0.1:' + mockChat.address().port;
  t.after(async () => {
    mockChat.closeAllConnections();
    await new Promise((r) => mockChat.close(r));
  });

  const { server, origin } = startTestServer(t);
  const base = await listen(server);
  const req = makeClient(base, origin);

  // Setup org + admin + member Bob
  const setup = await req('/api/setup', 'POST', {
    organization: 'EcoSystem',
    name: 'Admin',
    email: 'admin@eco.test',
    phone: '11999990001',
    label: 'AdminPC'
  });
  const A = cookiePair(setup.setCookies, 'maia_session');
  const bobCreated = await req('/api/admin/users', 'POST', { name: 'Bob', email: 'bob@eco.test' }, A);
  const B = cookiePair((await req('/api/activate', 'POST', { code: bobCreated.data.code, label: 'BobPC' })).setCookies, 'maia_session');

  // 1. Edit company profile (member forbidden, admin succeeds)
  assert.equal((await req('/api/admin/org', 'PATCH', { name: 'Hack' }, B)).status, 403);
  const orgUpd = await req(
    '/api/admin/org',
    'PATCH',
    {
      name: 'EcoSystem Ltda',
      cnpj: '12.345.678/0001-99',
      email: 'contato@ecosystem.test',
      phone: '(11) 3333-4444',
      website: 'https://ecosystem.test',
      address_line: 'Av. Central, 100',
      description: 'Comunicação corporativa interna'
    },
    A
  );
  assert.equal(orgUpd.status, 200);
  assert.equal(orgUpd.data.name, 'EcoSystem Ltda');
  assert.equal(orgUpd.data.cnpj, '12.345.678/0001-99');
  assert.equal((await req('/api/org', 'GET', undefined, B)).data.name, 'EcoSystem Ltda');

  // 2. Discover models on Maia Chat (no token required!) & save integrations via Admin API
  const modelsRes = await req(
    '/api/admin/integrations/chat-models?chat_url=' + encodeURIComponent(chatBase),
    'GET',
    undefined,
    A
  );
  assert.equal(modelsRes.status, 200);
  assert.deepEqual(modelsRes.data.models, ['qwen2.5:3b', 'llama3.2:3b']);

  assert.equal((await req('/api/admin/integrations', 'PATCH', { meet_url: 'https://meet.example/' }, B)).status, 403);
  const intSaved = await req(
    '/api/admin/integrations',
    'PATCH',
    {
      meet_url: 'https://meet.maiaplatform.org/',
      remote_url: 'https://remote.maiaplatform.org/',
      chat_url: chatBase,
      chat_model: 'qwen2.5:3b',
      chat_token: 'super-secret-token'
    },
    A
  );
  assert.equal(intSaved.status, 200);
  assert.equal(intSaved.data.has_chat_token, true);
  assert.equal('chat_token' in intSaved.data, false, 'Secret token must never be returned to clients');

  // Dynamic CSP must include configured Meet origin in frame-src
  const homeRes = await req('/', 'GET');
  assert.match(homeRes.headers.get('content-security-policy') || '', /frame-src 'self' https:\/\/meet\.maiaplatform\.org/);

  // Instant Meet conference room matches Maia Meet 32-char hex contract
  const instant = await req('/api/meet/instant', 'POST', {}, B);
  assert.equal(instant.status, 200);
  assert.match(instant.data.room_id, /^[a-f0-9]{32}$/);

  // 2b. Setting ONLY chat_url (empty chat_model + empty token) automatically enables Maia IA
  //     and auto-pins Maia IA at the top of every user's /api/conversations!
  const minimalChat = await req(
    '/api/admin/integrations',
    'PATCH',
    { chat_url: chatBase, chat_model: '', clear_chat_token: true },
    A
  );
  assert.equal(minimalChat.status, 200);
  const autoConvsBob = (await req('/api/conversations', 'GET', undefined, B)).data;
  assert.ok(autoConvsBob.length >= 1 && autoConvsBob[0].is_assistant === true, 'Maia IA must appear automatically in every user conversation list');
  assert.equal(autoConvsBob[0].title, 'Maia IA');

  // 3. Maia IA appears as a real contact (is_bot:true, online:true), excluded from human admin directory/quota
  const contacts = (await req('/api/contacts', 'GET', undefined, A)).data;
  const botContact = contacts.find((c) => c.is_bot);
  assert.ok(botContact, 'Maia IA must appear in contacts when Chat is configured');
  assert.equal(botContact.name, 'Maia IA');
  assert.equal(botContact.online, true);
  assert.equal((await req('/api/admin/users', 'GET', undefined, A)).data.length, 2, 'Bot must not appear in human staff list');

  // 4. Open private DM with Maia IA, send a message, stream durable reply, verify privacy isolation
  const botConvA = await req('/api/assistant/conversation', 'POST', {}, A);
  assert.equal(botConvA.status, 201);
  const cidA = botConvA.data.id;

  const userMsg = await req(
    `/api/conversations/${cidA}/messages`,
    'POST',
    { body: 'Resuma nossas metas do trimestre', client_id: 'bot-q1' },
    A
  );
  assert.equal(userMsg.status, 201);

  const replySse = await req(`/api/conversations/${cidA}/assistant-reply`, 'POST', {}, A);
  assert.equal(replySse.status, 200);
  assert.ok(replySse.data.includes('Sou a Maia IA no Maia Work.'));
  assert.ok(replySse.data.includes('data: [DONE]'));

  // Verify reply was persisted as a durable message authored by Maia IA bot
  const msgsA = (await req(`/api/conversations/${cidA}/messages`, 'GET', undefined, A)).data;
  assert.equal(msgsA.length, 2);
  assert.equal(msgsA[1].sender, 'Maia IA');
  assert.equal(msgsA[1].body, 'Olá! Sou a Maia IA no Maia Work.');

  // Verify upstream Maia Chat call enforced rag_enabled:false and ONLY messages from this Maia IA DM
  assert.equal(seenChatBodies.length, 1);
  assert.equal(seenChatBodies[0].rag_enabled, false);
  assert.equal(seenChatBodies[0].messages.length, 1);
  assert.equal(seenChatBodies[0].messages[0].content, 'Resuma nossas metas do trimestre');

  // Privacy: Bob CANNOT read Admin's Maia IA DM (404), and cannot trigger assistant-reply on a human DM (400)
  assert.equal((await req(`/api/conversations/${cidA}/messages`, 'GET', undefined, B)).status, 404);
  const humanDm = (await req('/api/conversations', 'POST', { type: 'direct', members: [bobCreated.data.id] }, A)).data.id;
  assert.equal((await req(`/api/conversations/${humanDm}/assistant-reply`, 'POST', {}, A)).status, 400);
});
