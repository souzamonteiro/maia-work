import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { createApp } from '../server/index.js';
import { sendMail } from '../server/mailer.js';

function startTestServer(t, extraEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'maia-work-v4-'));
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
    const data = (res.headers.get('content-type') || '').includes('json') ? await res.json() : null;
    return { status: res.status, setCookies, data };
  };
}

function cookiePair(setCookies, name) {
  const found = setCookies.find((c) => c.startsWith(name + '='));
  return found ? found.split(';')[0] : null;
}

test('v4: zero-CLI web setup (atomic one-time), self-service access request, live WS admin alert, auto-claim, rejection, and second device', async (t) => {
  const { server, origin, sockets } = startTestServer(t);
  const base = await listen(server);
  const req = makeClient(base, origin);

  // 1. Fresh DB reports initialized=false
  const st0 = await req('/api/setup/status');
  assert.equal(st0.status, 200);
  assert.equal(st0.data.initialized, false);

  // 2. First-run web setup creates org + first admin + permanent 9-digit Maia ID
  const setup = await req('/api/setup', 'POST', {
    organization: 'EcoSystem',
    name: 'Roberto Admin',
    email: 'admin@eco.test',
    phone: '(11) 99999-0001',
    label: 'Notebook Admin'
  });
  assert.equal(setup.status, 201);
  assert.match(setup.data.address, /^\d{9}$/);
  const adminCookie = cookiePair(setup.setCookies, 'maia_session');
  assert.ok(adminCookie);

  // 3. Second setup attempt is permanently rejected (409)
  const setupDup = await req('/api/setup', 'POST', {
    organization: 'EvilOrg',
    name: 'Attacker',
    email: 'evil@eco.test',
    phone: '000000000',
    label: 'Bad'
  });
  assert.equal(setupDup.status, 409);

  // Admin connects WS to observe real-time approval alert
  const wsAdmin = new WebSocket(base.replace('http', 'ws') + '/ws', {
    origin,
    headers: { cookie: adminCookie }
  });
  sockets.push(wsAdmin);
  await once(wsAdmin, 'open');

  const pendingEvt = new Promise((resolve) =>
    wsAdmin.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.type === 'admin.pending_requests' && m.count === 1) resolve(m);
    })
  );

  // 4. Employee submits self-service access request (no code!)
  const accessReq = await req('/api/access-requests', 'POST', {
    name: 'Maria Silva',
    email: 'maria@eco.test',
    phone: '(11) 98888-1234',
    department: 'Comercial',
    label: 'Celular Maria'
  });
  assert.equal(accessReq.status, 201);
  const pendingCookie = cookiePair(accessReq.setCookies, 'maia_pending_req');
  assert.ok(pendingCookie);
  await pendingEvt;

  // Cannot claim BEFORE admin approves (401)
  assert.equal((await req('/api/access-requests/claim', 'POST', {}, pendingCookie)).status, 401);

  // Admin approves request -> creates Maria with permanent 9-digit Maia ID
  const approve = await req(
    `/api/admin/access-requests/${accessReq.data.id}/approve`,
    'POST',
    {},
    adminCookie
  );
  assert.equal(approve.status, 200);
  assert.match(approve.data.address, /^\d{9}$/);
  assert.equal(approve.data.created_new_user, true);

  // Employee claims session automatically using pending cookie
  const claimed = await req('/api/access-requests/claim', 'POST', {}, pendingCookie);
  assert.equal(claimed.status, 200);
  const mariaCookie = cookiePair(claimed.setCookies, 'maia_session');
  assert.ok(mariaCookie);

  // Re-claiming same request is rejected (single-use!)
  assert.equal((await req('/api/access-requests/claim', 'POST', {}, pendingCookie)).status, 401);

  // Maria is logged in with her permanent 9-digit Maia ID and CANNOT access admin queue (403)
  const mariaMe = await req('/api/me', 'GET', undefined, mariaCookie);
  assert.equal(mariaMe.status, 200);
  assert.equal(mariaMe.data.address, approve.data.address);
  assert.equal((await req('/api/admin/access-requests', 'GET', undefined, mariaCookie)).status, 403);

  // 5. Existing employee (Maria) requests a SECOND device with same email -> reuses same Maia ID
  const req2 = await req('/api/access-requests', 'POST', {
    name: 'Maria Silva',
    email: 'maria@eco.test',
    phone: '(11) 98888-1234',
    label: 'PC Escritório Maria'
  });
  const pending2 = cookiePair(req2.setCookies, 'maia_pending_req');
  const approve2 = await req(
    `/api/admin/access-requests/${req2.data.id}/approve`,
    'POST',
    {},
    adminCookie
  );
  assert.equal(approve2.status, 200);
  assert.equal(approve2.data.created_new_user, false);
  assert.equal(approve2.data.address, mariaMe.data.address);
  const claimed2 = await req('/api/access-requests/claim', 'POST', {}, pending2);
  assert.equal(claimed2.status, 200);

  // 6. Rejected request cannot be claimed
  const badReq = await req('/api/access-requests', 'POST', {
    name: 'Estranho',
    email: 'stranger@outside.test',
    phone: '11900000000',
    label: 'Desconhecido'
  });
  const badPending = cookiePair(badReq.setCookies, 'maia_pending_req');
  assert.equal(
    (await req(`/api/admin/access-requests/${badReq.data.id}/reject`, 'POST', {}, adminCookie)).status,
    200
  );
  assert.equal((await req('/api/access-requests/status', 'GET', undefined, badPending)).data.status, 'rejected');
  assert.equal((await req('/api/access-requests/claim', 'POST', {}, badPending)).status, 401);
});

test('v4: native zero-dependency SMTP mailer delivers notification to mock SMTP server', async (t) => {
  const received = [];
  const smtp = net.createServer((socket) => {
    let inData = false;
    let bodyBuf = '';
    socket.write('220 mock.smtp ESMTP\r\n');
    socket.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      if (inData) {
        bodyBuf += text;
        if (bodyBuf.includes('\r\n.\r\n')) {
          received.push(bodyBuf);
          inData = false;
          socket.write('250 OK queued\r\n');
        }
        return;
      }
      for (const line of text.split('\r\n').filter(Boolean)) {
        if (line.startsWith('EHLO')) socket.write('250-mock.smtp\r\n250 AUTH PLAIN\r\n');
        else if (line.startsWith('AUTH PLAIN')) socket.write('235 Authenticated\r\n');
        else if (line.startsWith('MAIL FROM:')) socket.write('250 OK\r\n');
        else if (line.startsWith('RCPT TO:')) socket.write('250 OK\r\n');
        else if (line === 'DATA') {
          inData = true;
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
        } else if (line === 'QUIT') {
          socket.write('221 Bye\r\n');
          socket.end();
        }
      }
    });
  });

  smtp.listen(0, '127.0.0.1');
  await once(smtp, 'listening');
  t.after(() => smtp.close());

  const res = await sendMail(
    {
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(smtp.address().port),
      SMTP_SECURE: '0',
      SMTP_STARTTLS: '0',
      SMTP_USER: 'mailer',
      SMTP_PASS: 'secret',
      SMTP_FROM: 'noreply@maiaplatform.org',
      PUBLIC_ORIGIN: 'https://work.maiaplatform.org'
    },
    {
      to: 'maria@eco.test',
      subject: 'Maia Work — Acesso aprovado',
      text: 'Bem-vinda ao Maia Work!'
    }
  );
  assert.equal(res.sent, true);
  assert.equal(received.length, 1);
  assert.ok(received[0].includes('Bem-vinda ao Maia Work!'));
});
