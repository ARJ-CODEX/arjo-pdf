import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');

test('required files exist', () => {
  for (const name of [
    'main.js', 'preload.js', 'core.js', 'outputs.js', 'index.html', 'style.css', 'app.js',
    'guide.js', 'README.md', 'GUIDE.md', 'LICENSE', 'CHANGELOG.md',
    'package.json', 'icon-192.png', 'icon-512.png', 'icon-1024.png',
    'icon-maskable-512.png', 'arj-home.webp', 'arj-donate.webp',
  ]) {
    assert.ok(fs.existsSync(path.join(root, name)), `missing ${name}`);
  }
});

test('proprietary license, no MIT, no forbidden byline anywhere', () => {
  assert.match(read('LICENSE'), /A\.R\.J Proprietary License/);
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.license, 'SEE LICENSE IN LICENSE');
  assert.equal(pkg.author, 'A.R.J');
  for (const name of ['index.html', 'app.js', 'main.js', 'core.js', 'outputs.js', 'README.md', 'GUIDE.md', 'guide.js', 'package.json']) {
    assert.doesNotMatch(read(name), /By A\.R\.J/, name);
    assert.doesNotMatch(read(name), /\bMIT\b/, name);
  }
});

test('A.R.J links: three circular icons in menu and fixed footer, copy line twice', () => {
  const html = read('index.html');
  for (const url of ['https://github.com/ARJ-CODEX', 'https://arj-apps.pages.dev', 'https://arj-donate.pages.dev']) {
    assert.equal(html.split(url).length - 1, 2, `${url} appears in menu and footer`);
  }
  assert.equal((html.match(/class="arj-links"/g) || []).length, 2);
  assert.equal((html.match(/© A\.R\.J/g) || []).length, 2);
  assert.doesNotMatch(html, /© A\.R\.J \d{4}/, 'no year after the copy line');
  const css = read('style.css');
  assert.match(css, /\.arj-footer \{[^}]*position: fixed/);
  assert.match(css, /\.arj-links a \{[^}]*border-radius: 50%/);
  assert.match(css, /bottom: var\(--footer-h\)/, 'drawer stops above the footer');
});

test('electron hardening: isolation, sandbox, CSP, navigation allowlist', () => {
  const main = read('main.js');
  assert.match(main, /contextIsolation: true/);
  assert.match(main, /nodeIntegration: false/);
  assert.match(main, /sandbox: true/);
  assert.match(main, /EXTERNAL_ALLOWLIST/);
  assert.match(main, /setWindowOpenHandler/);
  const html = read('index.html');
  assert.match(html, /Content-Security-Policy/);
  assert.match(html, /connect-src 'none'/);
  assert.doesNotMatch(html, /https?:\/\/(?!github\.com\/ARJ-CODEX|arj-apps\.pages\.dev|arj-donate\.pages\.dev)/);
});

test('no fake features are promised', () => {
  const all = ['README.md', 'GUIDE.md', 'index.html'].map(read).join('\n').toLowerCase();
  assert.match(all, /password-protected.*cannot be opened|does not remove/);
  assert.match(all, /no ocr|has no ocr/);
  assert.doesNotMatch(all, /unlock pdf|ocr included|password removal included/);
});

test('guide in app and GUIDE.md cover the same sections', () => {
  const guideJs = read('guide.js');
  const guideMd = read('GUIDE.md');
  const titles = [...guideJs.matchAll(/title: '([^']+)'/g)].map((m) => m[1]);
  assert.ok(titles.length >= 12);
  for (const title of titles) assert.ok(guideMd.includes(`## ${title}`), title);
});

/* Minimal PNG decoder (8-bit RGB/RGBA, no interlace) for the icon check. */
function decodePng(buffer) {
  assert.equal(buffer.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  let offset = 8;
  let width = 0; let height = 0; let colorType = 0; let bitDepth = 0;
  const idat = [];
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.subarray(offset + 4, offset + 8).toString('ascii');
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9];
      assert.equal(data[12], 0, 'interlaced PNG not expected');
    } else if (type === 'IDAT') idat.push(data);
    offset += 12 + length;
  }
  assert.equal(bitDepth, 8);
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 1;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const pixels = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = pixels.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? pixels.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x += 1) {
      const left = x >= channels ? out[x - channels] : 0;
      const up = prev ? prev[x] : 0;
      const upLeft = prev && x >= channels ? prev[x - channels] : 0;
      let value = row[x];
      if (filter === 1) value = (value + left) & 0xff;
      else if (filter === 2) value = (value + up) & 0xff;
      else if (filter === 3) value = (value + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left); const pb = Math.abs(p - up); const pc = Math.abs(p - upLeft);
        value = (value + (pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft)) & 0xff;
      }
      out[x] = value;
    }
  }
  return { width, height, channels, pixels };
}

test('icons contain no white or near-white pixels', () => {
  for (const name of ['icon-512.png', 'icon-192.png', 'icon-maskable-512.png']) {
    const { width, height, channels, pixels } = decodePng(fs.readFileSync(path.join(root, name)));
    assert.equal(width, height, name);
    let nearWhite = 0;
    for (let i = 0; i < pixels.length; i += channels) {
      if (pixels[i] > 240 && pixels[i + 1] > 240 && pixels[i + 2] > 240) nearWhite += 1;
    }
    assert.equal(nearWhite, 0, `${name} has ${nearWhite} near-white pixels`);
  }
});

test('overflow guards are present in CSS', () => {
  const css = read('style.css');
  assert.match(css, /overflow-x: hidden/);
  assert.match(css, /min-width: 0/);
  assert.match(css, /overflow-wrap: anywhere/);
  assert.match(css, /padding: calc\(var\(--topbar-h\)[^)]*\) 18px calc\(var\(--footer-h\)/);
});

test('self bug-hunt: navigation, overwrite and partial-write guards', () => {
  const main = read('main.js');
  assert.doesNotMatch(main, /startsWith\('file:\/\/'\)/, 'arbitrary file:// navigation must not be allowed');
  assert.match(main, /url !== appPageUrl/);
  assert.match(main, /will-attach-webview/);
  const outputs = read('outputs.js');
  assert.match(outputs, /Originals are never modified; /);
  assert.match(outputs, /realpathSync/, 'targets compared by canonical path, not spelling');
  assert.match(outputs, /stat\.dev.*stat\.ino|dev.*ino/, 'hard links compared by identity');
  assert.match(main, /outputs\.assertOutputsSafe/, 'main enforces output safety');
  assert.match(main, /flag: 'wx'/, 'outputs are written to temp files first');
  assert.match(outputs, /lstatSync/, 'broken symlinks count as existing in folder mode');
  assert.match(main, /core\.MAX_EXTRACTED_CHARS/,
    'save-text cap matches the extractor cap');
  assert.doesNotMatch(main, /2000000/, 'old mismatched save-text cap is gone');
  const pkg = JSON.parse(read('package.json'));
  assert.ok(pkg.build.files.includes('outputs.js'), 'outputs.js ships in the package');
  for (const name of ['main.js', 'core.js', 'outputs.js', 'app.js', 'preload.js']) {
    const bytes = fs.readFileSync(path.join(root, name));
    assert.ok(!bytes.some((b) => b < 32 && b !== 9 && b !== 10 && b !== 13),
      `${name} contains no literal control bytes`);
  }
  assert.match(main, /sanitizeHistoryItems/);
  const app = read('app.js');
  assert.match(app, /confirmChain/, 'confirm dialogs are serialized');
  assert.match(app, /metadataFilledFor/, 'typed metadata edits are not wiped by refills');
});

test('deb depends use t64 alternatives for Ubuntu 24.04 renamed libraries', () => {
  const pkg = JSON.parse(read('package.json'));
  const depends = pkg.build.deb.depends;
  // Ubuntu 24.04 (noble) renamed these three to *t64; older releases use
  // the original names, so each must be an alternative, t64 first.
  for (const alternative of [
    'libgtk-3-0t64 | libgtk-3-0',
    'libatspi2.0-0t64 | libatspi2.0-0',
    'libasound2t64 | libasound2',
  ]) {
    assert.ok(depends.includes(alternative), `missing deb depends alternative: ${alternative}`);
  }
  for (const bare of ['libgtk-3-0', 'libatspi2.0-0', 'libasound2']) {
    assert.ok(!depends.includes(bare), `bare pre-t64 name must not be a sole dependency: ${bare}`);
  }
  // The remaining dependencies were not renamed in 24.04 and stay plain.
  for (const plain of ['libnotify4', 'libnss3', 'libxss1', 'libxtst6', 'xdg-utils', 'libdrm2', 'libgbm1']) {
    assert.ok(depends.includes(plain), `missing deb dependency: ${plain}`);
  }
});

test('fresh4: clipboard permission, picker notice and aggregate guard', () => {
  const main = read('main.js');
  assert.match(main, /clipboard-sanitized-write/,
    'Extract Copy permission is allowed for the app page');
  assert.match(main, /setPermissionCheckHandler/);
  assert.doesNotMatch(main, /setPermissionRequestHandler\(\(_wc, _permission, callback\) => callback\(false\)\)/,
    'blanket permission denial broke Copy');
  assert.match(main, /notice: notices\.join/, 'picker reports skipped files');
  assert.match(main, /MAX_TOTAL_BYTES/, 'aggregate guard enforced in main');
  const app = read('app.js');
  assert.match(app, /result\.notice/, 'picker notice is shown to the user');
  assert.match(app, /512 \* 1024 \* 1024/, 'drop/add path enforces the aggregate cap');
});

test('metadata run before inspect loaded cannot wipe fields', () => {
  const app = read('app.js');
  // One shared inspect promise per file, so a run started early awaits
  // the same read the add-files loop started instead of racing it.
  assert.match(app, /function inspectFile\(file\)/);
  assert.match(app, /if \(!file\.inspectPromise\)/);
  assert.match(app, /await inspectFile\(file\)/, 'add-files loop uses the shared inspect');
  // The run awaits inspect and refills before reading any field.
  assert.match(app, /async function ensureMetadataLoaded\(\)/);
  assert.match(app, /await inspectFile\(first\)/);
  const ensureAt = app.indexOf('await ensureMetadataLoaded()');
  const readFieldAt = app.indexOf("title: $('mdTitle').value");
  assert.ok(ensureAt >= 0 && readFieldAt > ensureAt,
    'metadata fields are read only after inspect has loaded');
  // While inspect is pending the fields are disabled and not cleared:
  // blank-but-runnable fields were written back as empty metadata.
  const pending = app.slice(app.indexOf('if (!first.info) {'),
    app.indexOf('Skip refills for the same first file'));
  assert.match(pending, /setMetadataFieldsEnabled\(false\)/);
  assert.match(pending, /Reading metadata from/);
  assert.doesNotMatch(pending, /\.value = ''/, 'pending fill must not wipe fields');
  // Typed edits are tracked per field and merged over the loaded
  // values, so untouched fields keep the file values instead of blanks.
  assert.match(app, /metadataEdits\.get\(firstPath\)/);
  assert.match(app, /edits\.has\(id\) \? edits\.get\(id\) : \(m\[key\] \|\| ''\)/);
});
