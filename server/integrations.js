import { randomBytes } from 'node:crypto';

const MAX_ANSWER_CHARS = 24_000;

export function validateServiceUrl(value, { allowEmpty = false } = {}) {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) {
    if (allowEmpty) return '';
    throw Object.assign(Error('Integração não configurada'), { status: 503 });
  }
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    throw Object.assign(Error('URL de integração inválida'), { status: 400 });
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw Object.assign(Error('URL de integração inválida'), { status: 400 });
  }
  return url.href;
}

function serviceUrl(value) {
  if (!value) {
    throw Object.assign(Error('Integração não configurada'), { status: 503 });
  }
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw Error('Invalid service URL');
  }
  return url;
}

/**
 * Generates a Maia Meet room invite URL.
 * Room ID uses 16 random bytes (32 lowercase hex chars, 128-bit entropy),
 * matching Maia Meet's /^[a-zA-Z0-9]{3,32}$/ validation contract.
 */
export function meetInvite(env) {
  const url = serviceUrl(env.MEET_URL);
  url.searchParams.set('room', randomBytes(16).toString('hex'));
  return url.href;
}

/**
 * Normalizes a 9-digit Maia Remote device address (accepting spaces or hyphens)
 * and builds the /?connect=<address> handoff URL without bypassing host consent.
 */
export function normalizeRemoteAddress(raw) {
  if (typeof raw !== 'string') return null;
  const digits = raw.replace(/[\s-]+/g, '');
  return /^\d{9}$/.test(digits) ? digits : null;
}

export function remoteInvite(env, rawAddress) {
  const digits = normalizeRemoteAddress(rawAddress);
  if (!digits) {
    throw Object.assign(Error('Endereço Remote inválido'), { status: 400 });
  }
  const url = serviceUrl(env.REMOTE_URL);
  url.searchParams.set('connect', digits);
  return url.href;
}

function buildChatHeaders(env) {
  const headers = { 'Content-Type': 'application/json' };
  if (env.CHAT_TOKEN) {
    headers.Authorization = 'Bearer ' + env.CHAT_TOKEN;
  }
  return headers;
}

function buildChatRequest(env, messagesOrPrompt, { stream }) {
  const url = serviceUrl(env.CHAT_URL);
  url.pathname = url.pathname.replace(/\/$/, '') + '/v1/chat/completions';
  url.search = '';
  const model = (env.CHAT_MODEL || '').trim();
  if (!model) {
    throw Object.assign(Error('Maia Chat exige um modelo configurado (ex.: qwen2.5:3b)'), {
      status: 503
    });
  }
  const messages = Array.isArray(messagesOrPrompt)
    ? messagesOrPrompt
    : [{ role: 'user', content: String(messagesOrPrompt) }];

  // Never share coworker conversation history automatically; upstream RAG is deployment-wide, not ACL-aware.
  return {
    url,
    headers: buildChatHeaders(env),
    body: JSON.stringify({
      model,
      messages,
      stream: Boolean(stream),
      rag_enabled: false,
      max_tokens: 1024
    })
  };
}

function combineSignals(timeoutMs, externalSignal) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return externalSignal ? AbortSignal.any([timeoutSignal, externalSignal]) : timeoutSignal;
}

/**
 * Queries GET /v1/models on Maia Chat to list available models for admin configuration.
 */
export async function listMaiaModels(env) {
  const url = serviceUrl(env.CHAT_URL);
  url.pathname = url.pathname.replace(/\/$/, '') + '/v1/models';
  url.search = '';
  const headers = {};
  if (env.CHAT_TOKEN) headers.Authorization = 'Bearer ' + env.CHAT_TOKEN;
  const res = await fetch(url, {
    method: 'GET',
    redirect: 'error',
    headers,
    signal: AbortSignal.timeout(10_000)
  });
  if (!res.ok) {
    throw Object.assign(Error('Não foi possível consultar modelos no Maia Chat'), { status: 502 });
  }
  const json = await res.json();
  const data = Array.isArray(json?.data) ? json.data : [];
  return data.map((m) => String(m.id || '')).filter(Boolean);
}

export async function askMaia(env, messagesOrPrompt, { signal } = {}) {
  const req = buildChatRequest(env, messagesOrPrompt, { stream: false });
  const res = await fetch(req.url, {
    method: 'POST',
    redirect: 'error',
    headers: req.headers,
    body: req.body,
    signal: combineSignals(30_000, signal)
  });
  if (!res.ok) {
    throw Object.assign(Error('Maia Chat indisponível'), { status: 502 });
  }
  const result = await res.json();
  const answer = result.choices?.[0]?.message?.content;
  if (typeof answer !== 'string') {
    throw Object.assign(Error('Resposta inválida'), { status: 502 });
  }
  return answer.slice(0, MAX_ANSWER_CHARS);
}

/**
 * Streams an explicit prompt or private Maia IA DM message list to Maia Chat
 * (/v1/chat/completions with stream:true, rag_enabled:false) and invokes onDelta(text).
 */
export async function streamMaia(env, messagesOrPrompt, { signal, onDelta } = {}) {
  const req = buildChatRequest(env, messagesOrPrompt, { stream: true });
  const res = await fetch(req.url, {
    method: 'POST',
    redirect: 'error',
    headers: req.headers,
    body: req.body,
    signal: combineSignals(60_000, signal)
  });
  if (!res.ok || !res.body) {
    throw Object.assign(Error('Maia Chat indisponível'), { status: 502 });
  }

  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    const result = await res.json();
    const answer = result.choices?.[0]?.message?.content;
    if (typeof answer !== 'string') {
      throw Object.assign(Error('Resposta inválida'), { status: 502 });
    }
    const capped = answer.slice(0, MAX_ANSWER_CHARS);
    if (capped && onDelta) onDelta(capped);
    return capped;
  }

  const decoder = new TextDecoder();
  let buffer = '';
  let accumulated = '';
  let done = false;

  for await (const rawChunk of res.body) {
    if (done) break;
    buffer += decoder.decode(rawChunk, { stream: true });
    let boundary;
    while ((boundary = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, boundary).trim();
      buffer = buffer.slice(boundary + 1);
      if (!line || !line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (payload === '[DONE]') {
        done = true;
        break;
      }
      let parsed;
      try {
        parsed = JSON.parse(payload);
      } catch {
        continue;
      }
      if (parsed?.error) {
        const msg = parsed.error?.message || 'Erro no Maia Chat';
        throw Object.assign(Error(msg), { status: 502 });
      }
      const delta = parsed?.choices?.[0]?.delta?.content;
      if (typeof delta === 'string' && delta.length > 0 && accumulated.length < MAX_ANSWER_CHARS) {
        const remaining = MAX_ANSWER_CHARS - accumulated.length;
        const slice = delta.slice(0, remaining);
        accumulated += slice;
        if (onDelta) onDelta(slice);
      }
    }
  }

  return accumulated;
}

export function assertRagDisabled() {
  throw Object.assign(Error('RAG desativado até autorização por documento ser validada'), {
    status: 503
  });
}
