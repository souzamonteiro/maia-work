import { randomBytes } from 'node:crypto';

const MAX_ANSWER_CHARS = 24_000;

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

function buildChatRequest(env, prompt, { stream }) {
  const url = serviceUrl(env.CHAT_URL);
  url.pathname = url.pathname.replace(/\/$/, '') + '/v1/chat/completions';
  url.search = '';
  if (!env.CHAT_MODEL || !env.CHAT_TOKEN) {
    throw Object.assign(Error('Maia Chat exige modelo e credencial'), { status: 503 });
  }
  // Never share conversation history automatically; upstream RAG is deployment-wide, not ACL-aware.
  return {
    url,
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + env.CHAT_TOKEN
    },
    body: JSON.stringify({
      model: env.CHAT_MODEL,
      messages: [{ role: 'user', content: prompt }],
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

export async function askMaia(env, prompt, { signal } = {}) {
  const req = buildChatRequest(env, prompt, { stream: false });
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
 * Streams a single explicit user prompt to Maia Chat (/v1/chat/completions with stream:true,
 * rag_enabled:false) and invokes onDelta(text) for each content token chunk.
 */
export async function streamMaia(env, prompt, { signal, onDelta } = {}) {
  const req = buildChatRequest(env, prompt, { stream: true });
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
    // Graceful fallback if upstream answered non-streaming JSON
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
