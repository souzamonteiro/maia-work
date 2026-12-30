// Adapted from Maia Connect packages/media/src/mime.ts (Apache-2.0).
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

export const ALLOWED_MEDIA_MIMES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'audio/ogg',
  'audio/mpeg',
  'audio/webm',
  'video/webm',
  'video/mp4',
  'text/plain'
]);

// Standard harmless antivirus test string (EICAR) to verify scanner pipeline in tests.
const EICAR_SIGNATURE = Buffer.from(
  'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*',
  'ascii'
);

/**
 * Inspects raw magic bytes rather than trusting declared Content-Type or filename extensions (T10).
 * Explicitly rejects executables (ELF, PE/MZ, Mach-O), scripts, HTML, and SVG.
 */
export function inspectMagicBytes(buf, declaredMime) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    return { detectedMime: null, allowed: false, reason: 'EMPTY_FILE' };
  }

  // Reject executables immediately
  if (buf.length >= 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) {
    return { detectedMime: 'application/x-elf', allowed: false, reason: 'EXECUTABLE_BLOCKED' };
  }
  if (buf.length >= 2 && buf[0] === 0x4d && buf[1] === 0x5a) {
    return { detectedMime: 'application/x-dosexec', allowed: false, reason: 'EXECUTABLE_BLOCKED' };
  }
  if (
    buf.length >= 4 &&
    ((buf[0] === 0xfe && buf[1] === 0xed && buf[2] === 0xfa && (buf[3] === 0xce || buf[3] === 0xcf)) ||
      (buf[0] === 0xcf && buf[1] === 0xfa && buf[2] === 0xed && buf[3] === 0xfe))
  ) {
    return { detectedMime: 'application/x-mach-binary', allowed: false, reason: 'EXECUTABLE_BLOCKED' };
  }

  let detectedMime = null;

  // PDF: %PDF-
  if (buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-') {
    detectedMime = 'application/pdf';
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  else if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    detectedMime = 'image/png';
  }
  // JPEG: FF D8 FF
  else if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    detectedMime = 'image/jpeg';
  }
  // GIF: GIF87a or GIF89a
  else if (
    buf.length >= 6 &&
    (buf.subarray(0, 6).toString('ascii') === 'GIF87a' || buf.subarray(0, 6).toString('ascii') === 'GIF89a')
  ) {
    detectedMime = 'image/gif';
  }
  // WebP: RIFF....WEBP
  else if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    detectedMime = 'image/webp';
  }
  // OGG: OggS
  else if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'OggS') {
    detectedMime = 'audio/ogg';
  }
  // MP3: ID3 or frame sync FF FB / FF F3 / FF F2
  else if (
    (buf.length >= 3 && buf.subarray(0, 3).toString('ascii') === 'ID3') ||
    (buf.length >= 2 && buf[0] === 0xff && (buf[1] === 0xfb || buf[1] === 0xf3 || buf[1] === 0xf2))
  ) {
    detectedMime = 'audio/mpeg';
  }
  // MP4: ....ftyp
  else if (buf.length >= 8 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    detectedMime = 'video/mp4';
  }
  // EBML header (WebM container used by both video/webm and audio/webm voice recordings).
  else if (buf.length >= 4 && buf.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) {
    detectedMime = declaredMime === 'audio/webm' ? 'audio/webm' : 'video/webm';
  }
  // Plain text (strictly printable UTF-8 without HTML/SVG/shebang active payloads)
  else if (isSafePlainText(buf)) {
    const head = buf.subarray(0, Math.min(buf.length, 1024)).toString('utf8').trimStart().toLowerCase();
    if (
      head.startsWith('#!') ||
      head.includes('<html') ||
      head.includes('<!doctype html') ||
      head.includes('<script') ||
      head.includes('<svg') ||
      head.includes('<?xml')
    ) {
      return { detectedMime: 'text/html', allowed: false, reason: 'ACTIVE_SCRIPT_OR_HTML_BLOCKED' };
    }
    detectedMime = 'text/plain';
  }

  if (!detectedMime || !ALLOWED_MEDIA_MIMES.has(detectedMime)) {
    return { detectedMime, allowed: false, reason: 'UNSUPPORTED_OR_UNKNOWN_MIME' };
  }

  if (declaredMime) {
    const normalizedDeclared = declaredMime.split(';')[0]?.trim().toLowerCase() ?? '';
    const equivalent =
      normalizedDeclared === detectedMime ||
      (normalizedDeclared === 'image/jpg' && detectedMime === 'image/jpeg') ||
      (normalizedDeclared === 'text/csv' && detectedMime === 'text/plain') ||
      (normalizedDeclared === 'audio/webm' && detectedMime === 'video/webm') ||
      (normalizedDeclared === 'video/webm' && detectedMime === 'audio/webm');
    if (normalizedDeclared && !equivalent) {
      return {
        detectedMime,
        allowed: false,
        reason: `MIME_MISMATCH:${normalizedDeclared}_VS_${detectedMime}`
      };
    }
  }

  return { detectedMime, allowed: true, reason: null };
}

function isSafePlainText(buf) {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return false;
  }
  for (const byte of buf) {
    if (byte === 0) return false;
    if (byte < 0x09 || (byte > 0x0d && byte < 0x20)) return false;
  }
  return true;
}

export function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

/**
 * Attachment security scanner:
 * 1. Built-in heuristic checks (EICAR test string, active JS/OpenAction inside PDFs).
 * 2. Optional external antivirus command via SCANNER_CMD (no shell interpolation).
 *    Exit code 0 = clean, exit code 1 = infected, other error respects SCANNER_FAIL_CLOSED=1.
 */
export function scanAttachment(buf, detectedMime, env = process.env) {
  if (buf.includes(EICAR_SIGNATURE)) {
    return { clean: false, status: 'infected', reason: 'EICAR_TEST_SIGNATURE' };
  }

  if (detectedMime === 'application/pdf') {
    const sample = buf.toString('latin1');
    if (/\/(?:JavaScript|JS|Launch|OpenAction|AA)\b/.test(sample)) {
      return { clean: false, status: 'blocked_active_pdf', reason: 'PDF_ACTIVE_ACTION_BLOCKED' };
    }
  }

  const cmd = (env.SCANNER_CMD || '').trim();
  if (!cmd) {
    return { clean: true, status: 'heuristic_clean', reason: null };
  }

  const parts = cmd.split(/\s+/).filter(Boolean);
  const bin = parts[0];
  const args = parts.slice(1);
  const timeout = Math.max(1000, Number(env.SCANNER_TIMEOUT_MS) || 15000);
  const failClosed = env.SCANNER_FAIL_CLOSED === '1';

  try {
    execFileSync(bin, args, {
      input: buf,
      timeout,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    return { clean: true, status: 'scanner_clean', reason: null };
  } catch (err) {
    if (err && err.status === 1) {
      return { clean: false, status: 'infected', reason: 'EXTERNAL_SCANNER_MATCH' };
    }
    if (failClosed) {
      return { clean: false, status: 'scanner_error', reason: 'EXTERNAL_SCANNER_UNAVAILABLE' };
    }
    return { clean: true, status: 'scanner_skipped_error', reason: null };
  }
}
