// Zero-dependency SMTP client using Node.js native net/tls for optional onboarding notifications.
// Disabled cleanly when SMTP_HOST is not configured.
import net from 'node:net';
import tls from 'node:tls';

function sanitizeHeader(value) {
  return String(value || '').replace(/[\r\n]+/g, ' ').trim();
}

function readSmtpResponse(socket, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('SMTP timeout'));
    }, timeoutMs);

    function onData(chunk) {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/);
      // Check if we have a complete final line: "NNN ..." (space after 3-digit code)
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (/^\d{3} /.test(line)) {
          cleanup();
          resolve({ code: Number(line.slice(0, 3)), text: buffer.trim() });
          return;
        }
      }
    }

    function onError(err) {
      cleanup();
      reject(err);
    }

    function onClose() {
      cleanup();
      reject(new Error('SMTP connection closed unexpectedly'));
    }

    function cleanup() {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
    }

    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('close', onClose);
  });
}

async function sendCommand(socket, command, expectedCodes) {
  socket.write(command + '\r\n');
  const res = await readSmtpResponse(socket);
  if (!expectedCodes.includes(res.code)) {
    throw new Error(`SMTP error (${res.code}): ${res.text}`);
  }
  return res;
}

export function isMailerConfigured(env = process.env) {
  return Boolean((env.SMTP_HOST || '').trim() && (env.SMTP_FROM || '').trim());
}

/**
 * Sends a plain-text UTF-8 notification email over SMTP (implicit TLS on 465 or STARTTLS on 587).
 * Returns { sent: true } or { sent: false, reason }. Never throws unhandled errors to callers when wrapped.
 */
export async function sendMail(env, { to, subject, text }) {
  if (!isMailerConfigured(env)) {
    return { sent: false, reason: 'SMTP_NOT_CONFIGURED' };
  }

  const host = env.SMTP_HOST.trim();
  const port = Number(env.SMTP_PORT) || 587;
  const secure = env.SMTP_SECURE === '1' || port === 465;
  const user = (env.SMTP_USER || '').trim();
  const pass = env.SMTP_PASS || '';
  const from = sanitizeHeader(env.SMTP_FROM);
  const rcpt = sanitizeHeader(to);
  const cleanSubject = sanitizeHeader(subject);
  const ehloHost = new URL(env.PUBLIC_ORIGIN || 'https://work.local').hostname;

  let socket = secure
    ? tls.connect({ host, port, servername: host })
    : net.connect({ host, port });

  try {
    const greeting = await readSmtpResponse(socket);
    if (greeting.code !== 220) throw new Error(`SMTP greeting failed (${greeting.code})`);

    await sendCommand(socket, `EHLO ${ehloHost}`, [250]);

    if (!secure && env.SMTP_STARTTLS !== '0') {
      await sendCommand(socket, 'STARTTLS', [220]);
      socket = await new Promise((resolve, reject) => {
        const upgraded = tls.connect({ socket, servername: host }, () => resolve(upgraded));
        upgraded.once('error', reject);
      });
      await sendCommand(socket, `EHLO ${ehloHost}`, [250]);
    }

    if (user) {
      const authPlain = Buffer.from(`\0${user}\0${pass}`, 'utf8').toString('base64');
      await sendCommand(socket, `AUTH PLAIN ${authPlain}`, [235]);
    }

    await sendCommand(socket, `MAIL FROM:<${from}>`, [250]);
    await sendCommand(socket, `RCPT TO:<${rcpt}>`, [250, 251]);
    await sendCommand(socket, 'DATA', [354]);

    // Dot-stuff body lines per RFC 5321
    const safeBody = String(text || '')
      .replace(/\r?\n/g, '\r\n')
      .replace(/^\./gm, '..');
    const message = [
      `From: Maia Work <${from}>`,
      `To: <${rcpt}>`,
      `Subject: =?UTF-8?B?${Buffer.from(cleanSubject, 'utf8').toString('base64')}?=`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: 8bit',
      '',
      safeBody,
      '.'
    ].join('\r\n');

    await sendCommand(socket, message, [250]);
    try {
      await sendCommand(socket, 'QUIT', [221]);
    } catch {
      // Some servers close immediately after QUIT
    }
    return { sent: true };
  } finally {
    socket.destroy();
  }
}
