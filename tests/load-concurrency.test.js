import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createApp } from '../server/index.js';
import { id, address, activateCode } from '../server/identity.js';

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx];
}

test('Load & concurrency: 10 concurrent users, 100 messages + 20 idempotent retries, WAL integrity & p50/p95 latency', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'maia-work-load-'));
  const origin = 'http://127.0.0.1:3085';
  const { server, db } = createApp({
    DB_PATH: join(dir, 'work.sqlite'),
    FILES_PATH: join(dir, 'files'),
    PUBLIC_ORIGIN: origin,
    DEV_HTTP: '1',
    RATE_LIMIT_USER: '1000'
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    rmSync(dir, { recursive: true, force: true });
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;

  const orgId = id();
  db.prepare('INSERT INTO organizations VALUES(?,?)').run(orgId, 'LoadOrg');

  const users = [];
  for (let i = 0; i < 10; i++) {
    const uid = id();
    db.prepare('INSERT INTO users(id,org_id,address,name,email,role) VALUES(?,?,?,?,?,?)').run(
      uid,
      orgId,
      address(db),
      `User ${i}`,
      `user${i}@load.test`,
      i === 0 ? 'admin' : 'member'
    );
    const code = activateCode(db, uid);
    const res = await fetch(base + '/api/activate', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ code, label: `PC-${i}` })
    });
    assert.equal(res.status, 200);
    users.push({ uid, cookie: res.headers.get('set-cookie').split(';')[0] });
  }

  const groupRes = await fetch(base + '/api/conversations', {
    method: 'POST',
    headers: { origin, cookie: users[0].cookie, 'content-type': 'application/json' },
    body: JSON.stringify({
      type: 'group',
      title: 'Operação Geral',
      members: users.slice(1).map((u) => u.uid)
    })
  });
  assert.equal(groupRes.status, 201);
  const cid = (await groupRes.json()).id;

  const latencies = [];
  const tasks = [];

  // 10 users x 10 unique messages = 100 unique messages + 20 concurrent duplicate retries
  for (let uIdx = 0; uIdx < users.length; uIdx++) {
    for (let mIdx = 0; mIdx < 10; mIdx++) {
      const clientId = `load-${uIdx}-${mIdx}`;
      const sendOnce = async () => {
        const start = performance.now();
        const r = await fetch(`${base}/api/conversations/${cid}/messages`, {
          method: 'POST',
          headers: { origin, cookie: users[uIdx].cookie, 'content-type': 'application/json' },
          body: JSON.stringify({ body: `msg ${uIdx}-${mIdx}`, client_id: clientId })
        });
        latencies.push(performance.now() - start);
        assert.equal(r.status, 201);
      };
      tasks.push(sendOnce());
      if (mIdx < 2) tasks.push(sendOnce()); // concurrent duplicate retry with same client_id
    }
  }

  await Promise.all(tasks);

  const count = db.prepare('SELECT count(*) AS n FROM messages WHERE conversation_id = ?').get(cid).n;
  assert.equal(count, 100, 'Expected exactly 100 deduplicated messages with zero drops');
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');

  latencies.sort((a, b) => a - b);
  const p50 = percentile(latencies, 50);
  const p95 = percentile(latencies, 95);
  assert.ok(p95 < 1000, `Expected p95 < 1000ms under 120 concurrent writes, got ${p95.toFixed(1)}ms`);
  console.log(
    `Load benchmark (120 concurrent writes -> 100 unique msgs): p50=${p50.toFixed(2)}ms p95=${p95.toFixed(2)}ms max=${latencies.at(-1).toFixed(2)}ms`
  );
});
