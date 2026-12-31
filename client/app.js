const $ = (id) => document.getElementById(id);

const el = (tag, text, cls) => {
  const node = document.createElement(tag);
  if (text !== undefined && text !== null) node.textContent = text;
  if (cls) node.className = cls;
  return node;
};

const btn = (text, fn, cls) => {
  const b = el('button', text, cls);
  b.type = 'button';
  b.onclick = () => safe(fn);
  return b;
};

const THEME_KEY = 'maia_work_theme';
const AUTOLOCK_KEY = 'maia_work_autolock_min';
const NOTIFY_KEY = 'maia_work_notify';
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const AUDIO_MIMES = new Set(['audio/ogg', 'audio/mpeg', 'audio/webm', 'video/webm']);
const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

let me = null;
let active = null;
let conversations = [];
let activeCalls = [];
let socket = null;
let refreshTimer = null;
let reconnectTimer = null;
let stopped = false;
let renderVersion = 0;
let lastMessages = [];
let hasOlder = false;
let activeModalType = null;
let inactivityTimer = null;
let approvalPollTimer = null;
let pendingApprovalsCount = 0;
let refreshApprovalsQueueFn = null;

// Composer reply / edit mode
let replyTarget = null; // { id, sender, body }
let editTarget = null;  // { id, body }

// Typing indicator state
let lastTypingSentAt = 0;
const typingUsers = new Map(); // user_id -> { name, until }
let typingTimer = null;

// Client-side retry queue: client_id -> { cid, body, reply_to_id, client_id, created, state, error }
const pendingQueue = new Map();
// Active Blob object URLs revoked cleanly on conversation switch
const activeObjectUrls = new Set();

// Audio recorder state
let recorder = null;
let recorderStream = null;
let recordChunks = [];
let recordStartedAt = 0;
let recordTimerHandle = null;
let recordCancelled = false;

const setStatus = (text) => {
  $('status').textContent = text || '';
};

function formatAddress(digits) {
  if (!digits || digits.length !== 9) return digits || '';
  return `${digits.slice(0, 3)} ${digits.slice(3, 6)} ${digits.slice(6, 9)}`;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatShortTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  return sameDay
    ? d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
}

function formatDuration(ms) {
  const sec = Math.max(0, Math.round(ms / 1000));
  const m = String(Math.floor(sec / 60)).padStart(2, '0');
  const s = String(sec % 60).padStart(2, '0');
  return `${m}:${s}`;
}

async function copyText(text, feedbackLabel = 'Copiado') {
  try {
    await navigator.clipboard.writeText(text);
    setStatus(`${feedbackLabel} para a área de transferência.`);
  } catch {
    setStatus('Não foi possível copiar automaticamente; selecione o texto manualmente.');
  }
}

// --- Theme management (Modern Web Guidance: <meta name="color-scheme">) ---
function getStoredTheme() {
  try {
    const v = localStorage.getItem(THEME_KEY);
    return v === 'light' || v === 'dark' ? v : null;
  } catch {
    return null;
  }
}

function getSystemTheme() {
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function setTheme(value) {
  const meta = document.querySelector('meta[name="color-scheme"]');
  try {
    if (value === 'light' || value === 'dark') {
      localStorage.setItem(THEME_KEY, value);
    } else {
      localStorage.removeItem(THEME_KEY);
    }
  } catch {
    // ignore storage errors
  }
  if (meta) {
    meta.content = value === 'light' || value === 'dark' ? value : 'light dark';
  }
}

function toggleQuickTheme() {
  const current = getStoredTheme() || getSystemTheme();
  const target = current === 'dark' ? 'light' : 'dark';
  setTheme(target === getSystemTheme() ? null : target);
}

// --- Opt-in Privacy-Safe Desktop Notifications (never exposes message content) ---
function isNotifyEnabled() {
  try {
    return localStorage.getItem(NOTIFY_KEY) === '1' && typeof Notification !== 'undefined' && Notification.permission === 'granted';
  } catch {
    return false;
  }
}

function maybeNotify(title, body) {
  if (!isNotifyEnabled() || document.visibilityState === 'visible') return;
  try {
    new Notification(title, { body, icon: '/icon-192.png' });
  } catch {
    // ignore
  }
}

// --- Modal dialog with light-dismiss fallback for Safari ---
const dialog = $('dialog');
if (!('closedBy' in HTMLDialogElement.prototype)) {
  dialog.addEventListener('click', (event) => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    const inside =
      rect.top <= event.clientY &&
      event.clientY <= rect.top + rect.height &&
      rect.left <= event.clientX &&
      event.clientX <= rect.left + rect.width;
    if (!inside) dialog.close();
  });
}
dialog.addEventListener('close', () => {
  activeModalType = null;
});
$('close').onclick = () => dialog.close();

function openModal(title, type = null) {
  activeModalType = type;
  $('dialogTitle').textContent = title;
  $('dialogBody').replaceChildren();
  if (!dialog.open) dialog.showModal();
  return $('dialogBody');
}

// --- API helper ---
async function apiFull(path, method = 'GET', data) {
  const options = { method, credentials: 'same-origin' };
  if (data instanceof Blob) {
    options.body = data;
    options.headers = { 'Content-Type': 'application/octet-stream' };
  } else if (data !== undefined) {
    options.headers = { 'Content-Type': 'application/json' };
    options.body = JSON.stringify(data);
  }
  const res = await fetch('/api' + path, options);
  const contentType = res.headers.get('content-type') || '';
  const body = contentType.includes('json') ? await res.json() : null;

  if (!res.ok) {
    if (res.status === 401 && me && path !== '/device/unlock' && path !== '/device/pin') {
      handleLoggedOut();
    } else if (res.status === 423 && me) {
      showLockScreen();
    }
    throw Error(body?.error || `Erro (${res.status})`);
  }
  return { data: body, headers: res.headers };
}

async function api(path, method = 'GET', data) {
  return (await apiFull(path, method, data)).data;
}

async function safe(fn) {
  try {
    setStatus('');
    await fn();
  } catch (err) {
    setStatus(err.message);
    if (dialog.open) {
      let node = $('dialogBody').querySelector('.modal-error');
      if (!node) {
        node = el('p', '', 'status modal-error');
        $('dialogBody').append(node);
      }
      node.textContent = err.message;
    }
  }
}

function clearObjectUrls() {
  for (const url of activeObjectUrls) {
    URL.revokeObjectURL(url);
  }
  activeObjectUrls.clear();
}

function handleLoggedOut() {
  me = null;
  active = null;
  activeCalls = [];
  stopped = true;
  clearTimeout(refreshTimer);
  clearTimeout(reconnectTimer);
  clearTimeout(inactivityTimer);
  clearInterval(approvalPollTimer);
  socket?.close();
  clearObjectUrls();
  $('callBanner').hidden = true;
  $('workspace').hidden = true;
  $('lockScreen').hidden = true;
  $('firstSetup').hidden = true;
  $('waitingApproval').hidden = true;
  $('activation').hidden = false;
  if (dialog.open) dialog.close();
}

function detectDeviceLabel() {
  const ua = navigator.userAgent || '';
  const browser = ua.includes('Edg/')
    ? 'Edge'
    : ua.includes('Firefox/')
      ? 'Firefox'
      : ua.includes('Chrome/')
        ? 'Chrome'
        : ua.includes('Safari/')
          ? 'Safari'
          : 'Navegador';
  const os = /Android/i.test(ua)
    ? 'Android'
    : /iPhone|iPad/i.test(ua)
      ? 'iOS'
      : /Windows/i.test(ua)
        ? 'Windows'
        : /Mac OS X/i.test(ua)
          ? 'macOS'
          : /Linux/i.test(ua)
            ? 'Linux'
            : 'Dispositivo';
  return `${browser} — ${os}`;
}

function updateApprovalsButton(count) {
  pendingApprovalsCount = Math.max(0, Number(count) || 0);
  const b = $('approvalsBtn');
  if (!me || me.role !== 'admin' || pendingApprovalsCount === 0) {
    b.hidden = true;
    return;
  }
  b.textContent =
    pendingApprovalsCount === 1
      ? '✓ 1 solicitação de acesso aguardando'
      : `✓ ${pendingApprovalsCount} solicitações de acesso aguardando`;
  b.hidden = false;
}

// --- Shared-PC Lock ---
function getAutoLockMinutes() {
  try {
    return Math.max(0, Number(localStorage.getItem(AUTOLOCK_KEY)) || 0);
  } catch {
    return 0;
  }
}

function setAutoLockMinutes(minutes) {
  try {
    localStorage.setItem(AUTOLOCK_KEY, String(minutes));
  } catch {
    // ignore
  }
  resetInactivityTimer();
}

function resetInactivityTimer() {
  clearTimeout(inactivityTimer);
  if (!me || me.locked) return;
  const mins = getAutoLockMinutes();
  if (mins > 0) {
    inactivityTimer = setTimeout(() => safe(lockDevice), mins * 60_000);
  }
}

let lastActivityPing = 0;
function onUserActivity() {
  const now = Date.now();
  if (now - lastActivityPing < 2000) return;
  lastActivityPing = now;
  resetInactivityTimer();
}
for (const evt of ['pointerdown', 'keydown', 'mousemove']) {
  window.addEventListener(evt, onUserActivity, { passive: true });
}

function showLockScreen() {
  if (!me) return;
  me.locked = true;
  stopped = true;
  clearTimeout(inactivityTimer);
  socket?.close();
  if (dialog.open) dialog.close();
  $('callBanner').hidden = true;
  $('workspace').hidden = true;
  $('activation').hidden = true;
  $('lockScreen').hidden = false;
  $('lockStatus').textContent = '';
  $('unlockPin').value = '';
  $('unlockPinWrap').hidden = !me.has_pin;
  $('unlockPin').required = Boolean(me.has_pin);
  $('lockSubtitle').textContent = me.has_pin
    ? `Sessão de ${me.name} bloqueada. Informe seu PIN para continuar.`
    : `Sessão de ${me.name} bloqueada. Clique em Desbloquear para retomar (defina um PIN em Configurações para maior proteção).`;
}

async function lockDevice() {
  if (!me || me.locked) return;
  await api('/device/lock', 'POST', {});
  showLockScreen();
}

$('unlockForm').onsubmit = async (e) => {
  e.preventDefault();
  try {
    $('lockStatus').textContent = '';
    const payload = me?.has_pin ? { pin: $('unlockPin').value } : {};
    await api('/device/unlock', 'POST', payload);
    $('unlockPin').value = '';
    await start();
  } catch (err) {
    $('lockStatus').textContent = err.message;
  }
};

$('lockLogout').onclick = () =>
  safe(async () => {
    await api('/logout', 'POST', {});
    location.reload();
  });

// --- Call Banner (Maia Meet ringing/active call lifecycle) ---
function renderCallBanner() {
  const banner = $('callBanner');
  if (!me || me.locked || !activeCalls.length) {
    banner.hidden = true;
    banner.replaceChildren();
    return;
  }
  const call = activeCalls[0];
  banner.replaceChildren();
  const modeLabel = call.mode === 'audio' ? 'áudio' : 'vídeo';
  const isCaller = call.caller_id === me.id;
  const text =
    call.status === 'ringing'
      ? isCaller
        ? `Chamando (${modeLabel}) em ${call.conversation_title || 'conversa'}…`
        : `${call.caller_name} está ligando (${modeLabel}) — ${call.conversation_title || 'Conversa'}`
      : `Chamada de ${modeLabel} em andamento (${call.conversation_title || 'Conversa'})`;
  banner.append(el('strong', text));

  if (call.status === 'ringing' && !isCaller) {
    banner.append(
      btn(
        'Atender (Maia Meet)',
        async () => {
          const r = await api(`/calls/${call.id}/accept`, 'POST', {});
          window.open(r.url, '_blank', 'noopener,noreferrer');
          await refreshCalls();
        },
        'btn-primary'
      ),
      btn('Recusar', async () => {
        await api(`/calls/${call.id}/decline`, 'POST', {});
        await refreshCalls();
      })
    );
  } else {
    const openLink = el('a', 'Abrir sala Maia Meet', 'btn-primary');
    openLink.href = call.room_url;
    openLink.target = '_blank';
    openLink.rel = 'noopener noreferrer';
    banner.append(
      openLink,
      btn('Encerrar', async () => {
        await api(`/calls/${call.id}/end`, 'POST', {});
        await refreshCalls();
      })
    );
  }
  banner.hidden = false;
}

async function refreshCalls() {
  if (!me || me.locked) return;
  activeCalls = await api('/calls/active');
  renderCallBanner();
}

// --- In-Chat Remote Consent Banner ---
async function refreshRemoteBanner() {
  const banner = $('remoteBanner');
  if (!active || !me?.integrations?.remote) {
    banner.hidden = true;
    banner.replaceChildren();
    return;
  }
  try {
    const reqs = await api(`/conversations/${active}/remote-requests`);
    const pendingForMe = reqs.find((r) => r.status === 'pending' && r.target_user_id === me.id);
    const approvedForMe = reqs.find(
      (r) => r.status === 'approved' && r.requester_id === me.id && r.connect_url && Date.now() - (r.responded_at || 0) < 15 * 60_000
    );
    banner.replaceChildren();
    if (pendingForMe) {
      banner.append(
        el(
          'span',
          `${pendingForMe.requester_name} solicitou suporte remoto${pendingForMe.reason ? ` (${pendingForMe.reason})` : ''}.`
        ),
        btn('Responder solicitação', () => openRemoteModal(), 'btn-primary')
      );
      banner.hidden = false;
    } else if (approvedForMe) {
      const a = el('a', 'Abrir sessão no Maia Remote', 'btn-primary');
      a.href = approvedForMe.connect_url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      banner.append(
        el('span', `${approvedForMe.target_name} aprovou suporte remoto (${formatAddress(approvedForMe.target_remote_address)}).`),
        a
      );
      banner.hidden = false;
    } else {
      banner.hidden = true;
    }
  } catch {
    banner.hidden = true;
  }
}

// --- Composer Reply / Edit bar ---
function clearComposerMode() {
  replyTarget = null;
  editTarget = null;
  $('replyBar').hidden = true;
  $('sendBtn').textContent = 'Enviar';
}

function startReply(msg) {
  editTarget = null;
  replyTarget = {
    id: msg.id,
    sender: msg.sender,
    body: msg.body || (msg.attachment_name ? `📎 ${msg.attachment_name}` : 'Mensagem')
  };
  $('replyBarLabel').textContent = `Respondendo a ${replyTarget.sender}`;
  $('replyBarExcerpt').textContent = replyTarget.body.slice(0, 140);
  $('replyBar').hidden = false;
  $('sendBtn').textContent = 'Enviar';
  $('body').focus();
}

function startEdit(msg) {
  replyTarget = null;
  editTarget = { id: msg.id, body: msg.body };
  $('replyBarLabel').textContent = 'Editando mensagem';
  $('replyBarExcerpt').textContent = msg.body.slice(0, 140);
  $('replyBar').hidden = false;
  $('body').value = msg.body;
  autoResizeTextarea();
  $('sendBtn').textContent = 'Salvar';
  $('body').focus();
}

$('replyCancel').onclick = () => {
  if (editTarget) {
    $('body').value = '';
    autoResizeTextarea();
  }
  clearComposerMode();
};

// --- Typing indicator ---
function renderTyping() {
  const now = Date.now();
  const names = [];
  for (const [uid, info] of typingUsers) {
    if (info.until <= now) typingUsers.delete(uid);
    else names.push(info.name);
  }
  const node = $('typingIndicator');
  if (!names.length) {
    node.hidden = true;
    node.textContent = '';
    return;
  }
  node.textContent =
    names.length === 1 ? `${names[0]} está digitando…` : `${names.join(', ')} estão digitando…`;
  node.hidden = false;
}

function notifyTypingLocal(userId, name) {
  typingUsers.set(userId, { name, until: Date.now() + 4000 });
  renderTyping();
  clearTimeout(typingTimer);
  typingTimer = setTimeout(renderTyping, 4100);
}

// --- Safe text linkification (zero innerHTML) ---
function appendSafeText(parent, text) {
  const urlRe = /https:\/\/[^\s<>"]+/g;
  let lastIndex = 0;
  let match;
  while ((match = urlRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parent.append(document.createTextNode(text.slice(lastIndex, match.index)));
    }
    const raw = match[0];
    let parsed = null;
    try {
      parsed = new URL(raw);
    } catch {
      parsed = null;
    }
    if (parsed && parsed.protocol === 'https:') {
      const a = el('a', raw);
      a.href = parsed.href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      parent.append(a);
    } else {
      parent.append(document.createTextNode(raw));
    }
    lastIndex = match.index + raw.length;
  }
  if (lastIndex < text.length) {
    parent.append(document.createTextNode(text.slice(lastIndex)));
  }
}

// --- Conversation list ---
function renderList() {
  const filter = $('filter').value.trim().toLowerCase();
  const container = $('conversations');
  container.replaceChildren();

  const filtered = conversations.filter((c) => (c.title || '').toLowerCase().includes(filter));
  if (!filtered.length) {
    container.append(
      el('div', filter ? 'Nenhuma conversa encontrada.' : 'Nenhuma conversa iniciada.', 'empty')
    );
    return;
  }

  for (const c of filtered) {
    const b = btn('', () => selectConversation(c.id));
    b.setAttribute('role', 'listitem');
    b.className = 'conversation' + (c.id === active ? ' selected' : '');

    const avatar = el(
      'span',
      (c.title || '?').slice(0, 2).toUpperCase(),
      'avatar' + (c.type === 'group' ? ' group' : '')
    );

    const info = el('div', undefined, 'conv-info');
    const top = el('div', undefined, 'conv-top');
    top.append(el('span', c.title || 'Conversa', 'conv-name'));
    if (c.last_created) top.append(el('span', formatShortTime(c.last_created), 'conv-time'));

    const bottom = el('div', undefined, 'conv-bottom');
    let preview = 'Sem mensagens';
    if (c.last_deleted_at) preview = 'Mensagem excluída';
    else if (c.last_kind === 'audio') preview = '🎤 Mensagem de áudio';
    else if (c.last_attachment) preview = `📎 ${c.last_attachment}`;
    else if (c.last_body) preview = c.last_body;
    bottom.append(el('span', preview, 'conv-preview'));
    if (c.unread) bottom.append(el('span', String(c.unread), 'badge'));

    info.append(top, bottom);
    b.append(avatar, info);
    container.append(b);
  }
}

async function refreshList() {
  conversations = await api('/conversations');
  renderList();
  if (active && !conversations.some((c) => c.id === active)) {
    active = null;
    lastMessages = [];
    clearComposerMode();
    clearObjectUrls();
    $('title').textContent = 'Comunicação interna';
    $('subtitle').textContent = 'Selecione uma conversa ou inicie um contato';
    $('composer').hidden = true;
    $('groupManage').hidden = true;
    $('chatSearch').hidden = true;
    $('meet').hidden = true;
    $('remote').hidden = true;
    $('remoteBanner').hidden = true;
    $('messages').replaceChildren(el('div', 'Você não participa mais desta conversa.', 'empty'));
    $('workspace').classList.remove('open');
  } else if (active) {
    updateChatHeader();
  }
}

function updateChatHeader() {
  const c = conversations.find((x) => x.id === active);
  if (!c) return;
  $('title').textContent = c.title || 'Conversa';
  $('subtitle').textContent =
    c.type === 'group'
      ? `Grupo corporativo · ${c.member_count || 0} participantes`
      : 'Conversa individual';
  $('groupManage').hidden = c.type !== 'group';
  $('chatSearch').hidden = false;
  $('meet').hidden = !me?.integrations?.meet;
  $('remote').hidden = !me?.integrations?.remote;
}

async function selectConversation(cid) {
  if (recorder && recorder.state !== 'inactive') stopRecording(true);
  active = cid;
  hasOlder = false;
  lastMessages = [];
  typingUsers.clear();
  renderTyping();
  clearComposerMode();
  renderVersion++;
  clearObjectUrls();
  renderList();
  updateChatHeader();
  $('workspace').classList.add('open');
  $('composer').hidden = false;
  await Promise.all([loadMessages({ initial: true, forceScroll: true }), refreshRemoteBanner()]);
}

// --- Safe authenticated audio & image previews (Blob URLs; direct download remains octet-stream) ---
async function mountAudioPlayer(container, attachmentId, mime) {
  const statusEl = el('small', 'Carregando áudio…');
  container.append(statusEl);
  try {
    const res = await fetch('/api/attachments/' + attachmentId, { credentials: 'same-origin' });
    if (!res.ok) throw Error('Não foi possível carregar áudio');
    const rawBlob = await res.blob();
    const safeMime = mime && AUDIO_MIMES.has(mime) ? mime : 'audio/webm';
    const typedBlob = new Blob([rawBlob], { type: safeMime });
    const objectUrl = URL.createObjectURL(typedBlob);
    activeObjectUrls.add(objectUrl);
    const audio = document.createElement('audio');
    audio.controls = true;
    audio.preload = 'metadata';
    audio.src = objectUrl;
    statusEl.replaceWith(audio);
  } catch (err) {
    statusEl.textContent = err.message;
  }
}

async function mountImagePreview(container, attachmentId, mime, name) {
  const statusEl = el('small', 'Carregando imagem…');
  container.append(statusEl);
  try {
    if (!mime || !IMAGE_MIMES.has(mime)) throw Error('Tipo de imagem não suportado');
    const res = await fetch('/api/attachments/' + attachmentId, { credentials: 'same-origin' });
    if (!res.ok) throw Error('Não foi possível carregar imagem');
    const rawBlob = await res.blob();
    const typedBlob = new Blob([rawBlob], { type: mime });
    const objectUrl = URL.createObjectURL(typedBlob);
    activeObjectUrls.add(objectUrl);
    const img = document.createElement('img');
    img.src = objectUrl;
    img.alt = name;
    img.className = 'img-preview';
    img.onclick = () => {
      const b = openModal(name, 'preview');
      const full = document.createElement('img');
      full.src = objectUrl;
      full.alt = name;
      full.style.maxWidth = '100%';
      full.style.borderRadius = '8px';
      b.append(full);
    };
    statusEl.replaceWith(img);
  } catch (err) {
    statusEl.textContent = err.message;
  }
}

// --- Message rendering ---
function renderMessages(scrollToBottom) {
  const box = $('messages');
  const prevScrollBottom = box.scrollHeight - box.scrollTop - box.clientHeight;
  const activeConv = conversations.find((c) => c.id === active);
  box.replaceChildren();

  if (hasOlder && lastMessages.length) {
    box.append(
      btn(
        'Carregar mensagens anteriores',
        async () => {
          const firstSeq = lastMessages[0]?.seq;
          if (!firstSeq) return;
          const cid = active;
          const { data: older, headers } = await apiFull(
            `/conversations/${cid}/messages?before=${firstSeq}`
          );
          if (active !== cid) return;
          hasOlder = headers.get('x-has-more') === 'true';
          if (older.length) {
            const seen = new Set(lastMessages.map((x) => x.id));
            const uniqueOlder = older.filter((x) => !seen.has(x.id));
            lastMessages = [...uniqueOlder, ...lastMessages];
            renderMessages(false);
          } else {
            hasOlder = false;
            renderMessages(false);
          }
        },
        'load-older'
      )
    );
  }

  for (const x of lastMessages) {
    if (x.kind === 'system') {
      box.append(el('div', x.body, 'bubble system'));
      continue;
    }

    const isOwn = x.sender_id === me.id;
    const isDeleted = Boolean(x.deleted_at);
    const bubble = el(
      'div',
      undefined,
      'bubble' + (isOwn ? ' own' : '') + (isDeleted ? ' deleted' : '')
    );
    if (!isOwn) bubble.append(el('strong', x.sender));

    if (!isDeleted && x.reply_to_id) {
      const quote = el('div', undefined, 'reply-quote');
      quote.append(
        el('strong', x.reply_sender || 'Mensagem'),
        el('div', x.reply_deleted_at ? 'Mensagem excluída' : (x.reply_body || '📎 Anexo').slice(0, 120))
      );
      bubble.append(quote);
    }

    if (isDeleted) {
      bubble.append(el('div', 'Mensagem excluída.'));
    } else {
      if (x.body) {
        const bodyDiv = el('div');
        appendSafeText(bodyDiv, x.body);
        bubble.append(bodyDiv);
      }

      if (x.attachment_id) {
        const card = el('div', undefined, 'attachment-card');
        const isAudio =
          x.kind === 'audio' ||
          (x.attachment_mime && ['audio/ogg', 'audio/mpeg', 'audio/webm'].includes(x.attachment_mime));
        const isImage = x.attachment_mime && IMAGE_MIMES.has(x.attachment_mime);

        if (isAudio) {
          const dur = x.attachment_duration_ms ? ` (${formatDuration(x.attachment_duration_ms)})` : '';
          const playBtn = btn(`▶ Ouvir áudio${dur}`, () => {
            playBtn.disabled = true;
            return mountAudioPlayer(card, x.attachment_id, x.attachment_mime);
          });
          card.append(playBtn);
        } else if (isImage) {
          const viewBtn = btn('🖼 Visualizar imagem', () => {
            viewBtn.disabled = true;
            return mountImagePreview(card, x.attachment_id, x.attachment_mime, x.attachment_name);
          });
          card.append(viewBtn);
        }

        const link = el('a', `↓ ${x.attachment_name} (${formatBytes(x.attachment_size || 0)})`);
        link.href = '/api/attachments/' + x.attachment_id;
        link.download = x.attachment_name;
        card.append(link);
        bubble.append(card);
      }
    }

    let receiptText = '';
    if (isOwn && !isDeleted) {
      if (x.read_count > 0) receiptText = ` · Lida por ${x.read_count} ✓✓`;
      else if (x.delivered_count > 0) receiptText = ` · Entregue (${x.delivered_count}) ✓✓`;
      else receiptText = ' · Enviada ✓';
    }
    const editedTag = !isDeleted && x.edited_at ? ' · editada' : '';
    bubble.append(
      el('small', `${new Date(x.created).toLocaleString('pt-BR')}${editedTag}${receiptText}`)
    );

    if (!isDeleted) {
      const actions = el('div', undefined, 'msg-actions');
      actions.append(btn('Responder', () => startReply(x), 'msg-action-btn'));
      if (isOwn && x.kind === 'text') {
        actions.append(btn('Editar', () => startEdit(x), 'msg-action-btn'));
      }
      const canDelete = isOwn || me.role === 'admin' || activeConv?.my_role === 'owner';
      if (canDelete) {
        actions.append(
          btn(
            'Excluir',
            async () => {
              await api(`/conversations/${active}/messages/${x.id}`, 'DELETE');
              await refreshList();
              await loadMessages({ initial: true });
            },
            'msg-action-btn'
          )
        );
      }
      if (me?.integrations?.chat && x.body) {
        actions.append(btn('Maia IA', () => openAiModal(x.body), 'msg-action-btn'));
      }
      bubble.append(actions);
    }

    box.append(bubble);
  }

  for (const item of pendingQueue.values()) {
    if (item.cid !== active) continue;
    const bubble = el('div', undefined, 'bubble own pending');
    const bodyDiv = el('div');
    appendSafeText(bodyDiv, item.body);
    bubble.append(bodyDiv);
    const meta = el(
      'small',
      item.state === 'sending' ? 'Enviando…' : `Falha ao enviar (${item.error || 'rede'})`
    );
    if (item.state === 'failed') {
      meta.append(btn('Reenviar', () => flushPendingItem(item.client_id), 'retry-btn'));
    }
    bubble.append(meta);
    box.append(bubble);
  }

  if (!lastMessages.length && ![...pendingQueue.values()].some((p) => p.cid === active)) {
    box.append(el('div', 'Nenhuma mensagem ainda. Envie a primeira mensagem abaixo.', 'empty'));
  }

  if (scrollToBottom || prevScrollBottom < 120) {
    box.scrollTop = box.scrollHeight;
  }
}

// --- Robust cursor-based message synchronization ---
async function syncReceipts(cid, rows) {
  if (!rows.length) return;
  const maxSeq = rows.at(-1).seq;
  try {
    await api(`/conversations/${cid}/delivered`, 'POST', { seq: maxSeq });
    if (active === cid && document.visibilityState === 'visible') {
      await api(`/conversations/${cid}/read`, 'POST', { seq: maxSeq });
    }
  } catch {
    // Non-fatal
  }
}

async function loadMessages({ initial = false, forceScroll = false } = {}) {
  if (!active) return;
  const cid = active;
  const version = ++renderVersion;

  if (initial || !lastMessages.length) {
    const { data: rows, headers } = await apiFull(`/conversations/${cid}/messages`);
    if (active !== cid || version !== renderVersion) return;
    lastMessages = rows;
    hasOlder = headers.get('x-has-more') === 'true';
    renderMessages(true);
    await syncReceipts(cid, rows);
    return;
  }

  let cursor = lastMessages.at(-1).seq;
  let more = true;
  let addedAny = false;
  const seen = new Set(lastMessages.map((m) => m.id));

  while (more) {
    const { data: rows, headers } = await apiFull(`/conversations/${cid}/messages?after=${cursor}`);
    if (active !== cid || version !== renderVersion) return;
    if (!rows.length) break;
    for (const r of rows) {
      if (!seen.has(r.id)) {
        seen.add(r.id);
        lastMessages.push(r);
        addedAny = true;
      }
      if (r.seq > cursor) cursor = r.seq;
    }
    more = headers.get('x-has-more') === 'true';
  }

  // Also refresh recent window so edits/deletes on visible messages reflect immediately
  const { data: freshLatest } = await apiFull(`/conversations/${cid}/messages`);
  if (active !== cid || version !== renderVersion) return;
  const byId = new Map(freshLatest.map((r) => [r.id, r]));
  lastMessages = lastMessages.map((m) => byId.get(m.id) || m);
  renderMessages(forceScroll || addedAny);
  if (addedAny) await syncReceipts(cid, lastMessages);
}

async function refreshReceiptCounters() {
  if (!active || !lastMessages.length) return;
  const cid = active;
  const { data: rows } = await apiFull(`/conversations/${cid}/messages`);
  if (active !== cid) return;
  const byId = new Map(rows.map((r) => [r.id, r]));
  lastMessages = lastMessages.map((m) => byId.get(m.id) || m);
  renderMessages(false);
}

// --- Resilient client retry queue ---
async function flushPendingItem(clientId) {
  const item = pendingQueue.get(clientId);
  if (!item) return;
  item.state = 'sending';
  item.error = '';
  if (active === item.cid) renderMessages(true);
  try {
    const payload = { body: item.body, client_id: item.client_id };
    if (item.reply_to_id) payload.reply_to_id = item.reply_to_id;
    await api(`/conversations/${item.cid}/messages`, 'POST', payload);
    pendingQueue.delete(clientId);
    await refreshList();
    if (active === item.cid) await loadMessages({ forceScroll: true });
  } catch (err) {
    item.state = 'failed';
    item.error = err.message;
    if (active === item.cid) renderMessages(false);
  }
}

async function retryAllPending() {
  for (const [cidKey, item] of pendingQueue) {
    if (item.state === 'failed') await flushPendingItem(cidKey);
  }
}

// --- WebSocket connection & reconnect ---
function scheduleSync() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(
    () =>
      safe(async () => {
        await refreshList();
        if (active) await Promise.all([loadMessages(), refreshRemoteBanner()]);
      }),
    150
  );
}

function connectSocket() {
  if (stopped || !me || me.locked) return;
  clearTimeout(reconnectTimer);
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  socket = new WebSocket(`${proto}//${location.host}/ws`);
  socket.onopen = () => {
    $('connection').textContent = 'Online';
    $('connection').classList.remove('reconnecting');
    scheduleSync();
    safe(refreshCalls);
    safe(retryAllPending);
  };
  socket.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.type === 'changed' || msg.type === 'ready') {
      if (msg.type === 'changed' && msg.conversation !== active) {
        const c = conversations.find((x) => x.id === msg.conversation);
        maybeNotify('Maia Work', `Nova atividade em ${c?.title || 'uma conversa'}`);
      }
      scheduleSync();
    } else if ((msg.type === 'read' || msg.type === 'delivered') && msg.conversation === active) {
      safe(async () => {
        await refreshList();
        await refreshReceiptCounters();
      });
    } else if (msg.type === 'typing' && msg.conversation === active && msg.user_id !== me?.id) {
      notifyTypingLocal(msg.user_id, msg.name);
    } else if (msg.type?.startsWith('call.')) {
      if (msg.type === 'call.ringing' && msg.call?.caller_id !== me?.id) {
        maybeNotify('Maia Work — Chamada', `${msg.call.caller_name} está chamando via Maia Meet`);
      }
      safe(refreshCalls);
      scheduleSync();
    } else if (msg.type?.startsWith('remote.')) {
      if (msg.conversation === active) safe(refreshRemoteBanner);
      scheduleSync();
    } else if (msg.type === 'admin.pending_requests') {
      updateApprovalsButton(msg.count);
      if (msg.count > 0) {
        maybeNotify('Maia Work — Administração', `${msg.count} solicitação(ões) de acesso pendente(s)`);
      }
      if (activeModalType === 'approvals' && dialog.open && refreshApprovalsQueueFn) {
        safe(refreshApprovalsQueueFn);
      }
    } else if (msg.type === 'presence' && activeModalType === 'contacts' && dialog.open) {
      safe(openContactsModal);
    }
  };
  socket.onclose = () => {
    $('connection').textContent = 'Reconectando…';
    $('connection').classList.add('reconnecting');
    if (!stopped && me && !me.locked) {
      reconnectTimer = setTimeout(connectSocket, 2000);
    }
  };
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && active && lastMessages.length && me && !me.locked) {
    safe(() => syncReceipts(active, lastMessages));
  }
});

// --- Bootstrap / start ---
async function start() {
  clearInterval(approvalPollTimer);
  me = await api('/me');
  if (me.locked) {
    showLockScreen();
    return;
  }
  stopped = false;
  $('firstSetup').hidden = true;
  $('waitingApproval').hidden = true;
  $('activation').hidden = true;
  $('lockScreen').hidden = true;
  $('workspace').hidden = false;
  $('org').textContent = me.organization;
  $('me').textContent = me.name;
  $('address').textContent = `Maia ID ${formatAddress(me.address)}`;
  $('ai').hidden = !me.integrations.chat;
  updateApprovalsButton(me.pending_access_requests || 0);
  resetInactivityTimer();
  await Promise.all([refreshList(), refreshCalls()]);
  connectSocket();
}

// --- Zero-CLI Onboarding (First Setup + Self-Service Access Request + Waiting Auto-Claim) ---
function showAuthTab(tab) {
  const isReq = tab === 'request';
  $('tabRequest').classList.toggle('active', isReq);
  $('tabRequest').setAttribute('aria-selected', String(isReq));
  $('tabCode').classList.toggle('active', !isReq);
  $('tabCode').setAttribute('aria-selected', String(!isReq));
  $('panelRequest').hidden = !isReq;
  $('panelCode').hidden = isReq;
  $('activationStatus').textContent = '';
}

$('tabRequest').onclick = () => showAuthTab('request');
$('tabCode').onclick = () => showAuthTab('code');

async function pollPendingRequest() {
  try {
    const st = await api('/access-requests/status');
    if (st.status === 'none') {
      clearInterval(approvalPollTimer);
      await bootUnauthenticated();
      return;
    }
    if (st.status === 'approved') {
      clearInterval(approvalPollTimer);
      await api('/access-requests/claim', 'POST', {});
      await start();
      return;
    }
    if (st.status === 'rejected') {
      clearInterval(approvalPollTimer);
      $('waitingHeading').textContent = 'Solicitação recusada';
      $('waitingSubtitle').textContent =
        'O administrador recusou esta solicitação de acesso. Confira seus dados ou entre em contato com o responsável.';
      $('waitingDetails').textContent = `${st.name} · ${st.email} · ${st.phone}`;
      $('checkApprovalBtn').hidden = true;
      $('cancelRequestBtn').textContent = 'Enviar nova solicitação';
      return;
    }
    $('waitingHeading').textContent = 'Aguardando aprovação';
    $('waitingSubtitle').textContent =
      'Sua solicitação foi enviada ao administrador. Assim que aprovada, este navegador entrará automaticamente com seu Maia ID permanente.';
    $('waitingDetails').textContent = `${st.name} · ${st.email} · ${st.phone} · Dispositivo: ${st.device_label}`;
    $('checkApprovalBtn').hidden = false;
    $('cancelRequestBtn').textContent = 'Corrigir dados';
  } catch (err) {
    $('waitingStatus').textContent = err.message;
  }
}

function showWaitingScreen(reqData) {
  $('firstSetup').hidden = true;
  $('activation').hidden = true;
  $('workspace').hidden = true;
  $('waitingApproval').hidden = false;
  $('waitingStatus').textContent = '';
  if (reqData) {
    $('waitingDetails').textContent = `${reqData.name} · ${reqData.email} · ${reqData.phone} · Dispositivo: ${reqData.device_label}`;
  }
  clearInterval(approvalPollTimer);
  approvalPollTimer = setInterval(pollPendingRequest, 2500);
  pollPendingRequest();
}

async function bootUnauthenticated() {
  clearInterval(approvalPollTimer);
  const defaultLabel = detectDeviceLabel();
  for (const sel of ['#setupForm [name=label]', '#requestAccessForm [name=label]', '#activate [name=label]']) {
    const inp = document.querySelector(sel);
    if (inp && (!inp.value || inp.value === 'Meu navegador')) inp.value = defaultLabel;
  }

  try {
    const [setup, pending] = await Promise.all([
      api('/setup/status'),
      api('/access-requests/status')
    ]);
    if (!setup.initialized) {
      $('firstSetup').hidden = false;
      $('waitingApproval').hidden = true;
      $('activation').hidden = true;
      return;
    }
    $('welcomeOrg').textContent = setup.organization ? `· ${setup.organization}` : '';
    if (pending.status === 'approved') {
      await api('/access-requests/claim', 'POST', {});
      await start();
      return;
    }
    if (pending.status === 'pending' || pending.status === 'rejected') {
      showWaitingScreen(pending);
      return;
    }
  } catch {
    // Fallback to standard activation card
  }

  $('firstSetup').hidden = true;
  $('waitingApproval').hidden = true;
  $('activation').hidden = false;
  showAuthTab('request');
}

$('setupForm').onsubmit = async (e) => {
  e.preventDefault();
  try {
    $('setupStatus').textContent = '';
    const payload = Object.fromEntries(new FormData(e.target));
    await api('/setup', 'POST', payload);
    e.target.reset();
    await start();
  } catch (err) {
    $('setupStatus').textContent = err.message;
  }
};

$('requestAccessForm').onsubmit = async (e) => {
  e.preventDefault();
  try {
    $('activationStatus').textContent = '';
    const payload = Object.fromEntries(new FormData(e.target));
    await api('/access-requests', 'POST', payload);
    showWaitingScreen({
      name: payload.name,
      email: payload.email,
      phone: payload.phone,
      device_label: payload.label
    });
  } catch (err) {
    $('activationStatus').textContent = err.message;
  }
};

$('checkApprovalBtn').onclick = () => pollPendingRequest();
$('cancelRequestBtn').onclick = async () => {
  clearInterval(approvalPollTimer);
  await api('/access-requests/cancel', 'POST', {}).catch(() => {});
  await bootUnauthenticated();
};
$('waitingHasCodeBtn').onclick = () => {
  clearInterval(approvalPollTimer);
  $('waitingApproval').hidden = true;
  $('activation').hidden = false;
  showAuthTab('code');
};

// --- Activation by one-time code ---
$('activate').onsubmit = async (e) => {
  e.preventDefault();
  try {
    $('activationStatus').textContent = '';
    const form = new FormData(e.target);
    await api('/activate', 'POST', Object.fromEntries(form));
    e.target.reset();
    await start();
  } catch (err) {
    $('activationStatus').textContent = err.message;
  }
};

// --- Admin Live Approvals Modal ---
async function openApprovalsModal() {
  const b = openModal('Aprovações de acesso', 'approvals');
  const feedbackWrap = el('div');
  const listWrap = el('div');
  b.append(
    el(
      'p',
      'Funcionários que solicitam acesso pela página aparecem aqui em tempo real. Ao aprovar, o navegador do funcionário entra automaticamente com Maia ID permanente.',
      'notice'
    ),
    feedbackWrap,
    listWrap
  );

  async function renderQueue() {
    const rows = await api('/admin/access-requests');
    const pending = rows.filter((r) => r.status === 'pending');
    updateApprovalsButton(pending.length);
    listWrap.replaceChildren();

    if (!pending.length) {
      listWrap.append(el('p', 'Nenhuma solicitação pendente no momento.', 'muted'));
    } else {
      listWrap.append(el('h3', `Pendentes (${pending.length})`));
      for (const r of pending) {
        const item = el('div', undefined, 'item');
        const main = el('div', undefined, 'item-main');
        const existingNote = r.existing_user_id
          ? ` · Usuário já cadastrado (Maia ID ${formatAddress(r.existing_user_address)}) — novo dispositivo`
          : ' · Novo funcionário';
        main.append(
          el('strong', `${r.name} (${r.device_label})`),
          el('small', `${r.email} · ${r.phone}${r.department ? ' · ' + r.department : ''}${existingNote}`),
          el('small', `Solicitado em ${new Date(r.created).toLocaleString('pt-BR')}`)
        );
        item.append(
          main,
          btn(
            'Aprovar',
            async () => {
              const res = await api(`/admin/access-requests/${r.id}/approve`, 'POST', {});
              const box = el('div', undefined, 'code-box');
              box.append(
                el(
                  'span',
                  `Aprovado! Maia ID permanente: ${formatAddress(res.address)}. O dispositivo entrará automaticamente.${
                    res.email_sent ? ' E-mail enviado.' : ''
                  }`
                ),
                btn('Copiar código reserva', () => copyText(res.fallback_code, 'Código reserva copiado'))
              );
              feedbackWrap.replaceChildren(box);
              await renderQueue();
            },
            'btn-primary'
          ),
          btn(
            'Recusar',
            async () => {
              await api(`/admin/access-requests/${r.id}/reject`, 'POST', {});
              await renderQueue();
            },
            'btn-danger-ghost'
          )
        );
        listWrap.append(item);
      }
    }

    const history = rows.filter((r) => r.status !== 'pending').slice(0, 10);
    if (history.length) {
      listWrap.append(el('h3', 'Histórico recente'));
      for (const r of history) {
        const item = el('div', undefined, 'item');
        const main = el('div', undefined, 'item-main');
        const stLabel =
          r.status === 'claimed'
            ? 'Ativado automaticamente'
            : r.status === 'approved'
              ? 'Aprovado (aguardando dispositivo)'
              : 'Recusado';
        main.append(
          el('strong', `${r.name} — ${stLabel}`),
          el('small', `${r.email} · ${r.phone} · ${r.device_label}`)
        );
        item.append(main);
        listWrap.append(item);
      }
    }
  }

  refreshApprovalsQueueFn = renderQueue;
  await renderQueue();
}
$('approvalsBtn').onclick = () => safe(openApprovalsModal);

// --- Sidebar controls ---
$('filter').oninput = renderList;
$('back').onclick = () => $('workspace').classList.remove('open');
$('themeToggle').onclick = toggleQuickTheme;
$('lockBtn').onclick = () => safe(lockDevice);
$('address').onclick = () => copyText(me?.address || '', 'Maia ID copiado');

// --- Composer & drag-and-drop upload ---
function autoResizeTextarea() {
  const ta = $('body');
  ta.style.height = 'auto';
  ta.style.height = Math.min(ta.scrollHeight, 140) + 'px';
}

$('body').addEventListener('input', () => {
  autoResizeTextarea();
  if (active && Date.now() - lastTypingSentAt > 3000) {
    lastTypingSentAt = Date.now();
    api(`/conversations/${active}/typing`, 'POST', {}).catch(() => {});
  }
});

$('body').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    $('composer').requestSubmit();
  } else if (e.key === 'Escape' && (replyTarget || editTarget)) {
    $('replyCancel').click();
  }
});

$('composer').onsubmit = (e) => {
  e.preventDefault();
  const body = $('body').value.trim();
  const cid = active;
  if (!body || !cid) return;

  if (editTarget) {
    const targetId = editTarget.id;
    $('body').value = '';
    autoResizeTextarea();
    clearComposerMode();
    safe(async () => {
      await api(`/conversations/${cid}/messages/${targetId}`, 'PATCH', { body });
      await refreshList();
      await loadMessages();
    });
    return;
  }

  const clientId = crypto.randomUUID();
  const replyId = replyTarget?.id || null;
  $('body').value = '';
  autoResizeTextarea();
  clearComposerMode();
  pendingQueue.set(clientId, {
    cid,
    body,
    reply_to_id: replyId,
    client_id: clientId,
    created: Date.now(),
    state: 'sending',
    error: ''
  });
  renderMessages(true);
  safe(() => flushPendingItem(clientId));
};

async function uploadFile(file, { kind = 'file', durationMs = null } = {}) {
  const cid = active;
  if (!file || !cid) return;
  if (file.size > MAX_UPLOAD_BYTES) throw Error('Limite de 10 MiB por arquivo');
  const params = new URLSearchParams({
    name: file.name || (kind === 'audio' ? 'audio.webm' : 'arquivo'),
    client_id: crypto.randomUUID(),
    kind
  });
  if (durationMs !== null) params.set('duration_ms', String(Math.round(durationMs)));
  setStatus('Enviando arquivo…');
  await api(`/conversations/${cid}/upload?${params.toString()}`, 'POST', file);
  setStatus('');
  await refreshList();
  await loadMessages({ forceScroll: true });
}

$('file').onchange = () =>
  safe(async () => {
    const f = $('file').files[0];
    try {
      await uploadFile(f);
    } finally {
      $('file').value = '';
    }
  });

let dragCounter = 0;
$('chat').addEventListener('dragenter', (e) => {
  if (!active) return;
  e.preventDefault();
  dragCounter++;
  $('dropOverlay').hidden = false;
});
$('chat').addEventListener('dragover', (e) => {
  if (!active) return;
  e.preventDefault();
});
$('chat').addEventListener('dragleave', () => {
  dragCounter = Math.max(0, dragCounter - 1);
  if (dragCounter === 0) $('dropOverlay').hidden = true;
});
$('chat').addEventListener('drop', (e) => {
  if (!active) return;
  e.preventDefault();
  dragCounter = 0;
  $('dropOverlay').hidden = true;
  const f = e.dataTransfer?.files?.[0];
  if (f) safe(() => uploadFile(f));
});

// --- Audio message recorder (MediaRecorder) ---
function stopRecording(cancel = false) {
  recordCancelled = cancel;
  clearInterval(recordTimerHandle);
  $('recordBar').hidden = true;
  if (recorder && recorder.state !== 'inactive') recorder.stop();
  if (recorderStream) {
    recorderStream.getTracks().forEach((t) => t.stop());
    recorderStream = null;
  }
}

$('recordBtn').onclick = () =>
  safe(async () => {
    if (!active) return;
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      throw Error('Gravação de áudio indisponível neste navegador (verifique HTTPS e permissão de microfone).');
    }
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    recorderStream = stream;
    const preferredMime = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/webm'].find(
      (m) => MediaRecorder.isTypeSupported(m)
    );
    recorder = preferredMime ? new MediaRecorder(stream, { mimeType: preferredMime }) : new MediaRecorder(stream);
    recordChunks = [];
    recordCancelled = false;
    recordStartedAt = Date.now();

    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) recordChunks.push(ev.data);
    };
    recorder.onstop = () => {
      if (recordCancelled || !recordChunks.length) return;
      const elapsed = Date.now() - recordStartedAt;
      const mime = recorder.mimeType || 'audio/webm';
      const ext = mime.includes('ogg') ? 'ogg' : 'webm';
      const blob = new Blob(recordChunks, { type: mime });
      const file = new File([blob], `audio-${Date.now()}.${ext}`, { type: mime });
      safe(() => uploadFile(file, { kind: 'audio', durationMs: elapsed }));
    };

    recorder.start(250);
    $('recordBar').hidden = false;
    $('recordTimer').textContent = 'Gravando áudio… 00:00';
    recordTimerHandle = setInterval(() => {
      $('recordTimer').textContent = `Gravando áudio… ${formatDuration(Date.now() - recordStartedAt)}`;
    }, 500);
  });

$('recordCancel').onclick = () => stopRecording(true);
$('recordStop').onclick = () => stopRecording(false);

// --- Contacts modal ---
async function openContactsModal() {
  const b = openModal('Contatos da empresa', 'contacts');
  const search = el('input');
  search.type = 'search';
  search.placeholder = 'Filtrar por nome, departamento ou Maia ID';
  const listWrap = el('div');
  const contacts = await api('/contacts');

  function renderContacts() {
    const q = search.value.trim().toLowerCase();
    listWrap.replaceChildren();
    const visible = contacts.filter(
      (c) => c.id !== me.id && `${c.name} ${c.department} ${c.address}`.toLowerCase().includes(q)
    );
    if (!visible.length) {
      listWrap.append(el('p', 'Nenhum contato disponível.', 'muted'));
      return;
    }
    for (const c of visible) {
      const item = el('div', undefined, 'item');
      const main = el('div', undefined, 'item-main');
      const title = el('strong');
      if (c.online) title.append(el('span', undefined, 'online-dot'));
      title.append(document.createTextNode(c.name));
      main.append(
        title,
        el('small', `${c.department || 'Sem departamento'} · Maia ID ${formatAddress(c.address)}${c.online ? ' · online' : ''}`)
      );
      item.append(
        main,
        btn('Conversar', async () => {
          const x = await api('/conversations', 'POST', { type: 'direct', members: [c.id] });
          dialog.close();
          await refreshList();
          await selectConversation(x.id);
        })
      );
      listWrap.append(item);
    }
  }

  search.oninput = renderContacts;
  b.append(search, listWrap);
  renderContacts();
}
$('contacts').onclick = () => safe(openContactsModal);

// --- New Group modal ---
$('newGroup').onclick = () =>
  safe(async () => {
    const b = openModal('Novo grupo corporativo', 'newGroup');
    const form = el('form');
    const title = el('input');
    title.placeholder = 'Nome do grupo (ex.: Produção)';
    title.required = true;
    title.maxLength = 120;
    form.append(title);

    const checks = [];
    for (const c of await api('/contacts')) {
      if (c.id === me.id) continue;
      const label = el('label', undefined, 'check-row');
      const check = el('input');
      check.type = 'checkbox';
      check.value = c.id;
      label.append(check, document.createTextNode(`${c.name}${c.department ? ' · ' + c.department : ''}`));
      form.append(label);
      checks.push(check);
    }

    const submit = el('button', 'Criar grupo', 'btn-primary');
    submit.type = 'submit';
    form.append(submit);
    form.onsubmit = (e) => {
      e.preventDefault();
      safe(async () => {
        const selected = checks.filter((x) => x.checked).map((x) => x.value);
        const x = await api('/conversations', 'POST', {
          type: 'group',
          title: title.value,
          members: selected
        });
        dialog.close();
        await refreshList();
        await selectConversation(x.id);
      });
    };
    b.append(form);
  });

// --- Manage Group modal ---
async function openGroupManageModal() {
  if (!active) return;
  const cid = active;
  const conv = conversations.find((c) => c.id === cid);
  if (!conv || conv.type !== 'group') return;

  const b = openModal('Gerenciar grupo', 'groupManage');
  const [members, contacts] = await Promise.all([
    api(`/conversations/${cid}/members`),
    api('/contacts')
  ]);
  const myEntry = members.find((m) => m.id === me.id);
  const canEdit = myEntry?.role === 'owner' || me.role === 'admin';

  if (canEdit) {
    const renameForm = el('form');
    const titleInput = el('input');
    titleInput.value = conv.title || '';
    titleInput.maxLength = 120;
    titleInput.required = true;
    const renameBtn = el('button', 'Salvar nome do grupo', 'btn-primary');
    renameBtn.type = 'submit';
    renameForm.append(el('h3', 'Nome do grupo'), titleInput, renameBtn);
    renameForm.onsubmit = (e) => {
      e.preventDefault();
      safe(async () => {
        await api(`/conversations/${cid}`, 'PATCH', { title: titleInput.value });
        await refreshList();
        await loadMessages();
        await openGroupManageModal();
      });
    };
    b.append(renameForm);
  }

  b.append(el('h3', `Participantes (${members.length})`));
  const memberSet = new Set(members.map((m) => m.id));
  for (const m of members) {
    const item = el('div', undefined, 'item');
    const main = el('div', undefined, 'item-main');
    const nameLine = el('strong');
    if (m.online) nameLine.append(el('span', undefined, 'online-dot'));
    nameLine.append(document.createTextNode(m.name + (m.id === me.id ? ' (você)' : '')));
    main.append(
      nameLine,
      el('small', `${m.department || 'Sem departamento'} · Maia ID ${formatAddress(m.address)}`)
    );
    item.append(main);
    if (m.role === 'owner') item.append(el('span', 'Responsável', 'pill'));
    if (canEdit && m.id !== me.id) {
      item.append(
        btn(
          'Remover',
          async () => {
            await api(`/conversations/${cid}/members/${m.id}`, 'DELETE');
            await refreshList();
            await loadMessages();
            await openGroupManageModal();
          },
          'btn-danger-ghost'
        )
      );
    }
    b.append(item);
  }

  if (canEdit) {
    const available = contacts.filter((c) => !memberSet.has(c.id));
    if (available.length) {
      b.append(el('h3', 'Adicionar participantes'));
      const addForm = el('form');
      const checks = [];
      for (const c of available) {
        const label = el('label', undefined, 'check-row');
        const check = el('input');
        check.type = 'checkbox';
        check.value = c.id;
        label.append(check, document.createTextNode(`${c.name}${c.department ? ' · ' + c.department : ''}`));
        addForm.append(label);
        checks.push(check);
      }
      const addBtn = el('button', 'Adicionar selecionados', 'btn-primary');
      addBtn.type = 'submit';
      addForm.append(addBtn);
      addForm.onsubmit = (e) => {
        e.preventDefault();
        safe(async () => {
          const toAdd = checks.filter((x) => x.checked).map((x) => x.value);
          if (!toAdd.length) throw Error('Selecione ao menos um contato');
          await api(`/conversations/${cid}/members`, 'POST', { members: toAdd });
          await refreshList();
          await loadMessages();
          await openGroupManageModal();
        });
      };
      b.append(addForm);
    }
  }

  if (members.length > 1) {
    b.append(
      btn(
        'Sair deste grupo',
        async () => {
          await api(`/conversations/${cid}/members/${me.id}`, 'DELETE');
          dialog.close();
          await refreshList();
        },
        'btn-danger-ghost'
      )
    );
  }
}
$('groupManage').onclick = () => safe(openGroupManageModal);

// --- Scoped Message Search modal ---
function openSearchModal(scopedToActive = false) {
  const b = openModal(scopedToActive ? 'Buscar nesta conversa' : 'Buscar mensagens', 'search');
  const form = el('form');
  const input = el('input');
  input.type = 'search';
  input.placeholder = 'Digite um termo ou nome de arquivo';
  input.required = true;
  input.maxLength = 120;
  const submit = el('button', 'Buscar', 'btn-primary');
  submit.type = 'submit';
  const results = el('div');

  form.append(input, submit);
  form.onsubmit = (e) => {
    e.preventDefault();
    safe(async () => {
      const params = new URLSearchParams({ q: input.value.trim() });
      if (scopedToActive && active) params.set('conversation_id', active);
      const rows = await api('/search?' + params.toString());
      results.replaceChildren();
      if (!rows.length) {
        results.append(el('p', 'Nenhuma mensagem encontrada.', 'muted'));
        return;
      }
      for (const r of rows) {
        const item = el('div', undefined, 'item');
        const main = el('div', undefined, 'item-main');
        main.append(
          el('strong', `${r.conversation_title || 'Conversa'} · ${r.sender}`),
          el('div', r.body || '(anexo)'),
          el('small', new Date(r.created).toLocaleString('pt-BR'))
        );
        item.append(
          main,
          btn('Abrir', async () => {
            dialog.close();
            await selectConversation(r.conversation_id);
          })
        );
        results.append(item);
      }
    });
  };
  b.append(form, results);
  input.focus();
}
$('globalSearch').onclick = () => openSearchModal(false);
$('chatSearch').onclick = () => openSearchModal(true);

// --- Maia Meet modal (call ringing + direct invite link) ---
$('meet').onclick = () =>
  safe(async () => {
    const cid = active;
    if (!cid) return;
    const b = openModal('Chamada e reunião — Maia Meet', 'meet');
    b.append(
      el(
        'p',
        'Inicie uma chamada com toque em tempo real para os participantes desta conversa ou gere apenas um link de sala no Maia Meet.',
        'notice'
      )
    );
    const callRow = el('div', undefined, 'row-actions');
    callRow.append(
      btn(
        '📹 Chamar com vídeo',
        async () => {
          const r = await api(`/conversations/${cid}/calls`, 'POST', { mode: 'video' });
          dialog.close();
          await refreshCalls();
          await loadMessages({ forceScroll: true });
          window.open(r.url, '_blank', 'noopener,noreferrer');
        },
        'btn-primary'
      ),
      btn('📞 Chamar apenas áudio', async () => {
        const r = await api(`/conversations/${cid}/calls`, 'POST', { mode: 'audio' });
        dialog.close();
        await refreshCalls();
        await loadMessages({ forceScroll: true });
        window.open(r.url, '_blank', 'noopener,noreferrer');
      })
    );
    b.append(callRow);

    b.append(el('h3', 'Ou gerar link de sala'));
    const linkWrap = el('div');
    b.append(
      btn('Gerar link Maia Meet', async () => {
        const r = await api(`/conversations/${cid}/meet`, 'POST', {});
        linkWrap.replaceChildren();
        linkWrap.append(el('p', r.warning, 'notice'));
        const box = el('div', undefined, 'code-box');
        box.append(el('span', r.url), btn('Copiar', () => copyText(r.url, 'Link da reunião copiado')));
        const row = el('div', undefined, 'row-actions');
        const a = el('a', 'Abrir sala');
        a.href = r.url;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        row.append(
          a,
          btn(
            'Compartilhar na conversa',
            async () => {
              await api(`/conversations/${cid}/messages`, 'POST', {
                body: `Convite de reunião Maia Meet: ${r.url}`,
                client_id: crypto.randomUUID()
              });
              dialog.close();
              await refreshList();
              await loadMessages({ forceScroll: true });
            },
            'btn-primary'
          )
        );
        linkWrap.append(box, row);
      }),
      linkWrap
    );
  });

// --- Maia Remote modal (in-chat consent workflow + direct handoff) ---
async function openRemoteModal() {
  const cid = active;
  if (!cid) return;
  const b = openModal('Suporte remoto — Maia Remote', 'remote');
  b.append(
    el(
      'p',
      'Toda sessão remota exige consentimento explícito do usuário destinatário no Maia Work e confirmação no aplicativo Maia Remote. O Maia ID do Work não é o endereço do computador.',
      'notice'
    )
  );

  const [members, reqs, myDevices] = await Promise.all([
    api(`/conversations/${cid}/members`),
    api(`/conversations/${cid}/remote-requests`),
    api('/remote/devices')
  ]);

  // Pending requests targeting current user
  const pendingForMe = reqs.filter((r) => r.status === 'pending' && r.target_user_id === me.id);
  if (pendingForMe.length) {
    b.append(el('h3', 'Solicitações aguardando sua aprovação'));
    for (const rr of pendingForMe) {
      const form = el('form');
      form.append(
        el(
          'p',
          `${rr.requester_name} pediu suporte remoto${rr.reason ? `: "${rr.reason}"` : '.'}`
        )
      );
      let devSelect = null;
      if (myDevices.length) {
        devSelect = el('select');
        const manualOpt = el('option', 'Informar endereço manualmente');
        manualOpt.value = '';
        devSelect.append(manualOpt);
        for (const d of myDevices) {
          const opt = el('option', `${d.label} (${formatAddress(d.remote_address)})`);
          opt.value = d.id;
          devSelect.append(opt);
        }
        form.append(devSelect);
      }
      const manualInput = el('input');
      manualInput.placeholder = 'Endereço Maia Remote (9 dígitos, ex.: 123 456 789)';
      manualInput.maxLength = 15;
      form.append(manualInput);

      const row = el('div', undefined, 'row-actions');
      const approveBtn = el('button', 'Aprovar suporte', 'btn-primary');
      approveBtn.type = 'submit';
      row.append(
        approveBtn,
        btn(
          'Recusar',
          async () => {
            await api(`/remote-requests/${rr.id}/respond`, 'POST', { decision: 'decline' });
            await refreshRemoteBanner();
            await openRemoteModal();
          },
          'btn-danger-ghost'
        )
      );
      form.append(row);
      form.onsubmit = (e) => {
        e.preventDefault();
        safe(async () => {
          const payload = { decision: 'approve' };
          if (devSelect && devSelect.value) payload.device_id = devSelect.value;
          else payload.address = manualInput.value;
          await api(`/remote-requests/${rr.id}/respond`, 'POST', payload);
          await refreshRemoteBanner();
          await loadMessages();
          await openRemoteModal();
        });
      };
      b.append(form);
    }
  }

  // Request consent from another participant
  const others = members.filter((m) => m.id !== me.id);
  if (others.length) {
    b.append(el('h3', 'Solicitar autorização de suporte nesta conversa'));
    const reqForm = el('form');
    const targetSelect = el('select');
    for (const o of others) {
      const opt = el('option', `${o.name}${o.department ? ' · ' + o.department : ''}`);
      opt.value = o.id;
      targetSelect.append(opt);
    }
    const reasonInput = el('input');
    reasonInput.placeholder = 'Motivo do suporte (opcional, ex.: configurar impressora)';
    reasonInput.maxLength = 200;
    const reqBtn = el('button', 'Enviar pedido de autorização', 'btn-primary');
    reqBtn.type = 'submit';
    reqForm.append(targetSelect, reasonInput, reqBtn);
    reqForm.onsubmit = (e) => {
      e.preventDefault();
      safe(async () => {
        await api(`/conversations/${cid}/remote-requests`, 'POST', {
          target_user_id: targetSelect.value,
          reason: reasonInput.value
        });
        await loadMessages({ forceScroll: true });
        await openRemoteModal();
      });
    };
    b.append(reqForm);
  }

  if (reqs.length) {
    b.append(el('h3', 'Histórico de solicitações nesta conversa'));
    for (const rr of reqs.slice(0, 6)) {
      const item = el('div', undefined, 'item');
      const main = el('div', undefined, 'item-main');
      main.append(
        el('strong', `${rr.requester_name} → ${rr.target_name} (${rr.status})`),
        el('small', `${new Date(rr.created).toLocaleString('pt-BR')}${rr.reason ? ' · ' + rr.reason : ''}`)
      );
      item.append(main);
      if (rr.connect_url) {
        const a = el('a', 'Abrir Maia Remote');
        a.href = rr.connect_url;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        item.append(a);
      }
      b.append(item);
    }
  }

  b.append(el('h3', 'Ou preparar link direto (endereço já informado)'));
  const directForm = el('form');
  const addr = el('input');
  addr.placeholder = 'Endereço de 9 dígitos do Maia Remote';
  addr.required = true;
  addr.maxLength = 15;
  const submit = el('button', 'Preparar link');
  submit.type = 'submit';
  const resultWrap = el('div');
  directForm.append(addr, submit);
  directForm.onsubmit = (e) => {
    e.preventDefault();
    safe(async () => {
      const r = await api('/integrations/remote', 'POST', { address: addr.value });
      resultWrap.replaceChildren();
      const box = el('div', undefined, 'code-box');
      box.append(el('span', r.url), btn('Copiar', () => copyText(r.url, 'Link copiado')));
      const a = el('a', 'Abrir Maia Remote');
      a.href = r.url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      resultWrap.append(box, a);
    });
  };
  b.append(directForm, resultWrap);
}
$('remote').onclick = () => safe(openRemoteModal);

// --- Maia IA modal (SSE streaming + opt-in prefill + private per-user history) ---
async function openAiModal(prefillText = '') {
  const b = openModal('Maia IA (Maia Chat)', 'ai');
  b.append(
    el(
      'p',
      'Somente o texto digitado abaixo será enviado ao Maia Chat. Nenhuma conversa é enviada automaticamente. RAG desativado até validação de ACL.',
      'notice'
    )
  );
  const form = el('form');
  const prompt = el('textarea');
  prompt.rows = 4;
  prompt.required = true;
  prompt.maxLength = 8000;
  prompt.placeholder = 'Digite sua pergunta (não inclua senhas ou dados sigilosos)…';
  if (prefillText) {
    prompt.value = `Sobre o trecho selecionado manualmente:\n"${prefillText.slice(0, 1500)}"\n\nPergunta: `;
  }

  const saveLabel = el('label', undefined, 'check-row');
  const saveCheck = el('input');
  saveCheck.type = 'checkbox';
  saveCheck.checked = true;
  saveLabel.append(saveCheck, document.createTextNode('Salvar no meu histórico privado de consultas'));

  const row = el('div', undefined, 'row-actions');
  const sendBtn = el('button', 'Consultar Maia IA', 'btn-primary');
  sendBtn.type = 'submit';
  const cancelBtn = btn('Interromper', () => {}, 'btn-danger-ghost');
  cancelBtn.hidden = true;
  const copyBtn = btn('Copiar resposta', () => copyText(output.textContent, 'Resposta copiada'));
  copyBtn.hidden = true;
  row.append(sendBtn, cancelBtn, copyBtn);

  const output = el('p', '', 'ai-output');
  output.hidden = true;

  let activeAbort = null;
  cancelBtn.onclick = () => activeAbort?.abort();

  const historyWrap = el('div');
  async function renderHistory() {
    const hist = await api('/integrations/chat/history');
    historyWrap.replaceChildren();
    if (!hist.length) return;
    const headerRow = el('div', undefined, 'row-actions');
    headerRow.append(
      el('h3', 'Seu histórico privado'),
      btn(
        'Limpar histórico',
        async () => {
          await api('/integrations/chat/history', 'DELETE');
          await renderHistory();
        },
        'btn-danger-ghost'
      )
    );
    const list = el('div', undefined, 'ai-history-list');
    for (const h of hist) {
      const item = el('div', undefined, 'item');
      const main = el('div', undefined, 'item-main');
      main.append(
        el('strong', h.prompt.slice(0, 140)),
        el('div', h.answer.slice(0, 260)),
        el('small', new Date(h.created).toLocaleString('pt-BR'))
      );
      item.append(main);
      list.append(item);
    }
    historyWrap.append(headerRow, list);
  }

  form.append(prompt, saveLabel, row);
  form.onsubmit = (e) => {
    e.preventDefault();
    safe(async () => {
      activeAbort = new AbortController();
      sendBtn.disabled = true;
      cancelBtn.hidden = false;
      copyBtn.hidden = true;
      output.hidden = false;
      output.textContent = 'Consultando…';
      let accumulated = '';
      try {
        const res = await fetch('/api/integrations/chat/stream', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompt: prompt.value, save_history: saveCheck.checked }),
          signal: activeAbort.signal
        });
        if (!res.ok || !res.body) {
          const errJson = await res.json().catch(() => null);
          throw Error(errJson?.error || 'Maia Chat indisponível');
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        output.textContent = '';
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let idx;
          while ((idx = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, idx).trim();
            buffer = buffer.slice(idx + 1);
            if (!line.startsWith('data:')) continue;
            const payload = line.slice(5).trim();
            if (payload === '[DONE]') break;
            let parsed;
            try {
              parsed = JSON.parse(payload);
            } catch {
              continue;
            }
            if (parsed.error) throw Error(parsed.error);
            if (parsed.delta) {
              accumulated += parsed.delta;
              output.textContent = accumulated;
            }
          }
        }
        if (!accumulated) output.textContent = '(Resposta vazia)';
        else copyBtn.hidden = false;
        await renderHistory();
      } catch (err) {
        output.textContent = err.name === 'AbortError' ? accumulated || 'Consulta interrompida.' : err.message;
      } finally {
        activeAbort = null;
        sendBtn.disabled = false;
        cancelBtn.hidden = true;
      }
    });
  };
  b.append(form, output, historyWrap);
  await renderHistory();
}
$('ai').onclick = () => safe(() => openAiModal());

// --- Settings & Administration modal ---
async function openSettingsModal() {
  const b = openModal('Configurações', 'settings');

  // 1. Appearance
  b.append(el('h3', 'Aparência'));
  const storedTheme = getStoredTheme();
  const sysLabel = getSystemTheme() === 'dark' ? 'escuro' : 'claro';
  const themeSeg = el('div', undefined, 'segmented');
  for (const [val, label] of [
    [null, `Sistema (${sysLabel})`],
    ['light', 'Claro'],
    ['dark', 'Escuro']
  ]) {
    themeSeg.append(
      btn(
        label,
        () => {
          setTheme(val);
          openSettingsModal();
        },
        storedTheme === val ? 'active' : ''
      )
    );
  }
  b.append(themeSeg);

  // 2. Opt-in browser notifications
  if (typeof Notification !== 'undefined') {
    b.append(el('h3', 'Notificações'));
    const enabled = isNotifyEnabled();
    b.append(
      btn(
        enabled ? 'Desativar notificações do navegador' : 'Ativar notificações (sem exibir conteúdo das mensagens)',
        async () => {
          if (enabled) {
            localStorage.setItem(NOTIFY_KEY, '0');
          } else {
            const perm = await Notification.requestPermission();
            localStorage.setItem(NOTIFY_KEY, perm === 'granted' ? '1' : '0');
          }
          await openSettingsModal();
        }
      )
    );
  }

  // 3. Shared-PC lock & PIN
  b.append(el('h3', 'Segurança em computador compartilhado'));
  const lockControls = el('div', undefined, 'stack');
  const autoSelect = el('select');
  for (const [mins, label] of [
    [0, 'Bloqueio automático: desativado'],
    [5, 'Bloquear após 5 minutos de inatividade'],
    [15, 'Bloquear após 15 minutos de inatividade'],
    [30, 'Bloquear após 30 minutos de inatividade']
  ]) {
    const opt = el('option', label);
    opt.value = String(mins);
    if (getAutoLockMinutes() === mins) opt.selected = true;
    autoSelect.append(opt);
  }
  autoSelect.onchange = () => setAutoLockMinutes(Number(autoSelect.value));
  lockControls.append(autoSelect);

  const pinForm = el('form');
  if (me.has_pin) {
    const curr = el('input');
    curr.name = 'current_pin';
    curr.type = 'password';
    curr.placeholder = 'PIN atual';
    curr.required = true;
    pinForm.append(curr);
  }
  const newPin = el('input');
  newPin.name = 'pin';
  newPin.type = 'password';
  newPin.placeholder = me.has_pin
    ? 'Novo PIN (4–12 caracteres; deixe vazio para remover)'
    : 'Definir PIN de bloqueio (4–12 caracteres)';
  newPin.maxLength = 12;
  const pinSave = el('button', me.has_pin ? 'Atualizar / Remover PIN' : 'Definir PIN');
  pinSave.type = 'submit';
  pinForm.append(newPin, pinSave);
  pinForm.onsubmit = (e) => {
    e.preventDefault();
    safe(async () => {
      const fd = Object.fromEntries(new FormData(pinForm));
      const res = await api('/device/pin', 'POST', {
        pin: fd.pin || '',
        current_pin: fd.current_pin || undefined
      });
      me.has_pin = res.has_pin;
      await openSettingsModal();
    });
  };
  lockControls.append(pinForm, btn('Bloquear tela agora', lockDevice));
  b.append(lockControls);

  // 4. User's registered Maia Remote workstations
  b.append(el('h3', 'Meus computadores Maia Remote'));
  b.append(
    el(
      'p',
      'Cadastre o endereço de 9 dígitos exibido no app Maia Remote dos seus computadores para aprovar suporte com 1 clique (separado do seu Maia ID do Work).',
      'notice'
    )
  );
  const remoteDevs = await api('/remote/devices');
  for (const rd of remoteDevs) {
    const item = el('div', undefined, 'item');
    const main = el('div', undefined, 'item-main');
    main.append(el('strong', rd.label), el('small', `Maia Remote: ${formatAddress(rd.remote_address)}`));
    item.append(
      main,
      btn(
        'Remover',
        async () => {
          await api(`/remote/devices/${rd.id}`, 'DELETE');
          await openSettingsModal();
        },
        'btn-danger-ghost'
      )
    );
    b.append(item);
  }
  const rdForm = el('form');
  const rdLabel = el('input');
  rdLabel.name = 'label';
  rdLabel.placeholder = 'Nome do computador (ex.: PC Financeiro)';
  rdLabel.required = true;
  rdLabel.maxLength = 80;
  const rdAddr = el('input');
  rdAddr.name = 'address';
  rdAddr.placeholder = 'Endereço Maia Remote (9 dígitos)';
  rdAddr.required = true;
  rdAddr.maxLength = 15;
  const rdBtn = el('button', 'Cadastrar computador Remote');
  rdBtn.type = 'submit';
  rdForm.append(rdLabel, rdAddr, rdBtn);
  rdForm.onsubmit = (e) => {
    e.preventDefault();
    safe(async () => {
      await api('/remote/devices', 'POST', Object.fromEntries(new FormData(rdForm)));
      await openSettingsModal();
    });
  };
  b.append(rdForm);

  // 5. Devices + session rotation
  b.append(el('h3', 'Seus dispositivos'));
  for (const d of await api('/devices')) {
    const item = el('div', undefined, 'item');
    const main = el('div', undefined, 'item-main');
    main.append(
      el('strong', d.label + (d.current ? ' (atual)' : '') + (d.revoked ? ' · revogado' : '')),
      el(
        'small',
        `Ativado em ${new Date(d.created).toLocaleDateString('pt-BR')}${
          d.last_seen ? ' · última atividade ' + new Date(d.last_seen).toLocaleString('pt-BR') : ''
        }`
      )
    );
    item.append(main);
    if (d.current) {
      item.append(
        btn('Renovar chave da sessão', async () => {
          await api('/device/rotate', 'POST', {});
          setStatus('Credencial da sessão rotacionada com sucesso.');
        })
      );
    } else if (!d.revoked) {
      item.append(
        btn(
          'Revogar',
          async () => {
            await api('/devices/revoke', 'POST', { id: d.id });
            await openSettingsModal();
          },
          'btn-danger-ghost'
        )
      );
    }
    b.append(item);
  }

  // 6. Administration (admin only)
  if (me.role === 'admin') {
    b.append(el('h3', 'Solicitações de acesso'));
    b.append(
      btn(
        pendingApprovalsCount
          ? `Abrir fila de aprovações (${pendingApprovalsCount} pendente(s))`
          : 'Ver solicitações de acesso',
        openApprovalsModal,
        pendingApprovalsCount ? 'btn-primary' : ''
      )
    );
    b.append(el('h3', 'Administração e cotas'));
    const [quotas, users] = await Promise.all([api('/admin/quotas'), api('/admin/users')]);

    const qGrid = el('div', undefined, 'quota-grid');
    for (const [label, value] of [
      ['Armazenamento', `${formatBytes(quotas.used_bytes)} / ${formatBytes(quotas.quota_bytes)}`],
      ['Usuários ativos', `${quotas.active_users} / ${quotas.max_users}`],
      ['Disp./usuário', String(quotas.max_devices_per_user)],
      ['Retenção', quotas.retention_days ? `${quotas.retention_days} dias` : 'Sem limite']
    ]) {
      const card = el('div', undefined, 'quota-card');
      card.append(el('small', label), el('strong', value));
      qGrid.append(card);
    }
    b.append(qGrid);

    const quotaForm = el('form');
    const qMb = el('input');
    qMb.type = 'number';
    qMb.min = '1';
    qMb.max = '102400';
    qMb.value = String(Math.max(1, Math.round(quotas.quota_bytes / (1024 * 1024))));
    const qUsers = el('input');
    qUsers.type = 'number';
    qUsers.min = '2';
    qUsers.max = '10000';
    qUsers.value = String(quotas.max_users);
    const qRet = el('input');
    qRet.type = 'number';
    qRet.min = '0';
    qRet.max = '3650';
    qRet.value = String(quotas.retention_days);
    const qSave = el('button', 'Atualizar cotas e retenção');
    qSave.type = 'submit';
    const l1 = el('label', undefined, 'field');
    l1.append(el('span', 'Cota de arquivos (MB)'), qMb);
    const l2 = el('label', undefined, 'field');
    l2.append(el('span', 'Limite de usuários ativos'), qUsers);
    const l3 = el('label', undefined, 'field');
    l3.append(el('span', 'Retenção de mensagens em dias (0 = sem exclusão)'), qRet);
    quotaForm.append(l1, l2, l3, qSave);
    quotaForm.onsubmit = (e) => {
      e.preventDefault();
      safe(async () => {
        await api('/admin/quotas', 'PATCH', {
          quota_bytes: Number(qMb.value) * 1024 * 1024,
          max_users: Number(qUsers.value),
          retention_days: Number(qRet.value)
        });
        await openSettingsModal();
      });
    };
    b.append(quotaForm);

    b.append(el('h3', 'Cadastrar funcionário'));
    const codeBanner = el('div');
    const createForm = el('form');
    for (const [name, placeholder] of [
      ['name', 'Nome completo'],
      ['email', 'E-mail corporativo'],
      ['phone', 'Telefone (opcional)'],
      ['department', 'Departamento (opcional)']
    ]) {
      const input = el('input');
      input.name = name;
      input.placeholder = placeholder;
      input.required = ['name', 'email'].includes(name);
      createForm.append(input);
    }
    const createBtn = el('button', 'Cadastrar funcionário', 'btn-primary');
    createBtn.type = 'submit';
    createForm.append(createBtn);
    createForm.onsubmit = (e) => {
      e.preventDefault();
      safe(async () => {
        const res = await api('/admin/users', 'POST', Object.fromEntries(new FormData(createForm)));
        createForm.reset();
        const box = el('div', undefined, 'code-box code');
        box.append(
          el('span', `Código (15 min): ${res.code}`),
          btn('Copiar', () => copyText(res.code, 'Código de ativação copiado'))
        );
        codeBanner.replaceChildren(box);
        renderUsersList(await api('/admin/users'));
      });
    };
    b.append(createForm, codeBanner);

    b.append(el('h3', 'Equipe cadastrada'));
    const userFilter = el('input');
    userFilter.type = 'search';
    userFilter.placeholder = 'Filtrar funcionários por nome, e-mail ou Maia ID';
    const usersWrap = el('div');
    let currentUsers = users;

    function renderUsersList(listData) {
      currentUsers = listData;
      const q = userFilter.value.trim().toLowerCase();
      usersWrap.replaceChildren();
      for (const usr of currentUsers.filter((x) =>
        `${x.name} ${x.email} ${x.department} ${x.address}`.toLowerCase().includes(q)
      )) {
        const item = el('div', undefined, 'item');
        const main = el('div', undefined, 'item-main');
        main.append(
          el('strong', `${usr.name}${usr.role === 'admin' ? ' [Admin]' : ''}${usr.active ? '' : ' (inativo)'}`),
          el('small', `${usr.email} · ${usr.department || 'Sem depto'} · Maia ID ${formatAddress(usr.address)}`)
        );
        item.append(main);
        if (usr.active) {
          item.append(
            btn('Novo código', async () => {
              const r = await api('/admin/activate', 'POST', { id: usr.id });
              const box = el('div', undefined, 'code-box code');
              box.append(
                el('span', `Código para ${usr.name}: ${r.code}`),
                btn('Copiar', () => copyText(r.code, 'Código copiado'))
              );
              codeBanner.replaceChildren(box);
            })
          );
          if (usr.id !== me.id) {
            item.append(
              btn(usr.role === 'admin' ? 'Rebaixar p/ membro' : 'Promover p/ admin', async () => {
                await api('/admin/role', 'POST', {
                  id: usr.id,
                  role: usr.role === 'admin' ? 'member' : 'admin'
                });
                renderUsersList(await api('/admin/users'));
              })
            );
          }
          if (usr.role === 'member') {
            item.append(
              btn(
                'Desativar',
                async () => {
                  await api('/admin/disable', 'POST', { id: usr.id });
                  renderUsersList(await api('/admin/users'));
                },
                'btn-danger-ghost'
              )
            );
          }
        } else if (usr.role === 'member') {
          item.append(
            btn('Reativar', async () => {
              await api('/admin/enable', 'POST', { id: usr.id });
              renderUsersList(await api('/admin/users'));
            })
          );
        }
        usersWrap.append(item);
      }
    }

    userFilter.oninput = () => renderUsersList(currentUsers);
    b.append(userFilter, usersWrap);
    renderUsersList(users);

    b.append(el('h3', 'Log de auditoria'));
    const auditWrap = el('div');
    const auditRow = el('div', undefined, 'row-actions');
    const csvLink = el('a', 'Exportar CSV');
    csvLink.href = '/api/admin/audit?format=csv&limit=500';
    csvLink.download = 'maia-work-audit.csv';
    auditRow.append(
      btn('Carregar últimos eventos', async () => {
        const events = await api('/admin/audit?limit=50');
        const list = el('div', undefined, 'audit-list');
        for (const ev of events) {
          const row = el('div', undefined, 'item');
          const m = el('div', undefined, 'item-main');
          m.append(
            el('strong', `${ev.event} · ${ev.actor_name}`),
            el('small', `${new Date(ev.created).toLocaleString('pt-BR')} · alvo: ${ev.target}`)
          );
          row.append(m);
          list.append(row);
        }
        auditWrap.replaceChildren(list);
      }),
      csvLink
    );
    b.append(auditRow, auditWrap);
  }

  // 7. Logout
  b.append(
    btn(
      'Sair deste dispositivo',
      async () => {
        await api('/logout', 'POST', {});
        location.reload();
      },
      'btn-danger-ghost'
    )
  );
}
$('settings').onclick = () => safe(openSettingsModal);

// Boot
start().catch(() => {
  bootUnauthenticated();
});
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}
