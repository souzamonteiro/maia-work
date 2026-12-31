import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { deflateRawSync } from 'node:zlib';
import { once } from 'node:events';
import { createApp } from '../server/index.js';
import { inspectMagicBytes, scanAttachment } from '../server/media.js';

/** Minimal pure-JS ZIP archive builder (supports stored method=0 and deflated method=8). */
function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, content, deflate = false, uncompressedSizeOverride = null } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const raw = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const method = deflate ? 8 : 0;
    const comp = deflate ? deflateRawSync(raw) : raw;
    const uncompSize = uncompressedSizeOverride ?? raw.length;

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(uncompSize, 22);
    lh.writeUInt16LE(nameBuf.length, 26);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(uncompSize, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(offset, 42);

    localParts.push(lh, nameBuf, comp);
    centralParts.push(ch, nameBuf);
    offset += lh.length + nameBuf.length + comp.length;
  }

  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function makeOoxml(kind, extraEntries = [], extraContentTypes = '') {
  const main = {
    docx: ['word/document.xml', '<w:document/>'],
    xlsx: ['xl/workbook.xml', '<workbook/>'],
    pptx: ['ppt/presentation.xml', '<p:presentation/>']
  }[kind];
  return buildZip([
    {
      name: '[Content_Types].xml',
      content: `<Types>${extraContentTypes}</Types>`,
      deflate: true
    },
    { name: main[0], content: main[1], deflate: true },
    ...extraEntries
  ]);
}

function makeOdf(mime, extraEntries = []) {
  return buildZip([
    { name: 'mimetype', content: mime, deflate: false },
    { name: 'content.xml', content: '<office:document-content/>', deflate: true },
    ...extraEntries
  ]);
}

test('v6: magic-byte validator accepts Office, LibreOffice, ZIP, RTF, MD, JSON, WAV, M4A, AVIF and blocks macros/exploits', () => {
  // Valid Office OOXML
  assert.equal(
    inspectMagicBytes(makeOoxml('docx'), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document').allowed,
    true
  );
  assert.equal(
    inspectMagicBytes(makeOoxml('xlsx'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').allowed,
    true
  );
  assert.equal(
    inspectMagicBytes(makeOoxml('pptx'), 'application/vnd.openxmlformats-officedocument.presentationml.presentation').allowed,
    true
  );

  // Blocked Office macros (even if renamed to .docx/.xlsx!)
  const macroBinDocx = makeOoxml('docx', [{ name: 'word/vbaProject.bin', content: Buffer.from('VBA') }]);
  const rMacro1 = inspectMagicBytes(
    macroBinDocx,
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  );
  assert.equal(rMacro1.allowed, false);
  assert.equal(rMacro1.reason, 'OFFICE_MACRO_BLOCKED');

  const macroCtXlsx = makeOoxml(
    'xlsx',
    [],
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.ms-excel.sheet.macroEnabled.main+xml"/>'
  );
  const rMacro2 = inspectMagicBytes(
    macroCtXlsx,
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  );
  assert.equal(rMacro2.allowed, false);
  assert.equal(rMacro2.reason, 'OFFICE_MACRO_BLOCKED');

  // Valid LibreOffice ODF
  assert.equal(
    inspectMagicBytes(makeOdf('application/vnd.oasis.opendocument.text'), 'application/vnd.oasis.opendocument.text').allowed,
    true
  );
  assert.equal(
    inspectMagicBytes(
      makeOdf('application/vnd.oasis.opendocument.spreadsheet'),
      'application/vnd.oasis.opendocument.spreadsheet'
    ).allowed,
    true
  );
  assert.equal(
    inspectMagicBytes(
      makeOdf('application/vnd.oasis.opendocument.presentation'),
      'application/vnd.oasis.opendocument.presentation'
    ).allowed,
    true
  );

  // Blocked LibreOffice ODF macro
  const macroOdt = makeOdf('application/vnd.oasis.opendocument.text', [
    { name: 'Basic/Standard/Module1.xml', content: '<script:module/>' }
  ]);
  const rOdfMacro = inspectMagicBytes(macroOdt, 'application/vnd.oasis.opendocument.text');
  assert.equal(rOdfMacro.allowed, false);
  assert.equal(rOdfMacro.reason, 'ODF_MACRO_BLOCKED');

  // Safe ZIP (policy-controlled)
  const cleanZip = buildZip([{ name: 'docs/manual.txt', content: 'Manual interno' }]);
  assert.equal(inspectMagicBytes(cleanZip, 'application/zip', { allowZip: false }).reason, 'ZIP_DISABLED_BY_POLICY');
  assert.equal(inspectMagicBytes(cleanZip, 'application/zip', { allowZip: true }).allowed, true);

  // Dangerous ZIP payloads blocked
  const exeZip = buildZip([{ name: 'payload.exe', content: 'not-allowed' }]);
  assert.equal(
    inspectMagicBytes(exeZip, 'application/zip', { allowZip: true }).reason,
    'ZIP_DANGEROUS_ENTRY_BLOCKED'
  );

  const hiddenPeZip = buildZip([
    { name: 'innocent.txt', content: Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]), deflate: false }
  ]);
  assert.equal(
    inspectMagicBytes(hiddenPeZip, 'application/zip', { allowZip: true }).reason,
    'ZIP_HIDDEN_EXECUTABLE_BLOCKED'
  );

  const slipZip = buildZip([{ name: '../../etc/passwd', content: 'root:x:0:0' }]);
  assert.equal(
    inspectMagicBytes(slipZip, 'application/zip', { allowZip: true }).reason,
    'ZIP_PATH_TRAVERSAL_BLOCKED'
  );

  const bombZip = buildZip([
    { name: 'huge.txt', content: 'a', deflate: true, uncompressedSizeOverride: 200 * 1024 * 1024 }
  ]);
  assert.equal(inspectMagicBytes(bombZip, 'application/zip', { allowZip: true }).reason, 'ZIP_BOMB_BLOCKED');

  // RTF valid vs dangerous active object
  const cleanRtf = Buffer.from('{\\rtf1\\ansi Relatorio corporativo}', 'ascii');
  assert.equal(inspectMagicBytes(cleanRtf, 'application/rtf').allowed, true);
  assert.equal(scanAttachment(cleanRtf, 'application/rtf').clean, true);
  const evilRtf = Buffer.from('{\\rtf1{\\object\\objocx\\objdata 0105}}', 'ascii');
  assert.equal(scanAttachment(evilRtf, 'application/rtf').clean, false);

  // Markdown & JSON
  assert.equal(inspectMagicBytes(Buffer.from('# Titulo\n\nTexto normal\n'), 'text/markdown').allowed, true);
  assert.equal(inspectMagicBytes(Buffer.from('{"ok":true,"items":[1,2]}'), 'application/json').allowed, true);
  assert.equal(inspectMagicBytes(Buffer.from('{invalid json'), 'application/json').reason, 'INVALID_JSON');

  // WAV, M4A, AVIF
  const wav = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVEfmt ')]);
  assert.equal(inspectMagicBytes(wav, 'audio/wav').detectedMime, 'audio/wav');

  const m4a = Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from('ftypM4A \x00\x00\x00\x00isom')]);
  assert.equal(inspectMagicBytes(m4a, 'audio/mp4').detectedMime, 'audio/mp4');

  const avif = Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from('ftypavif\x00\x00\x00\x00mif1')]);
  assert.equal(inspectMagicBytes(avif, 'image/avif').detectedMime, 'image/avif');
});

test('v6: HTTP upload supports new formats, optional caption, macro blocking, and admin .zip toggle', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'maia-work-v6-'));
  const origin = 'http://127.0.0.1:3085';
  const app = createApp({
    DB_PATH: join(dir, 'work.sqlite'),
    FILES_PATH: join(dir, 'files'),
    PUBLIC_ORIGIN: origin,
    DEV_HTTP: '1'
  });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => {
    app.server.closeAllConnections();
    await new Promise((r) => app.server.close(r));
    rmSync(dir, { recursive: true, force: true });
  });

  const req = async (path, method = 'GET', body, cookie) => {
    const headers = { Origin: origin };
    if (cookie) headers.Cookie = cookie;
    if (body && !(body instanceof Buffer)) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(body);
    }
    const r = await fetch(base + path, { method, headers, body });
    const raw = await r.text();
    let data = raw;
    try {
      data = JSON.parse(raw);
    } catch {
      // ignore
    }
    return { status: r.status, data, cookie: r.headers.get('set-cookie')?.split(';')[0] };
  };

  // Setup admin + second user + direct conversation
  const setup = await req('/api/setup', 'POST', {
    organization: 'Empresa Docs',
    name: 'Admin',
    email: 'admin@docs.test',
    phone: '11999990000'
  });
  assert.equal(setup.status, 201);
  const A = setup.cookie;

  const u2 = await req('/api/admin/users', 'POST', { name: 'Ana', email: 'ana@docs.test' }, A);
  const conv = await req('/api/conversations', 'POST', { type: 'direct', members: [u2.data.id] }, A);
  const cid = conv.data.id;

  // Upload DOCX with caption
  const docx = makeOoxml('docx');
  const upDocx = await req(
    `/api/conversations/${cid}/upload?name=proposta.docx&client_id=c-docx&caption=${encodeURIComponent('Segue a proposta atualizada')}`,
    'POST',
    docx,
    A
  );
  assert.equal(upDocx.status, 201);
  assert.equal(upDocx.data.body, 'Segue a proposta atualizada');
  const msgsAfterDocx = (await req(`/api/conversations/${cid}/messages`, 'GET', undefined, A)).data;
  const docxMsg = msgsAfterDocx.find((m) => m.id === upDocx.data.id);
  assert.equal(
    docxMsg.attachment_mime,
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  );
  assert.equal(docxMsg.attachment_name, 'proposta.docx');

  // Upload ODT, AVIF, WAV, M4A, RTF, MD, JSON
  for (const [name, buf] of [
    ['relatorio.odt', makeOdf('application/vnd.oasis.opendocument.text')],
    ['planilha.ods', makeOdf('application/vnd.oasis.opendocument.spreadsheet')],
    ['slides.odp', makeOdf('application/vnd.oasis.opendocument.presentation')],
    ['foto.avif', Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from('ftypavif\x00\x00\x00\x00mif1')])],
    ['voz.wav', Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVEfmt ')])],
    ['nota.m4a', Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from('ftypM4A \x00\x00\x00\x00isom')])],
    ['memo.rtf', Buffer.from('{\\rtf1\\ansi Nota simples}', 'ascii')],
    ['readme.md', Buffer.from('# Guia interno\n')],
    ['dados.json', Buffer.from('{"status":"ok"}')]
  ]) {
    const r = await req(`/api/conversations/${cid}/upload?name=${name}&client_id=c-${name}`, 'POST', buf, A);
    assert.equal(r.status, 201, `Expected 201 for ${name}, got ${r.status}: ${JSON.stringify(r.data)}`);
  }

  // Macro-enabled extension (.docm) -> 415
  assert.equal(
    (await req(`/api/conversations/${cid}/upload?name=evil.docm&client_id=c-docm`, 'POST', docx, A)).status,
    415
  );

  // Disguised macro DOCX -> 415
  const macroDocx = makeOoxml('docx', [{ name: 'word/vbaProject.bin', content: Buffer.from('VBA') }]);
  assert.equal(
    (await req(`/api/conversations/${cid}/upload?name=disguised.docx&client_id=c-md`, 'POST', macroDocx, A)).status,
    415
  );

  // Active RTF object -> 422
  const evilRtf = Buffer.from('{\\rtf1{\\object\\objdata 00}}', 'ascii');
  assert.equal(
    (await req(`/api/conversations/${cid}/upload?name=evil.rtf&client_id=c-ertf`, 'POST', evilRtf, A)).status,
    422
  );

  // ZIP allowed by default, then disabled via admin quotas toggle
  const cleanZip = buildZip([{ name: 'anexo.txt', content: 'ok' }]);
  assert.equal(
    (await req(`/api/conversations/${cid}/upload?name=pacote.zip&client_id=c-zip1`, 'POST', cleanZip, A)).status,
    201
  );

  const toggleOff = await req('/api/admin/quotas', 'PATCH', { allow_zip_uploads: false }, A);
  assert.equal(toggleOff.status, 200);
  assert.equal(toggleOff.data.allow_zip_uploads, false);

  const zipBlocked = await req(
    `/api/conversations/${cid}/upload?name=pacote2.zip&client_id=c-zip2`,
    'POST',
    cleanZip,
    A
  );
  assert.equal(zipBlocked.status, 415);
  assert.match(zipBlocked.data.error, /desativado/i);

  // Re-enable ZIP
  const toggleOn = await req('/api/admin/quotas', 'PATCH', { allow_zip_uploads: true }, A);
  assert.equal(toggleOn.data.allow_zip_uploads, true);
  assert.equal(
    (await req(`/api/conversations/${cid}/upload?name=pacote3.zip&client_id=c-zip3`, 'POST', cleanZip, A)).status,
    201
  );
});
