import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const outputs = require('../outputs.js');

/* fresh3 B2: symlink/hard-link aliases of an original must be
   recognized as the original, not as a fresh output path. */
test('outputs: symlink and hard-link aliases of an original are refused', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arjo-pdf-outputs-'));
  try {
    const originalDir = path.join(dir, 'originals');
    fs.mkdirSync(originalDir);
    const original = path.join(originalDir, 'doc.pdf');
    fs.writeFileSync(original, 'original bytes');

    // Same path spelled plainly.
    assert.throws(() => outputs.assertOutputsSafe([original], [original]),
      /original files/);
    // Through a symlinked directory.
    const linkDir = path.join(dir, 'link-dir');
    fs.symlinkSync(originalDir, linkDir, 'dir');
    assert.throws(
      () => outputs.assertOutputsSafe([path.join(linkDir, 'doc.pdf')], [original]),
      /original files/, 'symlinked folder reaching the original');
    // The original itself named through the symlinked directory.
    assert.throws(
      () => outputs.assertOutputsSafe([original], [path.join(linkDir, 'doc.pdf')]),
      /original files/);
    // A symlink file pointing at the original.
    const linkFile = path.join(dir, 'alias.pdf');
    fs.symlinkSync(original, linkFile);
    assert.throws(() => outputs.assertOutputsSafe([linkFile], [original]),
      /original files/, 'symlink file pointing at the original');
    // A hard link: different name, same inode.
    const hardLink = path.join(dir, 'hard.pdf');
    fs.linkSync(original, hardLink);
    assert.throws(() => outputs.assertOutputsSafe([hardLink], [original]),
      /original files/, 'hard link to the original');

    // Genuinely different targets pass, including new files inside a
    // symlinked folder and a broken symlink (renaming replaces the
    // link itself, never anything it pointed at).
    const broken = path.join(dir, 'broken.pdf');
    fs.symlinkSync(path.join(dir, 'gone.pdf'), broken);
    const safe = outputs.assertOutputsSafe(
      [path.join(linkDir, 'doc-rotated.pdf'), broken, path.join(dir, 'new.pdf')],
      [original]);
    assert.equal(safe.length, 3);
    assert.equal(fs.readFileSync(original, 'utf8'), 'original bytes');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('outputs: duplicate targets through aliases are refused', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arjo-pdf-outputs-'));
  try {
    const real = path.join(dir, 'real');
    fs.mkdirSync(real);
    const link = path.join(dir, 'link');
    fs.symlinkSync(real, link, 'dir');
    assert.throws(() => outputs.assertOutputsSafe(
      [path.join(real, 'a.pdf'), path.join(link, 'a.pdf')], []),
    /same file/, 'two spellings of one new file');
    const existing = path.join(real, 'b.pdf');
    fs.writeFileSync(existing, 'x');
    const hard = path.join(dir, 'b-hard.pdf');
    fs.linkSync(existing, hard);
    assert.throws(() => outputs.assertOutputsSafe([existing, hard], []),
      /same file/, 'two hard links to one file');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('outputs: uniquePath respects existing, broken-symlink and reserved names', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arjo-pdf-outputs-'));
  try {
    fs.writeFileSync(path.join(dir, 'doc.pdf'), 'x');
    fs.symlinkSync(path.join(dir, 'gone.pdf'), path.join(dir, 'doc (1).pdf'));
    assert.equal(path.basename(outputs.uniquePath(dir, 'doc.pdf')),
      'doc (2).pdf', 'existing file and broken symlink both count as taken');

    // Duplicate suggested names within one batch: the second result
    // must not be handed the first result's path.
    const reserved = new Set();
    const first = outputs.uniquePath(dir, 'part.pdf', reserved);
    reserved.add(outputs.canonicalPath(first));
    const second = outputs.uniquePath(dir, 'part.pdf', reserved);
    assert.equal(path.basename(first), 'part.pdf');
    assert.equal(path.basename(second), 'part (1).pdf');
    assert.notEqual(outputs.canonicalPath(first), outputs.canonicalPath(second));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('outputs: safeName always preserves the extension', () => {
  const long = 'a'.repeat(200);
  const pdf = outputs.safeName(`${long}.pdf`);
  assert.ok(pdf.endsWith('.pdf') && pdf.length === 120, pdf);
  const txt = outputs.safeName(`${long}.pdf.txt`, 'extracted.txt');
  assert.ok(txt.endsWith('.txt') && txt.length === 120, txt);
  assert.equal(outputs.safeName('Report', 'document.pdf'), 'Report.pdf');
  assert.equal(outputs.safeName('Report.pdf', 'document.pdf'), 'Report.pdf');
  assert.equal(outputs.safeName('', 'extracted.txt'), 'extracted.txt');
  assert.equal(outputs.safeName('...', 'document.pdf'), 'document.pdf');
  assert.equal(outputs.safeName('a/b:c.pdf'), 'a_b_c.pdf');
});

test('outputs: safeName caps UTF-8 bytes, not characters, preserving extension', () => {
  const bytes = (value) => Buffer.byteLength(value, 'utf8');
  // 100 emoji = 400 bytes but only 100 characters: a character cap
  // handed the write a component far past the 255-byte filesystem limit.
  const emoji = outputs.safeName(`${'😀'.repeat(100)}.pdf`);
  assert.ok(emoji.endsWith('.pdf'), emoji);
  assert.ok(bytes(emoji) <= 120, `${bytes(emoji)} bytes: ${emoji}`);
  assert.equal(bytes(emoji), 120, '29 whole emoji (116 bytes) plus .pdf');
  assert.ok(!emoji.includes('�'), 'no split surrogate / replacement character');

  // 2-byte and 3-byte scripts, and a .txt extension.
  const persian = outputs.safeName(`${'گ'.repeat(100)}.pdf`);
  assert.ok(persian.endsWith('.pdf') && bytes(persian) <= 120, persian);
  const cjk = outputs.safeName(`${'漢'.repeat(100)}.txt`, 'extracted.txt');
  assert.ok(cjk.endsWith('.txt') && bytes(cjk) <= 120, cjk);

  // Grapheme clusters are never split: flags (regional-indicator pairs),
  // skin-tone modifiers, ZWJ sequences and combining marks either fit
  // whole or are left out whole.
  const flag = outputs.safeName(`${'🇮🇷'.repeat(60)}.pdf`);
  assert.ok(bytes(flag) <= 120 && flag.endsWith('.pdf'), flag);
  assert.equal([...flag.slice(0, -4)].length % 2, 0, 'no half flag');
  const family = outputs.safeName(`${'👨‍👩‍👧‍👦'.repeat(30)}.pdf`);
  assert.ok(bytes(family) <= 120 && family.endsWith('.pdf'), family);
  assert.ok(!family.endsWith('‍.pdf'), 'no dangling ZWJ before the extension');
  const combining = outputs.safeName(`${'e\u0301'.repeat(100)}.pdf`);
  assert.ok(bytes(combining) <= 120 && combining.endsWith('.pdf'), combining);
  assert.ok(!combining.startsWith('\u0301'), 'combining mark kept with its base');

  // A name that already fits in bytes is returned unchanged, and a
  // long multibyte fallback is capped the same way.
  assert.equal(outputs.safeName('گزارش 😀.pdf'), 'گزارش 😀.pdf');
  const fallback = outputs.safeName('', `${'😀'.repeat(100)}.txt`);
  assert.ok(fallback.endsWith('.txt') && bytes(fallback) <= 120, fallback);
});

test('outputs: uniquePath caps component bytes with suffix and extension intact', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arjo-pdf-outputs-'));
  const bytes = (value) => Buffer.byteLength(value, 'utf8');
  try {
    // Collision on a suggested (120-byte) emoji name: the " (1)" suffix
    // comes out of the stem bytes, keeping the total within 120 bytes.
    const suggested = outputs.safeName(`${'😀'.repeat(100)}.pdf`);
    fs.writeFileSync(path.join(dir, suggested), 'x');
    const collided = path.basename(outputs.uniquePath(dir, suggested));
    assert.ok(collided.endsWith(' (1).pdf'), collided);
    assert.ok(bytes(collided) <= 120, `${bytes(collided)} bytes: ${collided}`);
    assert.ok(!collided.includes('�'), collided);

    // A direct name past the 255-byte component limit is cut to fit,
    // extension preserved, whether or not it collides.
    const huge = `${'漢'.repeat(200)}.pdf`;
    const fitted = path.basename(outputs.uniquePath(dir, huge));
    assert.ok(fitted.endsWith('.pdf') && bytes(fitted) <= 255,
      `${bytes(fitted)} bytes: ${fitted}`);
    fs.writeFileSync(path.join(dir, fitted), 'x');
    const fittedCollided = path.basename(outputs.uniquePath(dir, huge));
    assert.ok(fittedCollided.endsWith(' (1).pdf') && bytes(fittedCollided) <= 255,
      `${bytes(fittedCollided)} bytes: ${fittedCollided}`);

    // The fitted name is a real writable component, not just short on paper.
    fs.writeFileSync(path.join(dir, collided), 'x');
    assert.ok(fs.existsSync(path.join(dir, collided)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
