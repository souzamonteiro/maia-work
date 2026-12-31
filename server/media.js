// Adapted from Maia Connect packages/media/src/mime.ts (Apache-2.0).
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { inflateRawSync } from 'node:zlib';

export const ALLOWED_MEDIA_MIMES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
  'audio/ogg',
  'audio/mpeg',
  'audio/webm',
  'audio/wav',
  'audio/mp4',
  'video/webm',
  'video/mp4',
  'text/plain',
  'text/markdown',
  'application/json',
  'application/rtf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.oasis.opendocument.text',
  'application/vnd.oasis.opendocument.spreadsheet',
  'application/vnd.oasis.opendocument.presentation',
  'application/zip'
]);

const ALLOWED_ODF_MIMES = new Set([
  'application/vnd.oasis.opendocument.text',
  'application/vnd.oasis.opendocument.spreadsheet',
  'application/vnd.oasis.opendocument.presentation'
]);

const DANGEROUS_ARCHIVE_ENTRY_RE =
  /\.(exe|dll|bat|cmd|com|msi|msp|scr|pif|vbs|vbe|js|jse|mjs|cjs|wsf|wsh|ps1|psm1|hta|jar|sh|bash|zsh|csh|app|dmg|pkg|deb|rpm|elf|so|dylib|lnk|reg|inf|docm|xlsm|pptm|dotm|xltm|potm|ppam|xlam|svg|html?|xhtml|php|jsp|asp|aspx)$/i;

const OFFICE_MACRO_ENTRY_RE =
  /(^|\/)(vbaproject\.bin|vbadata\.xml|macrosheets\/|dialogsheets\/|activex\/|basic\/|scripts\/|dialogs\/)|\.(xba|xlb|vbe|vbs|js|jse|wsf|wsh|ps1|exe|dll|bat|cmd|com|msi|scr|hta|jar|sh|py|bsh|lnk|reg)$/i;

const MAX_ZIP_ENTRIES = 2000;
const MAX_ZIP_UNCOMPRESSED_BYTES = 100 * 1024 * 1024; // 100 MiB total anti-zip-bomb ceiling
const MAX_ZIP_COMPRESSION_RATIO = 200;

// Standard harmless antivirus test string (EICAR) to verify scanner pipeline in tests.
const EICAR_SIGNATURE = Buffer.from(
  'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*',
  'ascii'
);

function hasExecutableMagic(buf) {
  if (buf.length >= 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) {
    return 'application/x-elf';
  }
  if (buf.length >= 2 && buf[0] === 0x4d && buf[1] === 0x5a) {
    return 'application/x-dosexec';
  }
  if (
    buf.length >= 4 &&
    ((buf[0] === 0xfe && buf[1] === 0xed && buf[2] === 0xfa && (buf[3] === 0xce || buf[3] === 0xcf)) ||
      (buf[0] === 0xcf && buf[1] === 0xfa && buf[2] === 0xed && buf[3] === 0xfe))
  ) {
    return 'application/x-mach-binary';
  }
  return null;
}

/**
 * Parses a ZIP archive's Central Directory without external dependencies.
 * Enforces anti-Zip-Slip (path traversal) and anti-Zip-Bomb limits.
 */
function parseZipEntries(buf) {
  if (buf.length < 22) return { error: 'CORRUPT_ZIP' };

  const minOffset = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset < 0) return { error: 'CORRUPT_ZIP' };

  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (entryCount === 0 || entryCount > MAX_ZIP_ENTRIES) {
    return { error: entryCount === 0 ? 'EMPTY_ZIP' : 'ZIP_TOO_MANY_ENTRIES' };
  }
  if (cdOffset + cdSize > eocdOffset) {
    return { error: 'CORRUPT_ZIP' };
  }

  const entries = [];
  let pos = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < entryCount; i++) {
    if (pos + 46 > cdOffset + cdSize || buf.readUInt32LE(pos) !== 0x02014b50) {
      return { error: 'CORRUPT_ZIP' };
    }
    const method = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const uncompressedSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);

    if (pos + 46 + nameLen + extraLen + commentLen > cdOffset + cdSize) {
      return { error: 'CORRUPT_ZIP' };
    }

    const rawName = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    if (
      !rawName ||
      rawName.includes('\0') ||
      rawName.startsWith('/') ||
      rawName.startsWith('\\') ||
      /^[a-zA-Z]:/.test(rawName) ||
      rawName.split(/[\\/]/).includes('..')
    ) {
      return { error: 'ZIP_PATH_TRAVERSAL_BLOCKED' };
    }

    totalUncompressed += uncompressedSize;
    if (
      totalUncompressed > MAX_ZIP_UNCOMPRESSED_BYTES ||
      (uncompressedSize > 16 * 1024 && compressedSize > 0 && uncompressedSize / compressedSize > MAX_ZIP_COMPRESSION_RATIO) ||
      (uncompressedSize > 1024 * 1024 && compressedSize === 0)
    ) {
      return { error: 'ZIP_BOMB_BLOCKED' };
    }

    const normalized = rawName.replace(/\\/g, '/');
    entries.push({
      name: normalized,
      lower: normalized.toLowerCase(),
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset
    });
    pos += 46 + nameLen + extraLen + commentLen;
  }

  return { entries };
}

function readZipEntry(buf, entry, maxBytes = 128 * 1024) {
  const off = entry.localHeaderOffset;
  if (off + 30 > buf.length || buf.readUInt32LE(off) !== 0x04034b50) return null;
  const localNameLen = buf.readUInt16LE(off + 26);
  const localExtraLen = buf.readUInt16LE(off + 28);
  const start = off + 30 + localNameLen + localExtraLen;
  const end = start + entry.compressedSize;
  if (end > buf.length) return null;

  if (entry.method === 0) {
    return entry.compressedSize <= maxBytes ? buf.subarray(start, end) : null;
  }
  if (entry.method === 8) {
    try {
      return inflateRawSync(buf.subarray(start, end), { maxOutputLength: maxBytes });
    } catch {
      return null;
    }
  }
  return null;
}

function inspectZipContainer(buf, declaredMime, allowZip) {
  const parsed = parseZipEntries(buf);
  if (parsed.error) {
    return { detectedMime: 'application/zip', allowed: false, reason: parsed.error };
  }
  const { entries } = parsed;
  const byLower = new Map(entries.map((e) => [e.lower, e]));

  // 1. OOXML (.docx, .xlsx, .pptx) — strictly reject macro-enabled documents & embedded binaries
  if (byLower.has('[content_types].xml')) {
    const ctBuf = readZipEntry(buf, byLower.get('[content_types].xml'), 256 * 1024);
    const ctXml = ctBuf ? ctBuf.toString('utf8').toLowerCase() : '';
    const hasMacroEntry = entries.some(
      (e) =>
        OFFICE_MACRO_ENTRY_RE.test(e.lower) ||
        /^(word|xl|ppt)\/.*\.bin$/i.test(e.lower)
    );
    const hasMacroContentType =
      ctXml.includes('macroenabled') ||
      ctXml.includes('vbaproject') ||
      ctXml.includes('activex') ||
      ctXml.includes('oleobject') ||
      ctXml.includes('ms-excel.sheet.macro');

    if (hasMacroEntry || hasMacroContentType) {
      return {
        detectedMime: 'application/vnd.ms-office.macro',
        allowed: false,
        reason: 'OFFICE_MACRO_BLOCKED'
      };
    }

    if (byLower.has('word/document.xml')) {
      return {
        detectedMime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        allowed: true,
        reason: null
      };
    }
    if (byLower.has('xl/workbook.xml')) {
      return {
        detectedMime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        allowed: true,
        reason: null
      };
    }
    if (byLower.has('ppt/presentation.xml')) {
      return {
        detectedMime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        allowed: true,
        reason: null
      };
    }
    return { detectedMime: 'application/zip', allowed: false, reason: 'UNSUPPORTED_OOXML' };
  }

  // 2. OpenDocument / LibreOffice (.odt, .ods, .odp) — strictly reject Basic/Scripts macros
  if (byLower.has('mimetype') && byLower.has('content.xml')) {
    const hasOdfMacro = entries.some((e) => OFFICE_MACRO_ENTRY_RE.test(e.lower));
    if (hasOdfMacro) {
      return {
        detectedMime: 'application/vnd.oasis.opendocument.macro',
        allowed: false,
        reason: 'ODF_MACRO_BLOCKED'
      };
    }
    const mimeBuf = readZipEntry(buf, byLower.get('mimetype'), 256);
    const odfMime = mimeBuf ? mimeBuf.toString('ascii').trim() : '';
    if (ALLOWED_ODF_MIMES.has(odfMime)) {
      return { detectedMime: odfMime, allowed: true, reason: null };
    }
    return { detectedMime: odfMime || 'application/zip', allowed: false, reason: 'UNSUPPORTED_ODF' };
  }

  // 3. Generic .zip archive (optional org policy + block executables/scripts/macros inside)
  if (!allowZip) {
    return { detectedMime: 'application/zip', allowed: false, reason: 'ZIP_DISABLED_BY_POLICY' };
  }

  for (const e of entries) {
    if (e.name.endsWith('/')) continue;
    if (DANGEROUS_ARCHIVE_ENTRY_RE.test(e.lower) || /(^|\/)vbaproject\.bin$/i.test(e.lower)) {
      return {
        detectedMime: 'application/zip',
        allowed: false,
        reason: 'ZIP_DANGEROUS_ENTRY_BLOCKED'
      };
    }
    // Check stored entries directly for hidden executables regardless of filename
    if (e.method === 0 && e.compressedSize >= 4) {
      const head = readZipEntry(buf, e, Math.min(e.compressedSize, 64));
      if (head && hasExecutableMagic(head)) {
        return {
          detectedMime: 'application/zip',
          allowed: false,
          reason: 'ZIP_HIDDEN_EXECUTABLE_BLOCKED'
        };
      }
    }
  }

  return { detectedMime: 'application/zip', allowed: true, reason: null };
}

function inspectIsoBmff(buf, declaredMime) {
  if (buf.length < 12) return 'video/mp4';
  const boxSize = Math.min(buf.length, buf.readUInt32BE(0) || buf.length);
  const majorBrand = buf.subarray(8, 12).toString('ascii');
  const brands = new Set([majorBrand]);
  for (let off = 16; off + 4 <= boxSize; off += 4) {
    brands.add(buf.subarray(off, off + 4).toString('ascii'));
  }

  if (brands.has('avif') || brands.has('avis')) {
    return 'image/avif';
  }
  const normalizedDeclared = (declaredMime || '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (
    majorBrand === 'M4A ' ||
    majorBrand === 'M4B ' ||
    ((normalizedDeclared === 'audio/mp4' || normalizedDeclared === 'audio/x-m4a') &&
      (brands.has('M4A ') || brands.has('isom') || brands.has('mp42') || brands.has('iso2') || brands.has('dash')))
  ) {
    return 'audio/mp4';
  }
  return 'video/mp4';
}

/**
 * Inspects raw magic bytes rather than trusting declared Content-Type or filename extensions (T10).
 * Explicitly rejects executables (ELF, PE/MZ, Mach-O), scripts, HTML, SVG, and Office/ODF macros.
 */
export function inspectMagicBytes(buf, declaredMime, options = {}) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    return { detectedMime: null, allowed: false, reason: 'EMPTY_FILE' };
  }

  const execMime = hasExecutableMagic(buf);
  if (execMime) {
    return { detectedMime: execMime, allowed: false, reason: 'EXECUTABLE_BLOCKED' };
  }

  let detectedMime = null;
  const normalizedDeclared = (declaredMime || '').split(';')[0]?.trim().toLowerCase() ?? '';

  // PDF: %PDF-
  if (buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-') {
    detectedMime = 'application/pdf';
  }
  // ZIP-based containers: OOXML (.docx/.xlsx/.pptx), ODF (.odt/.ods/.odp), and optional .zip
  else if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
    const zipResult = inspectZipContainer(buf, normalizedDeclared, Boolean(options.allowZip));
    if (!zipResult.allowed) return zipResult;
    detectedMime = zipResult.detectedMime;
  }
  // RTF: {\rtf
  else if (buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '{\\rtf') {
    detectedMime = 'application/rtf';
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
  // RIFF containers: WebP (RIFF....WEBP) and WAV (RIFF....WAVE)
  else if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF') {
    const subType = buf.subarray(8, 12).toString('ascii');
    if (subType === 'WEBP') detectedMime = 'image/webp';
    else if (subType === 'WAVE') detectedMime = 'audio/wav';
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
  // ISO Base Media (ftyp): AVIF (image/avif), M4A (audio/mp4), MP4 (video/mp4)
  else if (buf.length >= 8 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    detectedMime = inspectIsoBmff(buf, normalizedDeclared);
  }
  // EBML header (WebM container used by both video/webm and audio/webm voice recordings).
  else if (buf.length >= 4 && buf.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) {
    detectedMime = normalizedDeclared === 'audio/webm' ? 'audio/webm' : 'video/webm';
  }
  // Plain text / Markdown / JSON (strictly printable UTF-8 without HTML/SVG/shebang active payloads)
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
    if (normalizedDeclared === 'application/json') {
      try {
        JSON.parse(buf.toString('utf8'));
        detectedMime = 'application/json';
      } catch {
        return { detectedMime: 'text/plain', allowed: false, reason: 'INVALID_JSON' };
      }
    } else if (normalizedDeclared === 'text/markdown') {
      detectedMime = 'text/markdown';
    } else {
      detectedMime = 'text/plain';
    }
  }

  if (!detectedMime || !ALLOWED_MEDIA_MIMES.has(detectedMime)) {
    return { detectedMime, allowed: false, reason: 'UNSUPPORTED_OR_UNKNOWN_MIME' };
  }

  if (normalizedDeclared) {
    const equivalent =
      normalizedDeclared === detectedMime ||
      (normalizedDeclared === 'image/jpg' && detectedMime === 'image/jpeg') ||
      (normalizedDeclared === 'text/csv' && detectedMime === 'text/plain') ||
      (normalizedDeclared === 'text/markdown' && detectedMime === 'text/plain') ||
      (normalizedDeclared === 'audio/x-wav' && detectedMime === 'audio/wav') ||
      (normalizedDeclared === 'audio/wave' && detectedMime === 'audio/wav') ||
      (normalizedDeclared === 'audio/x-m4a' && detectedMime === 'audio/mp4') ||
      (normalizedDeclared === 'audio/webm' && detectedMime === 'video/webm') ||
      (normalizedDeclared === 'video/webm' && detectedMime === 'audio/webm');
    if (!equivalent) {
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
 * 1. Built-in heuristic checks (EICAR test string, active JS/OpenAction inside PDFs, RTF active objects).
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

  if (detectedMime === 'application/rtf') {
    const sample = buf.toString('latin1');
    if (/\\(?:objdata|objautlink|objupdate|objocx|objclass|object)\b|\bDDEAUTO\b/i.test(sample)) {
      return { clean: false, status: 'blocked_active_rtf', reason: 'RTF_ACTIVE_OBJECT_BLOCKED' };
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
