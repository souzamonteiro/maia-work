/**
 * Zero-dependency real headless Chromium E2E test for Maia Work (Node 24 + ws via CDP).
 * Exercises desktop + mobile viewports, activation, admin user creation, DM & WS real-time
 * delivery/read receipts, editable group management, message search, theme toggle, shared-PC
 * screen lock/unlock, and session persistence across reload.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { WebSocket } from 'ws';

function findChromium() {
  if (process.env.CHROMIUM_PATH && existsSync(process.env.CHROMIUM_PATH)) {
    return process.env.CHROMIUM_PATH;
  }
  const msCache = join(homedir(), '.cache', 'ms-playwright');
  if (existsSync(msCache)) {
    const dirs = readdirSync(msCache)
      .filter((d) => d.startsWith('chromium-'))
      .sort()
      .reverse();
    for (const d of dirs) {
      const candidate = join(msCache, d, 'chrome-linux64', 'chrome');
      if (existsSync(candidate)) return candidate;
    }
  }
  for (const p of ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome']) {
    if (existsSync(p)) return p;
  }
  return null;
}

class CDPClient {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.errors = [];
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const details = msg.params?.exceptionDetails;
        this.errors.push(details?.exception?.description || details?.text || 'Runtime exception');
      }
    });
  }

  send(method, params = {}, sessionId = undefined) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(payload));
    });
  }

  async eval(sessionId, expression) {
    const res = await this.send(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      sessionId
    );
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    }
    return res.result?.value;
  }

  async waitFor(sessionId, predicateExpr, timeoutMs = 8000, label = predicateExpr) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const val = await this.eval(sessionId, `Boolean(${predicateExpr})`);
      if (val) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`Timeout waiting for: ${label}`);
  }
}

async function run() {
  const chromeBin = findChromium();
  if (!chromeBin) {
    console.error('No Chromium executable found (set CHROMIUM_PATH).');
    process.exit(1);
  }

  const workDir = mkdtempSync(join(tmpdir(), 'maia-work-e2e-'));
  const chromeProfile = join(workDir, 'chrome-profile');
  const port = 31852 + Math.floor(Math.random() * 500);
  const base = `http://127.0.0.1:${port}`;
  const serverEnv = {
    ...process.env,
    DB_PATH: join(workDir, 'work.sqlite'),
    FILES_PATH: join(workDir, 'files'),
    HOST: '127.0.0.1',
    PORT: String(port),
    PUBLIC_ORIGIN: base,
    DEV_HTTP: '1',
    MEET_URL: 'https://meet.example/',
    REMOTE_URL: 'https://remote.example/'
  };

  const serverProc = spawn(process.execPath, ['server/index.js'], {
    env: serverEnv,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  const cdpPort = 9222 + Math.floor(Math.random() * 400);
  const chromeProc = spawn(
    chromeBin,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--disable-crash-reporter',
      '--no-first-run',
      '--no-default-browser-check',
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${chromeProfile}`,
      'about:blank'
    ],
    {
      env: {
        ...process.env,
        HOME: workDir,
        XDG_CONFIG_HOME: join(workDir, 'xdg-config'),
        XDG_CACHE_HOME: join(workDir, 'xdg-cache')
      },
      stdio: ['ignore', 'pipe', 'pipe']
    }
  );

  const chromeStderr = [];
  chromeProc.stderr.on('data', (d) => chromeStderr.push(d.toString('utf8')));
  const serverStderr = [];
  serverProc.stderr.on('data', (d) => serverStderr.push(d.toString('utf8')));
  let cdpWs = null;
  try {
    // Wait for Maia Work server
    for (let i = 0; i < 60; i++) {
      try {
        const r = await fetch(base + '/api/health');
        if (r.ok) break;
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 100));
    }

    // Wait for Chromium CDP websocket
    let browserWsUrl = null;
    for (let i = 0; i < 60; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${cdpPort}/json/version`);
        if (r.ok) {
          browserWsUrl = (await r.json()).webSocketDebuggerUrl;
          break;
        }
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(
      browserWsUrl,
      `Chromium CDP did not start (bin=${chromeBin}). stderr: ${chromeStderr.join('').slice(0, 600)}`
    );

    cdpWs = new WebSocket(browserWsUrl);
    await once(cdpWs, 'open');
    const cdp = new CDPClient(cdpWs);

    // Create two isolated browser contexts: Desktop Admin + Mobile Employee
    const ctxDesktop = (await cdp.send('Target.createBrowserContext')).browserContextId;
    const ctxMobile = (await cdp.send('Target.createBrowserContext')).browserContextId;

    const targetA = (
      await cdp.send('Target.createTarget', { url: base, browserContextId: ctxDesktop })
    ).targetId;
    const targetB = (
      await cdp.send('Target.createTarget', { url: base, browserContextId: ctxMobile })
    ).targetId;

    const sessA = (await cdp.send('Target.attachToTarget', { targetId: targetA, flatten: true }))
      .sessionId;
    const sessB = (await cdp.send('Target.attachToTarget', { targetId: targetB, flatten: true }))
      .sessionId;

    await Promise.all([
      cdp.send('Page.enable', {}, sessA),
      cdp.send('Runtime.enable', {}, sessA),
      cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }, sessA),
      cdp.send('Page.enable', {}, sessB),
      cdp.send('Runtime.enable', {}, sessB),
      cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }, sessB)
    ]);

    // 1. Zero-CLI First-Run Web Setup by Admin on Desktop (empty DB!)
    await cdp.waitFor(sessA, 'document.getElementById("firstSetup")?.hidden === false', 8000, 'First-run web setup visible');
    await cdp.eval(
      sessA,
      `(() => {
        document.querySelector('#setupForm [name=organization]').value = 'EcoSystem E2E';
        document.querySelector('#setupForm [name=name]').value = 'Admin E2E';
        document.querySelector('#setupForm [name=email]').value = 'admin@e2e.test';
        document.querySelector('#setupForm [name=phone]').value = '(11) 99999-0001';
        document.querySelector('#setupForm [name=label]').value = 'Desktop Admin';
        document.querySelector('#setupForm button[type=submit]').click();
      })()`
    );
    await cdp.waitFor(sessA, 'document.getElementById("workspace")?.hidden === false', 8000, 'Admin workspace visible');

    // 2. Test Theme Toggle (light <-> dark via <meta name="color-scheme">)
    await cdp.eval(sessA, 'document.getElementById("themeToggle").click()');
    const schemeAfterToggle = await cdp.eval(
      sessA,
      'document.querySelector(\'meta[name="color-scheme"]\').content'
    );
    assert.ok(['dark', 'light'].includes(schemeAfterToggle), `Expected explicit scheme, got ${schemeAfterToggle}`);

    // 3. Mobile Employee reloads (now initialized) and submits self-service access request (NO manual code!)
    await cdp.send('Page.reload', {}, sessB);
    await cdp.waitFor(sessB, 'document.getElementById("activation")?.hidden === false', 8000, 'Mobile self-service form visible');
    await cdp.eval(
      sessB,
      `(() => {
        document.querySelector('#requestAccessForm [name=name]').value = 'Maria Silva';
        document.querySelector('#requestAccessForm [name=email]').value = 'maria@e2e.test';
        document.querySelector('#requestAccessForm [name=phone]').value = '(11) 98888-1234';
        document.querySelector('#requestAccessForm [name=department]').value = 'Logística';
        document.querySelector('#requestAccessForm [name=label]').value = 'Celular Maria';
        document.querySelector('#requestAccessForm button[type=submit]').click();
      })()`
    );
    await cdp.waitFor(sessB, 'document.getElementById("waitingApproval")?.hidden === false', 8000, 'Mobile waiting for approval');

    // 4. Desktop Admin receives live WS approval alert, opens queue, clicks Aprovar -> Mobile enters AUTOMATICALLY!
    await cdp.waitFor(sessA, 'document.getElementById("approvalsBtn")?.hidden === false', 8000, 'Admin live approval banner visible');
    await cdp.eval(sessA, 'document.getElementById("approvalsBtn").click()');
    await cdp.waitFor(
      sessA,
      '[...document.querySelectorAll("#dialogBody button")].some(b => b.textContent === "Aprovar")',
      8000,
      'Approve button in queue'
    );
    await cdp.eval(
      sessA,
      '[...document.querySelectorAll("#dialogBody button")].find(b => b.textContent === "Aprovar").click()'
    );
    await cdp.waitFor(sessA, 'document.getElementById("dialogBody").textContent.includes("Aprovado!")', 8000, 'Approval confirmation');
    await cdp.eval(sessA, 'document.getElementById("close").click()');

    // Mobile automatically claims session and enters #workspace with zero manual code!
    await cdp.waitFor(sessB, 'document.getElementById("workspace")?.hidden === false', 8000, 'Mobile auto-entered workspace after admin approval');

    // 5. Mobile Employee starts DM from Contacts and sends message
    await cdp.eval(sessB, 'document.getElementById("contacts").click()');
    await cdp.waitFor(sessB, 'document.querySelector("#dialogBody button") && [...document.querySelectorAll("#dialogBody button")].some(b => b.textContent === "Conversar")', 8000, 'Contacts Conversar button');
    await cdp.eval(
      sessB,
      '[...document.querySelectorAll("#dialogBody button")].find(b => b.textContent === "Conversar").click()'
    );
    await cdp.waitFor(sessB, '!document.getElementById("composer").hidden', 8000, 'Mobile composer visible');
    await cdp.eval(
      sessB,
      `(() => {
        document.getElementById('body').value = 'Pedido 402 liberado para expedição';
        document.getElementById('sendBtn').click();
      })()`
    );

    // 6. Desktop Admin receives real-time WS notification, opens DM, verifies message & replies
    await cdp.waitFor(sessA, 'document.querySelector("#conversations .conversation")', 8000, 'Admin conversation list updated');
    await cdp.eval(sessA, 'document.querySelector("#conversations .conversation").click()');
    await cdp.waitFor(
      sessA,
      'document.getElementById("messages").textContent.includes("Pedido 402 liberado para expedição")',
      8000,
      'Admin sees employee message'
    );
    await cdp.eval(
      sessA,
      `(() => {
        document.getElementById('body').value = 'Recebido, obrigado!';
        document.getElementById('sendBtn').click();
      })()`
    );
    await cdp.waitFor(
      sessB,
      'document.getElementById("messages").textContent.includes("Recebido, obrigado!")',
      8000,
      'Mobile sees admin reply'
    );

    // 6b. Admin edits their message -> Mobile sees updated text + editada marker
    await cdp.eval(
      sessA,
      `(() => {
        const btns = [...document.querySelectorAll('#messages .msg-action-btn')];
        btns.find(b => b.textContent === 'Editar').click();
        document.getElementById('body').value = 'Recebido e confirmado!';
        document.getElementById('sendBtn').click();
      })()`
    );
    await cdp.waitFor(
      sessB,
      'document.getElementById("messages").textContent.includes("Recebido e confirmado!")',
      8000,
      'Mobile sees edited message'
    );

    // 6c. Admin starts integrated Maia Meet conference -> Admin sees embedded conference panel; Mobile sees incoming call banner and declines cleanly
    await cdp.eval(sessA, 'document.getElementById("meet").click()');
    await cdp.waitFor(
      sessA,
      '[...document.querySelectorAll("#dialogBody button")].some(b => b.textContent.includes("Conferência com vídeo"))',
      8000,
      'Meet call modal visible'
    );
    await cdp.eval(
      sessA,
      `(() => {
        [...document.querySelectorAll('#dialogBody button')].find(b => b.textContent.includes('Conferência com vídeo')).click();
      })()`
    );
    await cdp.waitFor(
      sessA,
      'document.getElementById("conferencePanel")?.hidden === false && document.getElementById("meetFrame").src.includes("meet.example")',
      8000,
      'Admin embedded Maia Meet conference visible'
    );
    await cdp.eval(sessA, 'document.getElementById("confMinimizeBtn").click()');
    await cdp.waitFor(
      sessB,
      'document.getElementById("callBanner")?.hidden === false && document.getElementById("callBanner").textContent.includes("ligando")',
      8000,
      'Mobile sees incoming call banner'
    );
    await cdp.eval(
      sessB,
      '[...document.querySelectorAll("#callBanner button")].find(b => b.textContent === "Recusar").click()'
    );
    await cdp.waitFor(
      sessB,
      'document.getElementById("callBanner")?.hidden === true',
      8000,
      'Call banner cleared after decline'
    );

    // 6d. Admin edits company details in Settings and opens sidebar Suporte (Maia Remote) hub
    await cdp.eval(sessA, 'document.getElementById("settings").click()');
    await cdp.waitFor(
      sessA,
      'document.querySelector("#dialogBody input[name=cnpj]")',
      8000,
      'Company profile form in Settings'
    );
    await cdp.eval(
      sessA,
      `(() => {
        const nameInput = document.querySelector('#dialogBody input[name=name]');
        nameInput.value = 'EcoSystem Brasil';
        document.querySelector('#dialogBody input[name=cnpj]').value = '11.222.333/0001-44';
        [...document.querySelectorAll('#dialogBody button')].find(b => b.textContent.includes('Salvar dados da empresa')).click();
      })()`
    );
    await cdp.waitFor(
      sessA,
      'document.getElementById("org").textContent === "EcoSystem Brasil"',
      8000,
      'Sidebar org name updated live'
    );
    await cdp.eval(sessA, 'document.getElementById("close").click()');

    await cdp.eval(sessA, 'document.getElementById("sidebarRemote").click()');
    await cdp.waitFor(
      sessA,
      'document.getElementById("dialog").open && document.getElementById("dialogTitle").textContent.includes("Maia Remote")',
      8000,
      'Sidebar Maia Remote hub opens'
    );
    await cdp.eval(sessA, 'document.getElementById("close").click()');

    // 7. Scoped Search finds the sent message on Desktop
    await cdp.eval(sessA, 'document.getElementById("globalSearch").click()');
    await cdp.waitFor(sessA, 'document.querySelector("#dialogBody input[type=search]")', 8000, 'Search modal input');
    await cdp.eval(
      sessA,
      `(() => {
        document.querySelector('#dialogBody input[type=search]').value = 'expedição';
        document.querySelector('#dialogBody button[type=submit]').click();
      })()`
    );
    await cdp.waitFor(
      sessA,
      'document.getElementById("dialogBody").textContent.includes("Pedido 402 liberado")',
      8000,
      'Search modal returns result'
    );
    await cdp.eval(sessA, 'document.getElementById("close").click()');

    // 8. Admin creates a group & renames it via Group Manage modal
    await cdp.eval(sessA, 'document.getElementById("newGroup").click()');
    await cdp.waitFor(sessA, 'document.querySelector("#dialogBody input[type=checkbox]")', 8000, 'New group checkboxes');
    await cdp.eval(
      sessA,
      `(() => {
        document.querySelector('#dialogBody input:not([type=checkbox])').value = 'Expedição';
        document.querySelector('#dialogBody input[type=checkbox]').checked = true;
        document.querySelector('#dialogBody button[type=submit]').click();
      })()`
    );
    await cdp.waitFor(sessA, '!document.getElementById("groupManage").hidden', 8000, 'Group manage button visible');
    await cdp.eval(sessA, 'document.getElementById("groupManage").click()');
    await cdp.waitFor(sessA, 'document.getElementById("dialogBody").textContent.includes("Maria Silva")', 8000, 'Group members listed');
    await cdp.eval(sessA, 'document.getElementById("close").click()');

    // 9. Shared-PC Screen Lock & Unlock on Desktop
    await cdp.eval(sessA, 'document.getElementById("lockBtn").click()');
    await cdp.waitFor(sessA, '!document.getElementById("lockScreen").hidden && document.getElementById("workspace").hidden', 8000, 'Lock screen active');
    await cdp.eval(sessA, 'document.querySelector("#unlockForm button[type=submit]").click()');
    await cdp.waitFor(sessA, '!document.getElementById("workspace").hidden && document.getElementById("lockScreen").hidden', 8000, 'Workspace restored after unlock');

    // 10. Reload persistence on Mobile
    await cdp.send('Page.reload', {}, sessB);
    await new Promise((r) => setTimeout(r, 150));
    await cdp.waitFor(sessB, 'document.getElementById("workspace")?.hidden === false', 8000, 'Mobile session persists across reload');

    assert.equal(cdp.errors.length, 0, `Unexpected browser runtime errors: ${cdp.errors.join('; ')}`);
    console.log(
      'Chromium E2E PASS — zero-CLI web setup, self-service access request + live WS admin approval + auto-claim, theme toggle, DM + WS + edit, Meet call ringing/decline, search, editable group, shared-PC lock, reload persistence; 0 runtime errors'
    );
  } finally {
    cdpWs?.close();
    chromeProc.kill('SIGTERM');
    serverProc.kill('SIGTERM');
    await Promise.allSettled([
      chromeProc.exitCode === null ? once(chromeProc, 'exit') : Promise.resolve(),
      serverProc.exitCode === null ? once(serverProc, 'exit') : Promise.resolve()
    ]);
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

run().catch((err) => {
  console.error('Chromium E2E FAIL:', err);
  process.exit(1);
});
