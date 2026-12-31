import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import zlib from 'node:zlib';
import { PDFDocument, StandardFonts, degrees, rgb } from 'pdf-lib';

const require = createRequire(import.meta.url);
const core = require('../core.js');

/* Generate a real multi-page PDF with distinct text on every page. */
async function makePdf(texts, meta = {}) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const text of texts) {
    const page = doc.addPage([595.28, 841.89]);
    page.drawText(text, { x: 56, y: 780, size: 14, font, color: rgb(0.1, 0.1, 0.1) });
  }
  if (meta.title) doc.setTitle(meta.title);
  if (meta.author) doc.setAuthor(meta.author);
  if (meta.subject) doc.setSubject(meta.subject);
  if (meta.keywords) doc.setKeywords(meta.keywords);
  return doc.save({ useObjectStreams: meta.objectStreams !== false });
}

const fivePages = () => makePdf(['Alpha page one', 'Bravo page two', 'Charlie page three', 'Delta page four', 'Echo page five'],
  { title: 'Five Pages', author: 'A.R.J', subject: 'Testing', keywords: ['pdf', 'test'] });

/* ---------- page spec parsing (boundary + equivalence classes) ---------- */
test('parsePageSpec: all forms', () => {
  assert.deepEqual(core.parsePageSpec('', 4), [0, 1, 2, 3]);
  assert.deepEqual(core.parsePageSpec('all', 3), [0, 1, 2]);
  assert.deepEqual(core.parsePageSpec('*', 2), [0, 1]);
  assert.deepEqual(core.parsePageSpec('1-3, 5', 6), [0, 1, 2, 4]);
  assert.deepEqual(core.parsePageSpec('3-', 5), [2, 3, 4]);
  assert.deepEqual(core.parsePageSpec('-2', 5), [0, 1]);
  assert.deepEqual(core.parsePageSpec('2,2,2', 5), [1], 'duplicates collapse by default');
  assert.deepEqual(core.parsePageSpec('2,2', 5, { allowDuplicates: true }), [1, 1]);
  assert.deepEqual(core.parsePageSpec(' 4 , 1 ', 5), [3, 0], 'order is preserved');
  assert.deepEqual(core.parsePageSpec('1-1', 1), [0]);
});

test('parsePageSpec: invalid input fails loudly', () => {
  for (const bad of ['0', '6', '3-1', 'a', '1,,2', '1.5', '-0', '2 - x', '1-99']) {
    assert.throws(() => core.parsePageSpec(bad, 5), /page|understand|Empty|backwards/i, bad);
  }
  assert.throws(() => core.parsePageSpec('1', 0));
});

test('parseRangeGroups splits per comma group', () => {
  assert.deepEqual(core.parseRangeGroups('1-2, 4-5', 5), [[0, 1], [3, 4]]);
  assert.throws(() => core.parseRangeGroups('', 5));
  assert.throws(() => core.parseRangeGroups('9', 5));
});

/* ---------- inspect ---------- */
test('inspect reports pages, sizes, rotation and metadata', async () => {
  const bytes = await fivePages();
  const info = await core.inspect(bytes, 'five.pdf');
  assert.equal(info.pageCount, 5);
  assert.equal(info.sizeBytes, bytes.length);
  assert.equal(info.metadata.title, 'Five Pages');
  assert.equal(info.metadata.author, 'A.R.J');
  assert.equal(info.metadata.keywords, 'pdf test', 'keywords are shown as stored in the file');
  assert.equal(info.pages.length, 5);
  assert.equal(info.pages[0].width, 595.3);
  assert.equal(info.pages[0].rotation, 0);
});

test('inspect rejects empty, non-PDF and corrupt input', async () => {
  await assert.rejects(core.inspect(new Uint8Array(0)), /empty/i);
  await assert.rejects(core.inspect(Buffer.from('not a pdf at all')), /not a PDF/i);
  const good = await fivePages();
  await assert.rejects(core.inspect(good.subarray(0, 120)), /could not be read/i);
  const garbled = Buffer.from(good);
  for (let i = 200; i < garbled.length - 10; i += 7) garbled[i] = 0x21;
  await assert.rejects(core.inspect(garbled), /could not be read|no pages/i);
});

/* ---------- merge ---------- */
test('merge preserves file order and page order', async () => {
  const a = await makePdf(['First file page']);
  const b = await makePdf(['Second file page A', 'Second file page B']);
  const merged = await core.merge([
    { bytes: a, name: 'a.pdf' },
    { bytes: b, name: 'b.pdf' },
  ]);
  assert.equal(merged.pageCount, 3);
  const { text } = await core.extractText(merged.bytes);
  assert.ok(text.indexOf('First file') < text.indexOf('Second file page A'));
  assert.ok(text.indexOf('Second file page A') < text.indexOf('Second file page B'));
  const info = await core.inspect(merged.bytes);
  assert.equal(info.metadata.producer, 'ARJO PDF');
});

test('merge rejects one file, corrupt member and too many files', async () => {
  const a = await makePdf(['Only']);
  await assert.rejects(core.merge([{ bytes: a, name: 'a.pdf' }]), /at least two/i);
  await assert.rejects(core.merge([
    { bytes: a, name: 'a.pdf' },
    { bytes: Buffer.from('%PDF-1.4 garbage'), name: 'bad.pdf' },
  ]), /bad\.pdf/);
  const many = Array.from({ length: 101 }, (_, i) => ({ bytes: a, name: `${i}.pdf` }));
  await assert.rejects(core.merge(many), /at most 100/i);
});

/* ---------- split ---------- */
test('split ranges creates one named file per range', async () => {
  const bytes = await fivePages();
  const parts = await core.split(bytes, '1-2, 4-5', 'ranges', 'report.pdf');
  assert.equal(parts.length, 2);
  assert.equal(parts[0].name, 'report-pages-1-2.pdf');
  assert.equal(parts[1].name, 'report-pages-4-5.pdf');
  assert.deepEqual(parts.map((p) => p.pageCount), [2, 2]);
  const first = await core.extractText(parts[0].bytes);
  assert.match(first.text, /Alpha/);
  assert.match(first.text, /Bravo/);
  assert.doesNotMatch(first.text, /Delta/);
  assert.equal((await core.inspect(parts[0].bytes)).metadata.title, 'Five Pages');
});

test('split single and each modes', async () => {
  const bytes = await fivePages();
  const single = await core.split(bytes, '2,4', 'single', 'doc.pdf');
  assert.equal(single.length, 1);
  assert.equal(single[0].pageCount, 2);
  const each = await core.split(bytes, '1-3', 'each', 'doc.pdf');
  assert.equal(each.length, 3);
  assert.deepEqual(each.map((p) => p.name), ['doc-page-1.pdf', 'doc-page-2.pdf', 'doc-page-3.pdf']);
  for (const part of each) assert.equal((await core.inspect(part.bytes)).pageCount, 1);
  await assert.rejects(core.split(bytes, '9', 'ranges', 'doc.pdf'), /does not exist/i);
  await assert.rejects(core.split(bytes, '1', 'bogus', 'doc.pdf'), /Unknown split mode/i);
});

/* ---------- reorder / delete / duplicate ---------- */
test('reorder keeps, reorders, deletes and duplicates exactly as listed', async () => {
  const bytes = await fivePages();
  const result = await core.reorder(bytes, '3,1,1', 'doc.pdf');
  assert.equal(result.pageCount, 3);
  const { text } = await core.extractText(result.bytes);
  assert.ok(text.indexOf('Charlie') < text.indexOf('Alpha'));
  assert.equal((text.match(/Alpha/g) || []).length, 2);
  assert.doesNotMatch(text, /Bravo/);
});

/* ---------- rotate ---------- */
test('rotate selected pages only, and rotation accumulates', async () => {
  const bytes = await fivePages();
  const once = await core.rotate(bytes, '2,4', 90);
  let info = await core.inspect(once.bytes);
  assert.deepEqual(info.pages.map((p) => p.rotation), [0, 90, 0, 90, 0]);
  const twice = await core.rotate(once.bytes, '2', 90);
  info = await core.inspect(twice.bytes);
  assert.equal(info.pages[1].rotation, 180);
  const all = await core.rotate(bytes, '', 270);
  info = await core.inspect(all.bytes);
  assert.ok(info.pages.every((p) => p.rotation === 270));
  await assert.rejects(core.rotate(bytes, '1', 45), /90, 180 or 270/);
  await assert.rejects(core.rotate(bytes, '99', 90), /does not exist/i);
});

/* ---------- metadata ---------- */
test('metadata edit writes a copy and leaves other fields readable', async () => {
  const bytes = await fivePages();
  const result = await core.setMetadata(bytes, {
    title: 'New Title', author: 'Someone', subject: 'S',
    keywords: 'one, two ,three', creator: 'Creator App',
  });
  const info = await core.inspect(result.bytes);
  assert.equal(info.metadata.title, 'New Title');
  assert.equal(info.metadata.author, 'Someone');
  assert.equal(info.metadata.keywords, 'one, two, three');
  assert.equal(info.metadata.creator, 'Creator App');
  assert.equal(info.metadata.producer, 'ARJO PDF');
  assert.ok(info.metadata.modificationDate);
  // Original untouched.
  assert.equal((await core.inspect(bytes)).metadata.title, 'Five Pages');
  const cleared = await core.setMetadata(bytes, { title: '', author: '' });
  const clearedInfo = await core.inspect(cleared.bytes);
  assert.equal(clearedInfo.metadata.title, '');
  assert.equal(clearedInfo.metadata.author, '');
  assert.equal(clearedInfo.metadata.subject, 'Testing', 'unmentioned fields survive');
});

/* ---------- compress ---------- */
test('compress returns a valid PDF with honest sizes; strip removes metadata', async () => {
  const bytes = await makePdf(
    Array.from({ length: 40 }, (_, i) => `Verbose page ${i + 1} with some repeated text to store`),
    { title: 'Big', author: 'A.R.J', objectStreams: false },
  );
  const result = await core.compress(bytes, {});
  assert.equal(result.beforeBytes, bytes.length);
  assert.equal(result.afterBytes, result.bytes.length);
  assert.equal(result.savedBytes, result.beforeBytes - result.afterBytes);
  assert.equal(result.pageCount, 40);
  assert.ok(result.afterBytes < result.beforeBytes, 'object streams shrink an uncompressed file');
  assert.match((await core.extractText(result.bytes)).text, /Verbose page 40/);

  const stripped = await core.compress(bytes, { removeMetadata: true });
  const info = await core.inspect(stripped.bytes);
  assert.equal(info.metadata.title, '');
  assert.equal(info.metadata.author, '');
});

/* ---------- watermark ---------- */
test('watermark stamps chosen pages in every position and color', async () => {
  const bytes = await fivePages();
  for (const position of ['diagonal', 'header', 'footer']) {
    for (const color of ['red', 'gold', 'black', 'gray']) {
      const result = await core.watermark(bytes, { text: 'DRAFT', position, color, pages: '1,3' });
      assert.equal(result.stamped, 2);
      const extracted = await core.extractText(result.bytes);
      assert.equal((extracted.text.match(/DRAFT/g) || []).length, 2, `${position}/${color}`);
    }
  }
  await assert.rejects(core.watermark(bytes, { text: '   ' }), /Enter watermark text/i);
  await assert.rejects(core.watermark(bytes, { text: 'x'.repeat(121) }), /120/);
  const dropped = await core.watermark(bytes, { text: 'OK ✓✓', pages: '1' });
  assert.equal(dropped.droppedCharacters, 2);
  await assert.rejects(core.watermark(bytes, { text: '✓✓✓' }), /no characters/i);
});

/* Real geometry regression for stamp fitting: parse the Tf size and Tm
   matrix actually written into the output content stream, rebuild the
   rotated glyph box (0.75em ascent / 0.25em descent, covering Helvetica),
   and assert every corner lies inside the visible CropBox. Extracting the
   text alone cannot catch clipping: off-page text still extracts. */
async function blankPdf(width, height, cropBox) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([width, height]);
  if (cropBox) page.setCropBox(...cropBox);
  return doc.save();
}

const stampFontPromises = {};
function stampFont(bold) {
  const key = bold ? 'bold' : 'regular';
  if (!stampFontPromises[key]) {
    stampFontPromises[key] = PDFDocument.create()
      .then((doc) => doc.embedFont(bold ? StandardFonts.HelveticaBold : StandardFonts.Helvetica));
  }
  return stampFontPromises[key];
}

async function stampedBoxes(bytes, text, bold = true) {
  const font = await stampFont(bold);
  const raw = Buffer.from(bytes);
  const latin = raw.toString('latin1');
  let content = '';
  let index = 0;
  for (;;) {
    const start = latin.indexOf('stream', index);
    if (start < 0) break;
    let dataStart = start + 'stream'.length;
    if (latin[dataStart] === '\r') dataStart += 1;
    if (latin[dataStart] === '\n') dataStart += 1;
    const end = latin.indexOf('endstream', dataStart);
    if (end < 0) break;
    try { content += `\n${zlib.inflateSync(raw.subarray(dataStart, end)).toString('latin1')}`; } catch { /* not a flate stream */ }
    index = end + 'endstream'.length;
  }
  const boxes = [];
  const pattern = /([\d.]+) Tf\s+(?:[\d.]+ TL\s+)?([-\d.eE+]+) ([-\d.eE+]+) ([-\d.eE+]+) ([-\d.eE+]+) ([-\d.eE+]+) ([-\d.eE+]+) Tm\s+<([0-9A-Fa-f]+)> Tj/g;
  for (const match of content.matchAll(pattern)) {
    const shown = Buffer.from(match[8], 'hex').toString('latin1');
    if (shown !== text) continue;
    const size = Number(match[1]);
    const [a, b, c, d, e, f] = match.slice(2, 8).map(Number);
    const textWidth = font.widthOfTextAtSize(text, size);
    const corners = [
      [0, -0.25 * size], [textWidth, -0.25 * size],
      [textWidth, 0.75 * size], [0, 0.75 * size],
    ].map(([x, y]) => ({ x: a * x + c * y + e, y: b * x + d * y + f }));
    boxes.push({ size, corners });
  }
  return boxes;
}

async function assertStampFits(bytes, text, box, label, bold = true) {
  const boxes = await stampedBoxes(bytes, text, bold);
  assert.equal(boxes.length, 1, `${label}: expected exactly one stamp in the content stream`);
  assert.ok(boxes[0].size > 0, `${label}: stamp size must be positive`);
  for (const corner of boxes[0].corners) {
    assert.ok(corner.x >= box.x - 0.01 && corner.x <= box.x + box.width + 0.01,
      `${label}: corner x=${corner.x.toFixed(2)} outside [${box.x}, ${box.x + box.width}]`);
    assert.ok(corner.y >= box.y - 0.01 && corner.y <= box.y + box.height + 0.01,
      `${label}: corner y=${corner.y.toFixed(2)} outside [${box.y}, ${box.y + box.height}]`);
  }
  return boxes[0];
}

test('watermark glyph box fits the visible page at every angle and size', async () => {
  const a4 = { x: 0, y: 0, width: 595.28, height: 841.89 };
  const a4Bytes = await blankPdf(a4.width, a4.height);
  // Shallow/steep angles: fitting length against the page diagonal clipped
  // these (angle 0 stamped from x=-101 before the fix).
  for (const angle of [0, 30, 45, -45, 90, -90]) {
    const text = 'CONFIDENTIAL DOCUMENT COPY';
    const result = await core.watermark(a4Bytes, { text, size: 48, angle, position: 'diagonal' });
    const box = await assertStampFits(result.bytes, text, a4, `A4 angle ${angle}`);
    if (angle === 0 || angle === 90) assert.ok(box.size < 48, `angle ${angle} must shrink to fit`);
  }
  // Longest allowed text at the largest size, and a normal stamp that must
  // not be over-shrunk.
  const longText = 'W'.repeat(120);
  const long = await core.watermark(a4Bytes, { text: longText, size: 200, angle: 45, position: 'diagonal' });
  await assertStampFits(long.bytes, longText, a4, 'A4 120 chars size 200');
  const normal = await core.watermark(a4Bytes, { text: 'DRAFT', size: 48, angle: 45, position: 'diagonal' });
  const normalBox = await assertStampFits(normal.bytes, 'DRAFT', a4, 'A4 DRAFT');
  assert.ok(Math.abs(normalBox.size - 48) < 0.01, 'fitting text keeps its requested size');

  // Header/footer on small and tiny pages (size 200 on 200pt stamped from
  // y=-24 before the fix; a 6pt floor clipped long text on narrow pages).
  for (const [width, height] of [[200, 200], [80, 120], [842, 595], [20, 20]]) {
    const page = { x: 0, y: 0, width, height };
    const bytes = await blankPdf(width, height);
    for (const position of ['header', 'footer', 'diagonal']) {
      const text = 'HELLO WORLD HELLO WORLD';
      const result = await core.watermark(bytes, { text, size: 200, angle: 45, position });
      await assertStampFits(result.bytes, text, page, `${width}x${height} ${position}`);
    }
  }

  // Descenders, a rotated page, mixed page sizes in one document, and
  // non-finite options must still produce a fitting stamp.
  const descenders = await core.watermark(a4Bytes, { text: 'gypsy gypsy gypsy', size: 200, angle: 0, position: 'footer' });
  await assertStampFits(descenders.bytes, 'gypsy gypsy gypsy', a4, 'descenders footer');
  const rotatedDoc = await PDFDocument.create();
  rotatedDoc.addPage([595.28, 841.89]).setRotation(degrees(90));
  const rotated = await core.watermark(await rotatedDoc.save(), { text: 'CONFIDENTIAL DOCUMENT COPY', size: 48, angle: 0 });
  await assertStampFits(rotated.bytes, 'CONFIDENTIAL DOCUMENT COPY', a4, 'rotated page');
  const mixedDoc = await PDFDocument.create();
  mixedDoc.addPage([595.28, 841.89]);
  mixedDoc.addPage([200, 200]);
  const mixed = await core.watermark(await mixedDoc.save(), { text: 'CONFIDENTIAL DOCUMENT COPY', size: 48, angle: 0 });
  const mixedBoxes = await stampedBoxes(mixed.bytes, 'CONFIDENTIAL DOCUMENT COPY');
  assert.equal(mixedBoxes.length, 2, 'one stamp per page');
  assert.ok(mixedBoxes[1].size < mixedBoxes[0].size, 'small page gets a smaller stamp');
  const nanOptions = await core.watermark(a4Bytes, { text: 'DRAFT', size: NaN, opacity: NaN, angle: NaN });
  await assertStampFits(nanOptions.bytes, 'DRAFT', a4, 'NaN options fall back');

  // Offset CropBox: viewers clip to it, so the stamp must fit inside it,
  // not inside the larger MediaBox.
  const crop = { x: 100, y: 100, width: 395, height: 642 };
  const croppedBytes = await blankPdf(595, 842, [crop.x, crop.y, crop.width, crop.height]);
  for (const position of ['diagonal', 'header', 'footer']) {
    const text = 'CONFIDENTIAL DOCUMENT';
    const result = await core.watermark(croppedBytes, { text, size: 72, angle: 45, position });
    await assertStampFits(result.bytes, text, crop, `offset crop ${position}`);
  }
});

/* /Rotate turns the whole page clockwise for display, so a stamp laid
   out in unrotated user space reads sideways (header down one edge) and
   is fitted against swapped width/height. Rebuild the stamp corners in
   displayed coordinates — CropBox origin subtracted, then turned back
   by /Rotate — and assert fit, position and reading direction there. */
function displayedStamp(box, rotation, corners) {
  const view = rotation === 90 || rotation === 270
    ? { width: box.height, height: box.width }
    : { width: box.width, height: box.height };
  const points = corners.map(({ x, y }) => {
    const dx = x - box.x;
    const dy = y - box.y;
    if (rotation === 90) return { u: dy, v: box.width - dx };
    if (rotation === 180) return { u: box.width - dx, v: box.height - dy };
    if (rotation === 270) return { u: box.height - dy, v: dx };
    return { u: dx, v: dy };
  });
  const vx = corners[1].x - corners[0].x;
  const vy = corners[1].y - corners[0].y;
  const shown = rotation === 90 ? [vy, -vx]
    : rotation === 180 ? [-vx, -vy]
      : rotation === 270 ? [-vy, vx] : [vx, vy];
  return {
    view,
    points,
    angle: Math.atan2(shown[1], shown[0]) * 180 / Math.PI,
    centerU: points.reduce((sum, p) => sum + p.u, 0) / points.length,
    centerV: points.reduce((sum, p) => sum + p.v, 0) / points.length,
  };
}

test('watermark accounts for page /Rotate and CropBox as displayed', async () => {
  const crop = { x: 100, y: 150, width: 300, height: 600 };
  for (const rotation of [90, 180, 270]) {
    for (const position of ['diagonal', 'header', 'footer']) {
      const doc = await PDFDocument.create();
      const page = doc.addPage([800, 1000]);
      page.setCropBox(crop.x, crop.y, crop.width, crop.height);
      page.setRotation(degrees(rotation));
      const text = 'CONFIDENTIAL DOCUMENT';
      const result = await core.watermark(await doc.save(),
        { text, size: 72, angle: 45, position });
      const boxes = await stampedBoxes(result.bytes, text);
      assert.equal(boxes.length, 1, `rotate ${rotation} ${position}: one stamp`);
      const shown = displayedStamp(crop, rotation, boxes[0].corners);
      for (const point of shown.points) {
        assert.ok(point.u >= -0.01 && point.u <= shown.view.width + 0.01,
          `rotate ${rotation} ${position}: displayed u=${point.u.toFixed(2)} outside [0, ${shown.view.width}]`);
        assert.ok(point.v >= -0.01 && point.v <= shown.view.height + 0.01,
          `rotate ${rotation} ${position}: displayed v=${point.v.toFixed(2)} outside [0, ${shown.view.height}]`);
      }
      const expectedAngle = position === 'diagonal' ? 45 : 0;
      assert.ok(Math.abs(shown.angle - expectedAngle) < 0.01,
        `rotate ${rotation} ${position}: reads at ${shown.angle.toFixed(2)} degrees displayed, not ${expectedAngle}`);
      if (position === 'header') {
        assert.ok(shown.centerV > shown.view.height * 0.75,
          `rotate ${rotation}: header is at the displayed top`);
      } else if (position === 'footer') {
        assert.ok(shown.centerV < shown.view.height * 0.25,
          `rotate ${rotation}: footer is at the displayed bottom`);
      } else {
        assert.ok(Math.abs(shown.centerU - shown.view.width / 2) < 0.01
          && Math.abs(shown.centerV - shown.view.height / 2) < 0.01,
        `rotate ${rotation}: diagonal is centered on the displayed page`);
      }
    }
  }

  // Fitting uses displayed axes: a 200x800 CropBox turned 90/270 is
  // 800 wide on screen, so a header that fits 800pt keeps its size
  // instead of shrinking to the unrotated 200pt width.
  for (const [rotation, position] of [[90, 'header'], [270, 'footer']]) {
    const doc = await PDFDocument.create();
    const page = doc.addPage([200, 800]);
    page.setRotation(degrees(rotation));
    const result = await core.watermark(await doc.save(),
      { text: 'CONFIDENTIAL', size: 48, position });
    const boxes = await stampedBoxes(result.bytes, 'CONFIDENTIAL');
    assert.equal(boxes.length, 1);
    assert.ok(Math.abs(boxes[0].size - 48) < 0.01,
      `rotate ${rotation} ${position}: size ${boxes[0].size} was shrunk against unrotated axes`);
  }

  // A CropBox extending past the MediaBox is visible only in the
  // overlap; the stamp must fit that overlap as displayed.
  const overlapDoc = await PDFDocument.create();
  const overlapPage = overlapDoc.addPage([600, 800]);
  overlapPage.setCropBox(500, 700, 300, 300);
  overlapPage.setRotation(degrees(90));
  const overlap = await core.watermark(await overlapDoc.save(),
    { text: 'DRAFT', size: 48, angle: 45, position: 'diagonal' });
  const overlapBoxes = await stampedBoxes(overlap.bytes, 'DRAFT');
  assert.equal(overlapBoxes.length, 1);
  const shownOverlap = displayedStamp(
    { x: 500, y: 700, width: 100, height: 100 }, 90, overlapBoxes[0].corners);
  for (const point of shownOverlap.points) {
    assert.ok(point.u >= -0.01 && point.u <= 100.01 && point.v >= -0.01 && point.v <= 100.01,
      `crop/media overlap: displayed (${point.u.toFixed(2)}, ${point.v.toFixed(2)}) outside 100x100`);
  }
});

test('page numbers glyph box fits small and crop-offset pages', async () => {
  for (const position of ['footer-center', 'footer-right', 'header-center', 'header-right']) {
    const tiny = await blankPdf(80, 100);
    const result = await core.pageNumbers(tiny, { format: 'of', size: 36, position });
    await assertStampFits(result.bytes, '1 / 1', { x: 0, y: 0, width: 80, height: 100 }, `tiny ${position}`, false);

    const crop = { x: 100, y: 100, width: 200, height: 300 };
    const cropped = await blankPdf(595, 842, [crop.x, crop.y, crop.width, crop.height]);
    const croppedResult = await core.pageNumbers(cropped, { format: 'of', size: 36, position });
    await assertStampFits(croppedResult.bytes, '1 / 1', crop, `crop ${position}`, false);
  }
});

test('page numbers account for page /Rotate and CropBox as displayed', async () => {
  const crop = { x: 100, y: 150, width: 300, height: 600 };
  for (const rotation of [90, 180, 270]) {
    for (const position of ['footer-center', 'footer-right', 'header-center', 'header-right']) {
      const doc = await PDFDocument.create();
      const page = doc.addPage([800, 1000]);
      page.setCropBox(crop.x, crop.y, crop.width, crop.height);
      page.setRotation(degrees(rotation));
      const result = await core.pageNumbers(await doc.save(),
        { format: 'of', size: 36, position });
      const boxes = await stampedBoxes(result.bytes, '1 / 1', false);
      assert.equal(boxes.length, 1, `rotate ${rotation} ${position}: one stamp`);
      const shown = displayedStamp(crop, rotation, boxes[0].corners);
      for (const point of shown.points) {
        assert.ok(point.u >= -0.01 && point.u <= shown.view.width + 0.01,
          `rotate ${rotation} ${position}: displayed u=${point.u.toFixed(2)} outside [0, ${shown.view.width}]`);
        assert.ok(point.v >= -0.01 && point.v <= shown.view.height + 0.01,
          `rotate ${rotation} ${position}: displayed v=${point.v.toFixed(2)} outside [0, ${shown.view.height}]`);
      }
      assert.ok(Math.abs(shown.angle) < 0.01,
        `rotate ${rotation} ${position}: reads at ${shown.angle.toFixed(2)} degrees displayed, not 0`);
      if (position.startsWith('header')) {
        assert.ok(shown.centerV > shown.view.height * 0.75,
          `rotate ${rotation} ${position}: at the displayed top`);
      } else {
        assert.ok(shown.centerV < shown.view.height * 0.25,
          `rotate ${rotation} ${position}: at the displayed bottom`);
      }
      const marginX = Math.min(36, shown.view.width / 8);
      if (position.endsWith('right')) {
        const rightEdge = Math.max(...shown.points.map((point) => point.u));
        assert.ok(Math.abs(rightEdge - (shown.view.width - marginX)) < 0.01,
          `rotate ${rotation} ${position}: right edge ${rightEdge.toFixed(2)} != displayed right margin`);
      } else {
        assert.ok(Math.abs(shown.centerU - shown.view.width / 2) < 0.01,
          `rotate ${rotation} ${position}: centered on the displayed page`);
      }
    }
  }

  // Fitting uses displayed axes: a 200x800 page turned 90/270 is 800
  // wide on screen, so a long folio that fits 800pt keeps its size
  // instead of shrinking to the unrotated 200pt width.
  for (const rotation of [90, 270]) {
    const doc = await PDFDocument.create();
    const page = doc.addPage([200, 800]);
    page.setRotation(degrees(rotation));
    const result = await core.pageNumbers(await doc.save(),
      { format: 'of', startAt: 100000, size: 36, position: 'footer-right' });
    const boxes = await stampedBoxes(result.bytes, '100000 / 1', false);
    assert.equal(boxes.length, 1);
    assert.ok(Math.abs(boxes[0].size - 36) < 0.01,
      `rotate ${rotation}: size ${boxes[0].size} was shrunk against unrotated axes`);
  }

  // Mixed rotations in one document: each page is stamped as displayed.
  const mixedDoc = await PDFDocument.create();
  for (const rotation of [0, 90, 180, 270]) {
    const page = mixedDoc.addPage([800, 1000]);
    page.setCropBox(crop.x, crop.y, crop.width, crop.height);
    page.setRotation(degrees(rotation));
  }
  const mixed = await core.pageNumbers(await mixedDoc.save(),
    { format: 'of', size: 36, position: 'footer-center' });
  assert.equal(mixed.stamped, 4);
  for (const [index, rotation] of [0, 90, 180, 270].entries()) {
    const boxes = await stampedBoxes(mixed.bytes, `${index + 1} / 4`, false);
    assert.equal(boxes.length, 1, `mixed rotate ${rotation}: one stamp`);
    const shown = displayedStamp(crop, rotation, boxes[0].corners);
    assert.ok(Math.abs(shown.angle) < 0.01, `mixed rotate ${rotation}: reads horizontally`);
    assert.ok(shown.centerV < shown.view.height * 0.25,
      `mixed rotate ${rotation}: at the displayed bottom`);
    assert.ok(Math.abs(shown.centerU - shown.view.width / 2) < 0.01,
      `mixed rotate ${rotation}: centered on the displayed page`);
  }

  // A CropBox extending past the MediaBox is visible only in the
  // overlap; the folio must fit that overlap as displayed.
  const overlapDoc = await PDFDocument.create();
  const overlapPage = overlapDoc.addPage([600, 800]);
  overlapPage.setCropBox(500, 700, 300, 300);
  overlapPage.setRotation(degrees(90));
  const overlap = await core.pageNumbers(await overlapDoc.save(),
    { format: 'of', size: 36, position: 'header-right' });
  const overlapBoxes = await stampedBoxes(overlap.bytes, '1 / 1', false);
  assert.equal(overlapBoxes.length, 1);
  const shownOverlap = displayedStamp(
    { x: 500, y: 700, width: 100, height: 100 }, 90, overlapBoxes[0].corners);
  for (const point of shownOverlap.points) {
    assert.ok(point.u >= -0.01 && point.u <= 100.01 && point.v >= -0.01 && point.v <= 100.01,
      `crop/media overlap: displayed (${point.u.toFixed(2)}, ${point.v.toFixed(2)}) outside 100x100`);
  }
  assert.ok(Math.abs(shownOverlap.angle) < 0.01, 'crop/media overlap: reads horizontally');
});

/* ---------- page numbers ---------- */
test('page numbers honor format, start and page selection', async () => {
  const bytes = await fivePages();
  const of = await core.pageNumbers(bytes, { format: 'of', startAt: 1 });
  assert.equal(of.stamped, 5);
  let text = (await core.extractText(of.bytes)).text;
  assert.match(text, /1 \/ 5/);
  assert.match(text, /5 \/ 5/);

  const offset = await core.pageNumbers(bytes, { format: 'dash', startAt: 10, pages: '2-3' });
  text = (await core.extractText(offset.bytes)).text;
  assert.match(text, /- 10 -/);
  assert.match(text, /- 11 -/);
  assert.doesNotMatch(text, /- 12 -/);
});

/* ---------- extract text ---------- */
test('extract text reads every page in order', async () => {
  const bytes = await fivePages();
  const result = await core.extractText(bytes);
  assert.equal(result.pageCount, 5);
  assert.equal(result.pagesWithText, 5);
  assert.ok(result.text.indexOf('Alpha') < result.text.indexOf('Echo'));
  assert.equal(result.characters, result.text.length);
});

test('extract text is honestly empty for image-only pages', async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([300, 300]);
  page.drawRectangle({ x: 40, y: 40, width: 200, height: 200, color: rgb(0.8, 0.1, 0.1) });
  const bytes = await doc.save();
  const result = await core.extractText(bytes);
  assert.equal(result.text, '');
  assert.equal(result.pagesWithText, 0);
  assert.equal(result.characters, 0);
});

test('extract handles escaped and hex strings in content streams', () => {
  const content = 'BT (Hello \\(world\\)) Tj <486578> Tj [(A) -300 (B)] TJ ET';
  const text = core.textFromContentStream(content);
  assert.match(text, /Hello \(world\)/);
  assert.match(text, /Hex/);
  assert.match(text, /A B/, 'large TJ gap becomes a space');
});

/* ---------- text to PDF ---------- */
test('text to PDF wraps, paginates and round-trips through extraction', async () => {
  const paragraph = 'The quick brown fox jumps over the lazy dog. '.repeat(140);
  const result = await core.textToPdf(`${paragraph}\n\nSecond paragraph here.`, { title: 'Fox', size: 12 });
  assert.ok(result.pageCount >= 2, `expected pagination, got ${result.pageCount}`);
  const extracted = await core.extractText(result.bytes);
  assert.match(extracted.text, /Fox/);
  assert.match(extracted.text, /quick brown fox/);
  assert.match(extracted.text, /Second paragraph/);
  assert.equal((await core.inspect(result.bytes)).metadata.title, 'Fox');
});

test('text to PDF breaks over-long words and rejects empty text', async () => {
  const result = await core.textToPdf('x'.repeat(400), { title: '' });
  assert.ok(result.pageCount >= 1);
  assert.match((await core.extractText(result.bytes)).text, /xxxx/);
  await assert.rejects(core.textToPdf('   '), /Enter some text/i);
  const dropped = await core.textToPdf('Hello ✓ world', {});
  assert.equal(dropped.droppedCharacters, 1);
});

/* ---------- round trips and scale ---------- */
test('round trip: merge then split then merge keeps page count and text', async () => {
  const a = await fivePages();
  const b = await makePdf(['Extra one', 'Extra two']);
  const merged = await core.merge([{ bytes: a, name: 'a.pdf' }, { bytes: b, name: 'b.pdf' }]);
  assert.equal(merged.pageCount, 7);
  const parts = await core.split(merged.bytes, '1-4, 5-7', 'ranges', 'merged.pdf');
  const again = await core.merge(parts.map((p) => ({ bytes: p.bytes, name: p.name })));
  assert.equal(again.pageCount, 7);
  const text = (await core.extractText(again.bytes)).text;
  assert.match(text, /Alpha/);
  assert.match(text, /Extra two/);
});

test('scale: 60-page document splits per page and merges back', async () => {
  const bytes = await makePdf(Array.from({ length: 60 }, (_, i) => `Scale page ${i + 1}`));
  const parts = await core.split(bytes, '', 'each', 'scale.pdf');
  assert.equal(parts.length, 60);
  const merged = await core.merge(parts.slice(0, 60).map((p) => ({ bytes: p.bytes, name: p.name })));
  assert.equal(merged.pageCount, 60);
});

test('operations never mutate the input bytes', async () => {
  const bytes = await fivePages();
  const snapshot = Buffer.from(bytes);
  await core.rotate(bytes, '1', 90);
  await core.watermark(bytes, { text: 'X' });
  await core.setMetadata(bytes, { title: 'Changed' });
  assert.ok(Buffer.from(bytes).equals(snapshot));
});

/* ---------- self bug-hunt regressions (2026-12-29) ---------- */
test('parsePageSpec: out-of-range open ranges fail even when mixed with valid pages', () => {
  assert.throws(() => core.parsePageSpec('1,99-', 5), /does not exist/);
  assert.throws(() => core.parsePageSpec('1,-99', 5), /does not exist/);
  assert.throws(() => core.parsePageSpec('-0', 5), /does not exist/);
  assert.throws(() => core.parsePageSpec('0-', 5), /does not exist/);
});

test('parsePageSpec: duplicate-heavy lists are capped at MAX_PAGES', () => {
  assert.throws(
    () => core.parsePageSpec(Array(10001).fill('1').join(','), 5, { allowDuplicates: true }),
    /more than 10000/,
  );
});

test('extract: balanced parentheses and quote operators survive', () => {
  assert.equal(core.textFromContentStream('BT (a(b)c) Tj ET'), 'a(b)c');
  assert.equal(core.textFromContentStream("BT (one) ' (two) ' ET"), 'one\ntwo');
  assert.equal(core.textFromContentStream('BT 1 2 (two) " ET'), 'two');
  assert.equal(core.textFromContentStream('<< /Length 5 >> BT (hi) Tj ET'), 'hi');
});

test('page numbers: start at 0 is honored, negatives clamp to 0', async () => {
  const bytes = await makePdf(['Body text']);
  const zero = await core.pageNumbers(bytes, { startAt: 0, format: 'plain' });
  assert.match((await core.extractText(zero.bytes)).text, /\n0$/);
  const negative = await core.pageNumbers(bytes, { startAt: -5, format: 'plain' });
  assert.match((await core.extractText(negative.bytes)).text, /\n0$/);
});

test('winAnsiSafe counts one dropped character per code point', () => {
  assert.deepEqual(core.winAnsiSafe('a\u{1F600}b'), { text: 'ab', dropped: 1 });
});

test('text to PDF: long title wraps instead of running off the page', async () => {
  const result = await core.textToPdf('hello world', { title: 'T'.repeat(190), size: 12 });
  const text = (await core.extractText(result.bytes)).text;
  assert.match(text, /hello world/);
  assert.ok(result.pageCount >= 1);
  for (const line of text.split('\n')) assert.ok(line.length <= 80, `title line too long: ${line.length}`);
});

test('split: total selected pages across ranges is capped', async () => {
  const bytes = await fivePages();
  await assert.rejects(core.split(bytes, Array(3000).fill('1-5').join(','), 'ranges', 'a.pdf'), /more than 10000/);
});

/* ---------- fresh2 regressions: split empty comma, tagged extract, XMP ---------- */
test('split ranges: empty comma groups never become the whole document', async () => {
  // Before the fix, parseRangeGroups handed the empty group to
  // parsePageSpec, where blank means "all pages": "1," produced a
  // second file containing every page.
  for (const bad of [',', '1,', ',2', '1,,2', '1-2,', ' , ']) {
    assert.throws(() => core.parseRangeGroups(bad, 5), /Empty range/, bad);
  }
  const bytes = await fivePages();
  for (const bad of [',', '1,', '1,,2']) {
    await assert.rejects(core.split(bytes, bad, 'ranges', 'doc.pdf'), /Empty range/, bad);
    await assert.rejects(core.split(bytes, bad, 'single', 'doc.pdf'), /Empty item/, bad);
    await assert.rejects(core.split(bytes, bad, 'each', 'doc.pdf'), /Empty item/, bad);
  }
  // Explicit whole-document groups and normal ranges still work.
  assert.deepEqual(core.parseRangeGroups('all', 3), [[0, 1, 2]]);
  const parts = await core.split(bytes, '1-2, 4', 'ranges', 'doc.pdf');
  assert.deepEqual(parts.map((p) => p.pages), [[1, 2], [4]]);
});

test('extract: tagged marked content does not garble the text', () => {
  const cases = [
    // Property dictionary strings are not shown text.
    ['BT /F1 12 Tf /Span <</Lang (en-US)>> BDC (Hello) Tj EMC ET', 'Hello'],
    ['/Span <</Lang <656E>>> BDC BT (Hi) Tj ET EMC', 'Hi'],
    ['BT (Before) Tj /Span <</Lang (en)>> BDC (Inside) Tj EMC (After) Tj ET', 'BeforeInsideAfter'],
    // ActualText replaces the enclosed glyphs; it is not added to them.
    ['BT /Span <</ActualText (Hello world)>> BDC (H e l l o) Tj EMC ET', 'Hello world'],
    ['BT /Span <</ActualText <FEFF00480069>>> BDC (xx) Tj EMC ET', 'Hi'],
    ['/Span <</ActualText ()>> BDC BT (decorative) Tj ET EMC BT (Real) Tj ET', 'Real'],
    ['/Span <</ActualText (Outer)>> BDC BT (x) Tj ET '
      + '/Span <</ActualText (Inner)>> BDC BT (y) Tj ET EMC EMC BT (After) Tj ET', 'OuterAfter'],
    ['/Span <</ActualText (Unclosed)>> BDC BT (x) Tj ET', 'Unclosed'],
    // Alt text describes a figure; it is not body text.
    ['BT /Span <</Alt (Figure description)>> BDC (Caption) Tj EMC ET', 'Caption'],
    // Artifacts are page furniture, not document text.
    ['/Artifact <</Type /Pagination>> BDC BT (Page 1 header) Tj ET EMC BT (Body) Tj ET', 'Body'],
    ['/Artifact BMC BT (hidden) Tj ET EMC BT (Shown) Tj ET', 'Shown'],
    ['/Artifact BMC /Span <</ActualText (also hidden)>> BDC BT (z) Tj ET EMC EMC BT (Shown) Tj ET', 'Shown'],
    // Ordinary tagged structure keeps its text, in order.
    ['/P <</MCID 0>> BDC BT (Real) Tj ET EMC', 'Real'],
    ['/P BMC BT (One) Tj ET EMC /P BMC BT (Two) Tj ET EMC', 'One\nTwo'],
    // Comments, unshown strings and inline-image data are not text.
    ['% comment (garble) Tj\nBT (Real) Tj ET % (more) Tj', 'Real'],
    ['BT (not shown) /F1 12 Tf (Shown) Tj ET', 'Shown'],
    ['q BI /W 2 /H 1 ID (garble) Tj EI Q BT (After) Tj ET', 'After'],
    // Stray EMC does not swallow following text.
    ['BT (A) Tj EMC (B) Tj ET', 'AB'],
  ];
  for (const [content, expected] of cases) {
    assert.equal(core.textFromContentStream(content), expected, content);
  }
});

test('extract: named ActualText properties and Form XObjects are followed', async () => {
  const { PDFName, PDFString } = await import('pdf-lib');
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([300, 300]);
  const form = doc.context.flateStream(
    'BT /F1 12 Tf 50 200 Td (Form Text) Tj ET /Artifact BMC BT (folio) Tj ET EMC',
    {
      Type: PDFName.of('XObject'), Subtype: PDFName.of('Form'),
      BBox: [0, 0, 300, 300], Resources: { Font: { F1: font.ref } },
    },
  );
  const formRef = doc.context.register(form);
  const content = doc.context.flateStream(
    '/Span /P1 BDC BT /F1 12 Tf 50 250 Td (glyphs) Tj ET EMC /Fm1 Do', {},
  );
  page.node.set(PDFName.of('Contents'), doc.context.register(content));
  page.node.set(PDFName.of('Resources'), doc.context.obj({
    Font: { F1: font.ref },
    XObject: { Fm1: formRef },
  }));
  // context.obj() would turn a plain string into a name; ActualText is a
  // text string, so set it as one.
  const properties = doc.context.obj({ P1: {} });
  properties.lookup(PDFName.of('P1')).set(PDFName.of('ActualText'), PDFString.of('Named Actual'));
  page.node.Resources().set(PDFName.of('Properties'), properties);
  const result = await core.extractText(await doc.save());
  assert.equal(result.text, 'Named Actual\nForm Text');

  // A Form XObject that invokes itself must terminate, extracting once.
  const loopDoc = await PDFDocument.create();
  const loopFont = await loopDoc.embedFont(StandardFonts.Helvetica);
  const loopPage = loopDoc.addPage([300, 300]);
  const loopForm = loopDoc.context.flateStream('BT /F1 12 Tf (Loop) Tj ET /Fm1 Do', {
    Type: PDFName.of('XObject'), Subtype: PDFName.of('Form'), BBox: [0, 0, 300, 300],
  });
  const loopRef = loopDoc.context.register(loopForm);
  loopForm.dict.set(PDFName.of('Resources'),
    loopDoc.context.obj({ Font: { F1: loopFont.ref }, XObject: { Fm1: loopRef } }));
  loopPage.node.set(PDFName.of('Contents'),
    loopDoc.context.register(loopDoc.context.flateStream('/Fm1 Do', {})));
  loopPage.node.set(PDFName.of('Resources'), loopDoc.context.obj({ XObject: { Fm1: loopRef } }));
  assert.equal((await core.extractText(await loopDoc.save())).text, 'Loop');
});

/* Build a PDF whose Info dictionary and XMP packet disagree, the way
   real producers leave them; viewers display the XMP values. */
async function makeXmpPdf(packet) {
  const { PDFName } = await import('pdf-lib');
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  doc.addPage([300, 300]).drawText('Body text', { x: 50, y: 250, size: 12, font });
  doc.setTitle('Info Title');
  doc.setAuthor('Info Author');
  if (packet != null) {
    const stream = doc.context.flateStream(packet, {
      Type: PDFName.of('Metadata'), Subtype: PDFName.of('XML'),
    });
    doc.catalog.set(PDFName.of('Metadata'), doc.context.register(stream));
  }
  return doc.save({ useObjectStreams: false });
}

async function xmpPacketOf(bytes) {
  const { PDFName } = await import('pdf-lib');
  const doc = await PDFDocument.load(bytes);
  const stream = doc.catalog.lookup(PDFName.of('Metadata'));
  if (!stream) return null;
  try { return zlib.inflateSync(stream.getContents()).toString('utf8'); }
  catch { return Buffer.from(stream.getContents()).toString('utf8'); }
}

/* Every decoded stream in the file, so stale values hiding in an
   orphaned object are caught too. */
async function allStreamText(bytes) {
  const doc = await PDFDocument.load(bytes);
  let text = Buffer.from(bytes).toString('latin1');
  for (const [, object] of doc.context.enumerateIndirectObjects()) {
    if (object && typeof object.getContents === 'function') {
      try { text += `\n${zlib.inflateSync(object.getContents()).toString('latin1')}`; } catch { /* not flate */ }
    }
  }
  return text;
}

const XMP_PACKET = '<x:xmpmeta xmlns:x="adobe:ns:meta/">'
  + '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
  + '<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" '
  + 'xmlns:pdf="http://ns.adobe.com/pdf/1.3/" xmlns:xmp="http://ns.adobe.com/xap/1.0/">'
  + '<dc:title><rdf:Alt><rdf:li xml:lang="x-default">XMP Old Title</rdf:li></rdf:Alt></dc:title>'
  + '<dc:creator><rdf:Seq><rdf:li>XMP Old Author</rdf:li></rdf:Seq></dc:creator>'
  + '<dc:description><rdf:Alt><rdf:li xml:lang="x-default">XMP Subject</rdf:li></rdf:Alt></dc:description>'
  + '<pdf:Keywords>old, keys</pdf:Keywords>'
  + '<xmp:CreatorTool>OldTool</xmp:CreatorTool><pdf:Producer>OldProducer</pdf:Producer>'
  + '</rdf:Description>'
  + '<rdf:Description rdf:about="" xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/">'
  + '<pdfaid:part>3</pdfaid:part></rdf:Description>'
  + '</rdf:RDF></x:xmpmeta>';

test('metadata: XMP values are shown and edits update the XMP packet', async () => {
  const bytes = await makeXmpPdf(XMP_PACKET);
  const shown = (await core.inspect(bytes)).metadata;
  assert.equal(shown.title, 'XMP Old Title', 'viewers show XMP, so inspect must too');
  assert.equal(shown.author, 'XMP Old Author');
  assert.equal(shown.subject, 'XMP Subject');
  assert.equal(shown.keywords, 'old, keys');
  assert.equal(shown.creator, 'OldTool');
  assert.equal(shown.producer, 'OldProducer');

  const edited = await core.setMetadata(bytes, {
    title: 'New Title', author: 'New Author', subject: 'New Subject',
    keywords: 'new, keys', creator: 'NewTool',
  });
  const packet = await xmpPacketOf(edited.bytes);
  assert.match(packet, /New Title/);
  assert.match(packet, /New Author/);
  assert.match(packet, /New Subject/);
  assert.match(packet, /<pdf:Keywords>new, keys<\/pdf:Keywords>/);
  assert.match(packet, /<dc:subject><rdf:Bag><rdf:li>new<\/rdf:li><rdf:li>keys<\/rdf:li>/);
  assert.match(packet, /<xmp:CreatorTool>NewTool<\/xmp:CreatorTool>/);
  assert.match(packet, /<pdf:Producer>ARJO PDF<\/pdf:Producer>/);
  assert.match(packet, /<xmp:ModifyDate>/);
  assert.match(packet, /pdfaid:part>3</, 'unrelated XMP properties survive');
  assert.doesNotMatch(await allStreamText(edited.bytes), /XMP Old Title|XMP Old Author|OldProducer/,
    'no stale copy of the old values anywhere in the file');
  const after = (await core.inspect(edited.bytes)).metadata;
  assert.equal(after.title, 'New Title');
  assert.equal(after.author, 'New Author');
  assert.equal(after.keywords, 'new, keys');
  // Original untouched.
  assert.equal((await core.inspect(bytes)).metadata.title, 'XMP Old Title');
});

test('metadata: title-only edit preserves other XMP fields; clearing removes them', async () => {
  const packet = '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
    + '<rdf:Description rdf:about="" xmlns:d="http://purl.org/dc/elements/1.1/">'
    + '<d:title><rdf:Alt><rdf:li xml:lang="fr">Titre</rdf:li>'
    + '<rdf:li xml:lang="x-default">Default Title</rdf:li></rdf:Alt></d:title>'
    + '<d:creator><rdf:Seq><rdf:li>Author One</rdf:li><rdf:li>Author Two</rdf:li></rdf:Seq></d:creator>'
    + '</rdf:Description></rdf:RDF>';
  const bytes = await makeXmpPdf(packet);
  assert.equal((await core.inspect(bytes)).metadata.title, 'Default Title');
  assert.equal((await core.inspect(bytes)).metadata.author, 'Author One, Author Two');

  const edited = await core.setMetadata(bytes, { title: 'Only Title <Changed> & Co' });
  const updated = await xmpPacketOf(edited.bytes);
  assert.match(updated, /Only Title &lt;Changed&gt; &amp; Co/, 'XML-escaped in the packet');
  assert.match(updated, /<d:creator><rdf:Seq><rdf:li>Author One<\/rdf:li><rdf:li>Author Two<\/rdf:li>/,
    'multi-author list is not collapsed by an unrelated edit');
  assert.equal((await core.inspect(edited.bytes)).metadata.title, 'Only Title <Changed> & Co');
  assert.equal((await core.inspect(edited.bytes)).metadata.author, 'Author One, Author Two');

  const cleared = await core.setMetadata(bytes, {
    title: '', author: '', subject: '', keywords: '', creator: '',
  });
  const clearedInfo = (await core.inspect(cleared.bytes)).metadata;
  assert.equal(clearedInfo.title, '');
  assert.equal(clearedInfo.author, '');
  assert.doesNotMatch(await allStreamText(cleared.bytes), /Default Title|Author One/);
});

test('metadata: attribute-form XMP and corrupt XMP are handled honestly', async () => {
  const attrPacket = '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
    + '<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" '
    + 'dc:title="Attr Title"/></rdf:RDF>';
  const attrBytes = await makeXmpPdf(attrPacket);
  assert.equal((await core.inspect(attrBytes)).metadata.title, 'Attr Title');
  const attrEdited = await core.setMetadata(attrBytes, { title: 'Element Title' });
  assert.equal((await core.inspect(attrEdited.bytes)).metadata.title, 'Element Title');
  assert.doesNotMatch(await xmpPacketOf(attrEdited.bytes), /Attr Title/);

  // An unreadable packet must not keep overriding the edited values.
  const corruptBytes = await makeXmpPdf('not xml at all (Old Secret)');
  assert.equal((await core.inspect(corruptBytes)).metadata.title, 'Info Title');
  const corruptEdited = await core.setMetadata(corruptBytes, { title: 'Fresh Title' });
  assert.equal(await xmpPacketOf(corruptEdited.bytes), null, 'unreadable packet removed');
  assert.equal((await core.inspect(corruptEdited.bytes)).metadata.title, 'Fresh Title');
  assert.doesNotMatch(await allStreamText(corruptEdited.bytes), /Old Secret/);
});

test('compress strip removes XMP; other edits keep XMP dates in sync', async () => {
  const bytes = await makeXmpPdf(XMP_PACKET);
  const stripped = await core.compress(bytes, { removeMetadata: true });
  assert.equal(await xmpPacketOf(stripped.bytes), null, 'XMP packet stripped with the Info fields');
  const strippedInfo = (await core.inspect(stripped.bytes)).metadata;
  assert.equal(strippedInfo.title, '');
  assert.equal(strippedInfo.author, '');
  assert.doesNotMatch(await allStreamText(stripped.bytes), /XMP Old Title|XMP Old Author/,
    'stripped values do not remain in an orphaned stream');

  const rotated = await core.rotate(bytes, '1', 90);
  const rotatedPacket = await xmpPacketOf(rotated.bytes);
  assert.match(rotatedPacket, /XMP Old Title/, 'descriptive XMP survives a rotate');
  assert.match(rotatedPacket, /<xmp:ModifyDate>/, 'modification date synced into XMP');
  assert.equal((await core.inspect(rotated.bytes)).metadata.title, 'XMP Old Title');
});

/* ---------- fresh3 regressions: XMP multi-Description, multi-filter
   inflate bound, split duplicate names, save-text cap ---------- */

/* Minimal XML well-formedness + namespace-scope checker: every prefix
   used by an element or attribute must be bound in scope, tags must
   nest, and attribute values may contain ">". This is the property
   the old packet-wide regex editing violated. */
function assertWellFormedXmp(packet) {
  const stack = [];
  let i = 0;
  const boundInScope = (prefix) => prefix === 'xml'
    || stack.some((frame) => frame.bindings[prefix]);
  while (i < packet.length) {
    const lt = packet.indexOf('<', i);
    if (lt < 0) break;
    if (packet.startsWith('<!--', lt)) {
      const end = packet.indexOf('-->', lt);
      assert.ok(end > lt, 'unterminated comment');
      i = end + 3;
      continue;
    }
    if (packet.startsWith('<?', lt)) {
      const end = packet.indexOf('?>', lt);
      assert.ok(end > lt, 'unterminated processing instruction');
      i = end + 2;
      continue;
    }
    if (packet.startsWith('<![CDATA[', lt)) {
      const end = packet.indexOf(']]>', lt);
      assert.ok(end > lt, 'unterminated CDATA section');
      i = end + 3;
      continue;
    }
    let j = lt + 1;
    let quote = null;
    while (j < packet.length) {
      const ch = packet[j];
      if (quote) { if (ch === quote) quote = null; }
      else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '>') break;
      j += 1;
    }
    assert.ok(j < packet.length, `unterminated tag at ${lt}: ${packet.slice(lt, lt + 60)}`);
    const tag = packet.slice(lt + 1, j);
    i = j + 1;
    if (tag.startsWith('/')) {
      const name = tag.slice(1).trim();
      const frame = stack.pop();
      assert.ok(frame && frame.name === name,
        `mismatched close </${name}> (open: ${frame && frame.name}) in ${packet}`);
      continue;
    }
    const selfClosing = /\/\s*$/.test(tag);
    const nameMatch = tag.match(/^([\w:.-]+)/);
    assert.ok(nameMatch, `bad tag <${tag}>`);
    const name = nameMatch[1];
    const bindings = {};
    for (const m of tag.matchAll(/xmlns:([\w.-]+)\s*=\s*"([^"]*)"|xmlns:([\w.-]+)\s*=\s*'([^']*)'/g)) {
      bindings[m[1] || m[3]] = m[2] || m[4];
    }
    const frame = { name, bindings };
    stack.push(frame);
    const colon = name.indexOf(':');
    if (colon > 0) {
      assert.ok(boundInScope(name.slice(0, colon)),
        `unbound element prefix in <${name}> in ${packet}`);
    }
    for (const m of tag.matchAll(/\s([\w:.-]+)\s*=\s*"[^"]*"|\s([\w:.-]+)\s*=\s*'[^']*'/g)) {
      const attr = m[1] || m[2];
      const attrColon = attr.indexOf(':');
      if (attrColon > 0 && !attr.startsWith('xmlns:')) {
        assert.ok(boundInScope(attr.slice(0, attrColon)),
          `unbound attribute prefix ${attr} in ${packet}`);
      }
    }
    // Duplicate attributes are malformed XML.
    const attrNames = [...tag.matchAll(/\s([\w:.-]+)\s*=/g)].map((m) => m[1]);
    assert.equal(new Set(attrNames).size, attrNames.length,
      `duplicate attribute in <${tag}>`);
    if (selfClosing) stack.pop();
  }
  assert.equal(stack.length, 0, `unclosed elements: ${stack.map((f) => f.name)}`);
}

test('metadata: duplicate XMP properties across Descriptions are all replaced', async () => {
  const packet = '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
    + '<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/">'
    + '<dc:title><rdf:Alt><rdf:li>Old One</rdf:li></rdf:Alt></dc:title></rdf:Description>'
    + '<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" '
    + 'dc:title="Old Attr">'
    + '<dc:title><rdf:Alt><rdf:li>Old Two</rdf:li></rdf:Alt></dc:title></rdf:Description>'
    + '<rdf:Description rdf:about="" xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/">'
    + '<pdfaid:part>3</pdfaid:part></rdf:Description></rdf:RDF>';
  const bytes = await makeXmpPdf(packet);
  const edited = await core.setMetadata(bytes, { title: 'New Title' });
  const updated = await xmpPacketOf(edited.bytes);
  assertWellFormedXmp(updated);
  assert.doesNotMatch(updated, /Old One|Old Two|Old Attr/,
    'no stale duplicate copy survives in any Description');
  assert.equal((updated.match(/New Title/g) || []).length, 1,
    'exactly one copy of the new title');
  assert.match(updated, /pdfaid:part>3</, 'unrelated Description survives');
  assert.equal((await core.inspect(edited.bytes)).metadata.title, 'New Title');

  const cleared = await core.setMetadata(bytes, { title: '' });
  const clearedPacket = await xmpPacketOf(cleared.bytes);
  assertWellFormedXmp(clearedPacket);
  assert.doesNotMatch(clearedPacket, /Old One|Old Two|Old Attr|dc:title/,
    'clearing removes every copy');
  assert.equal((await core.inspect(cleared.bytes)).metadata.title, '');
});

test('metadata: XMP insertion declares prefixes bound only on a sibling', async () => {
  // dc is bound only inside the first (non-document) Description; the
  // document Description has no dc binding. Inserting dc:creator there
  // without declaring it produced malformed, unbound-prefix XML.
  const packet = '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
    + '<rdf:Description rdf:about="urn:other" xmlns:dc="http://purl.org/dc/elements/1.1/">'
    + '<dc:title><rdf:Alt><rdf:li>Other Title</rdf:li></rdf:Alt></dc:title></rdf:Description>'
    + '<rdf:Description rdf:about=""></rdf:Description></rdf:RDF>';
  const bytes = await makeXmpPdf(packet);
  const edited = await core.setMetadata(bytes, { author: 'New Author' });
  const updated = await xmpPacketOf(edited.bytes);
  assertWellFormedXmp(updated);
  assert.match(updated, /New Author/);
  assert.equal((await core.inspect(edited.bytes)).metadata.author, 'New Author');
});

test('metadata: ">" inside XMP attribute values does not corrupt the packet', async () => {
  for (const packet of [
    // Self-closing Description: the old code lost the whole packet.
    '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
      + '<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" '
      + 'dc:title="a > b"/></rdf:RDF>',
    // Non-self-closing: declarations used to land inside the attribute.
    '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
      + '<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" '
      + 'dc:description="x > y">'
      + '<dc:title><rdf:Alt><rdf:li>Kept Title</rdf:li></rdf:Alt></dc:title>'
      + '</rdf:Description>'
      + '<rdf:Description rdf:about="urn:z" xmlns:dc="http://purl.org/dc/elements/1.1/">'
      + '<dc:title>Other</dc:title></rdf:Description></rdf:RDF>',
  ]) {
    const bytes = await makeXmpPdf(packet);
    const edited = await core.setMetadata(bytes, { author: 'Auth Or' });
    const updated = await xmpPacketOf(edited.bytes);
    assert.ok(updated, 'packet is not discarded');
    assertWellFormedXmp(updated);
    assert.match(updated, /Auth Or/);
    assert.equal((await core.inspect(edited.bytes)).metadata.author, 'Auth Or');
  }
});

test('metadata: shadowed XMP prefix is left alone, new value uses a fresh prefix', async () => {
  // In the document Description, dc is bound to a different namespace,
  // so its dc:title is not the Dublin Core title and must survive; the
  // edited title needs a prefix that means dc in that scope.
  const packet = '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
    + '<rdf:Description rdf:about="" xmlns:dc="http://example.invalid/other/">'
    + '<dc:title>Unrelated Value</dc:title></rdf:Description></rdf:RDF>';
  const bytes = await makeXmpPdf(packet);
  const edited = await core.setMetadata(bytes, { title: 'Real Title' });
  const updated = await xmpPacketOf(edited.bytes);
  assertWellFormedXmp(updated);
  assert.match(updated, /Unrelated Value/, 'other-namespace property survives');
  assert.equal((await core.inspect(edited.bytes)).metadata.title, 'Real Title');
});

test('metadata: document Description wins when reading XMP', async () => {
  const packet = '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
    + '<rdf:Description rdf:about="urn:other" xmlns:dc="http://purl.org/dc/elements/1.1/">'
    + '<dc:title><rdf:Alt><rdf:li>Other Title</rdf:li></rdf:Alt></dc:title></rdf:Description>'
    + '<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/">'
    + '<dc:title><rdf:Alt><rdf:li>Document Title</rdf:li></rdf:Alt></dc:title>'
    + '</rdf:Description></rdf:RDF>';
  const bytes = await makeXmpPdf(packet);
  assert.equal((await core.inspect(bytes)).metadata.title, 'Document Title');
});

test('split: duplicate and colliding ranges get unique file names', async () => {
  const bytes = await fivePages();
  const parts = await core.split(bytes, '1-2,1-2,1,1,1-3,1-3', 'ranges', 'doc.pdf');
  const names = parts.map((p) => p.name);
  assert.equal(new Set(names).size, names.length, `unique names: ${names}`);
  assert.deepEqual(names, [
    'doc-pages-1-2.pdf',
    'doc-pages-1-2-2.pdf',
    'doc-page-1.pdf',
    'doc-page-1-2.pdf',
    'doc-pages-1-3.pdf',
    'doc-pages-1-3-2.pdf',
  ]);
  assert.deepEqual(parts.map((p) => p.pages),
    [[1, 2], [1, 2], [1], [1], [1, 2, 3], [1, 2, 3]]);
  for (const part of parts) {
    assert.equal((await core.inspect(part.bytes)).pageCount, part.pageCount);
  }
  const each = await core.split(bytes, '2,2,2', 'each', 'doc.pdf');
  assert.deepEqual(each.map((p) => p.name), ['doc-page-2.pdf']);
});

/* Build a one-page PDF whose content stream carries raw bytes with an
   explicit filter chain, the way other producers write them. */
async function makeContentPdf(raw, filters, decodeParms) {
  const { PDFName } = await import('pdf-lib');
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([300, 300]);
  const dict = { Filter: filters.map((f) => PDFName.of(f)) };
  if (decodeParms) dict.DecodeParms = decodeParms;
  const stream = doc.context.stream(raw, dict);
  page.node.set(PDFName.of('Contents'), doc.context.register(stream));
  page.node.set(PDFName.of('Resources'), doc.context.obj({ Font: { F1: font.ref } }));
  return doc.save({ useObjectStreams: false });
}

function ascii85Encode(buf) {
  let out = '<~';
  for (let i = 0; i < buf.length; i += 4) {
    const chunk = buf.subarray(i, i + 4);
    let value = 0;
    for (let j = 0; j < 4; j += 1) value = value * 256 + (chunk[j] || 0);
    let encoded = '';
    for (let j = 0; j < 5; j += 1) {
      encoded = String.fromCharCode(33 + (value % 85)) + encoded;
      value = Math.floor(value / 85);
    }
    out += encoded.slice(0, chunk.length + 1);
  }
  return `${out}~>`;
}

function runLengthEncode(buf) {
  const out = [];
  for (let i = 0; i < buf.length; i += 128) {
    const chunk = buf.subarray(i, i + 128);
    out.push(chunk.length - 1, ...chunk);
  }
  out.push(128);
  return Buffer.from(out);
}

/* Literal-only PDF LZW stream (clear, literal codes, end), plus a
   KwKwK case; all codes stay 9-bit at this length. */
function lzwLiteralEncode(bytes) {
  const codes = [256, ...bytes, 257];
  let bits = '';
  for (const code of codes) bits += code.toString(2).padStart(9, '0');
  while (bits.length % 8) bits += '0';
  const out = [];
  for (let i = 0; i < bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(out);
}

test('extract: multi-filter content streams decode through every layer', async () => {
  const content = 'BT /F1 12 Tf (Multi Filter Text) Tj ET';
  const flated = zlib.deflateSync(content);
  const cases = [
    [['FlateDecode', 'FlateDecode'], zlib.deflateSync(flated)],
    [['Fl', 'Fl'], zlib.deflateSync(flated)],
    [['ASCII85Decode', 'FlateDecode'], Buffer.from(ascii85Encode(flated))],
    [['ASCIIHexDecode', 'FlateDecode'], Buffer.from(`${flated.toString('hex')}>`)],
    [['RunLengthDecode', 'FlateDecode'], runLengthEncode(flated)],
    [['FlateDecode', 'ASCII85Decode'],
      zlib.deflateSync(Buffer.from(ascii85Encode(Buffer.from(content))))],
    [['LZWDecode'], lzwLiteralEncode(Buffer.from(content))],
    [['FlateDecode', 'LZWDecode'], zlib.deflateSync(lzwLiteralEncode(Buffer.from(content)))],
    [['ASCII85Decode'], Buffer.from(ascii85Encode(Buffer.from(content)))],
    [['RunLengthDecode'], runLengthEncode(Buffer.from(content))],
  ];
  for (const [filters, raw] of cases) {
    const bytes = await makeContentPdf(raw, filters);
    const result = await core.extractText(bytes);
    assert.equal(result.text, 'Multi Filter Text', filters.join(' + '));
  }
  // KwKwK: clear, 'A', code 258 (="AA"), end -> "AAA".
  const kwkwk = (() => {
    let bits = '';
    for (const code of [256, 65, 258, 257]) bits += code.toString(2).padStart(9, '0');
    while (bits.length % 8) bits += '0';
    const out = [];
    for (let i = 0; i < bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2));
    return Buffer.from(out);
  })();
  const kwBytes = await makeContentPdf(kwkwk, ['LZWDecode']);
  // Raw "AAA" is not a text operator, so extraction is empty but must
  // not fail; wrap it as shown text instead via a literal stream.
  assert.equal((await core.extractText(kwBytes)).text, '');
});

test('extract: predictor rows and unknown filters are handled honestly', async () => {
  const content = Buffer.from('BT /F1 12 Tf (Predictor Text) Tj ET   ');
  const columns = 16;
  const rows = [];
  for (let i = 0; i < content.length; i += columns) {
    const row = Buffer.alloc(columns, 0x20);
    content.copy(row, 0, i, Math.min(content.length, i + columns));
    // PNG Sub filter (1): store each byte minus the byte to its left.
    const encoded = Buffer.from(row);
    for (let k = columns - 1; k >= 1; k -= 1) {
      encoded[k] = (row[k] - row[k - 1]) & 0xff;
    }
    rows.push(Buffer.from([1]), encoded);
  }
  const bytes = await makeContentPdf(
    zlib.deflateSync(Buffer.concat(rows)), ['FlateDecode'],
    { Predictor: 12, Columns: columns });
  assert.equal((await core.extractText(bytes)).text, 'Predictor Text');

  const unknown = await makeContentPdf(Buffer.from('not really jpeg'), ['DCTDecode']);
  await assert.rejects(core.extractText(unknown), /could not be decoded/,
    'unsupported filter fails loudly instead of extracting garble');
});

test('extract: multi-filter inflate bomb is bounded, not expanded', async () => {
  // ~65 MB of content behind two Flate layers: the file itself is a
  // few hundred KB. Decoding must stop at the 64 MB cap and fail
  // loudly, for content streams and for XMP packets alike.
  const inner = zlib.deflateSync(Buffer.alloc(65 * 1024 * 1024, 0x41));
  const bomb = zlib.deflateSync(inner);
  assert.ok(bomb.length < 1024 * 1024, `bomb fixture stays small: ${bomb.length}`);
  const bytes = await makeContentPdf(bomb, ['FlateDecode', 'FlateDecode']);
  await assert.rejects(core.extractText(bytes), /could not be decoded/);

  const { PDFName } = await import('pdf-lib');
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  doc.addPage([300, 300]).drawText('Body', { x: 50, y: 250, size: 12, font });
  doc.setTitle('Info Title');
  const xmpBomb = zlib.deflateSync(zlib.deflateSync(
    Buffer.alloc(11 * 1024 * 1024, 0x42)));
  const stream = doc.context.stream(xmpBomb, {
    Type: PDFName.of('Metadata'), Subtype: PDFName.of('XML'),
    Filter: [PDFName.of('FlateDecode'), PDFName.of('FlateDecode')],
  });
  doc.catalog.set(PDFName.of('Metadata'), doc.context.register(stream));
  const xmpBytes = await doc.save({ useObjectStreams: false });
  assert.equal((await core.inspect(xmpBytes)).metadata.title, 'Info Title',
    'over-cap XMP packet is not expanded; Info values stand');
  const edited = await core.setMetadata(xmpBytes, { title: 'Fresh Title' });
  assert.equal(await xmpPacketOf(edited.bytes), null,
    'unreadable over-cap packet removed on edit');
  assert.equal((await core.inspect(edited.bytes)).metadata.title, 'Fresh Title');
});

test('extracted-text cap is shared with the save path', () => {
  assert.equal(core.MAX_EXTRACTED_CHARS, 50 * 1024 * 1024);
});

test('extract: LZW dictionary growth across code-length boundaries', async () => {
  // Encoder mirroring the PDF LZW rules (EarlyChange=1): code length
  // grows 9 -> 10 -> 11 bits as the dictionary fills.
  const encode = (bytes) => {
    const dict = new Map();
    let next = 258;
    const codes = [256];
    let w = [bytes[0]];
    for (let i = 1; i < bytes.length; i += 1) {
      const wk = [...w, bytes[i]];
      if (dict.has(wk.join(','))) { w = wk; continue; }
      codes.push(w.length === 1 ? w[0] : dict.get(w.join(',')));
      if (next < 4096) { dict.set(wk.join(','), next); next += 1; }
      w = [bytes[i]];
    }
    codes.push(w.length === 1 ? w[0] : dict.get(w.join(',')));
    codes.push(257);
    let bits = '';
    let decoderNext = 258;
    let decoderLength = 9;
    let first = true;
    for (const code of codes) {
      bits += code.toString(2).padStart(decoderLength, '0');
      if (code === 256) { decoderNext = 258; decoderLength = 9; first = true; continue; }
      if (code === 257) break;
      if (!first && decoderNext < 4096) {
        decoderNext += 1;
        if (decoderNext + 1 === (1 << decoderLength) && decoderLength < 12) {
          decoderLength += 1;
        }
      }
      first = false;
    }
    while (bits.length % 8) bits += '0';
    const out = [];
    for (let i = 0; i < bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2));
    return Buffer.from(out);
  };
  const longText = 'LZW boundary text '.repeat(120).trim();
  const content = `BT /F1 12 Tf (${longText}) Tj ET`;
  const bytes = await makeContentPdf(encode(Buffer.from(content)), ['LZWDecode']);
  assert.equal((await core.extractText(bytes)).text, longText);
});

test('metadata: no-Description, self-closing RDF and alternate prefixes', async () => {
  for (const packet of [
    '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"></rdf:RDF>',
    '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"/>',
    '<r:RDF xmlns:r="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
      + '<r:Description r:about="" xmlns:d="http://purl.org/dc/elements/1.1/">'
      + '<d:title><r:Alt><r:li>Alt Title</r:li></r:Alt></d:title>'
      + '</r:Description></r:RDF>',
  ]) {
    const bytes = await makeXmpPdf(packet);
    const edited = await core.setMetadata(bytes, { title: 'Edited', author: 'Me' });
    const updated = await xmpPacketOf(edited.bytes);
    assertWellFormedXmp(updated);
    const info = (await core.inspect(edited.bytes)).metadata;
    assert.equal(info.title, 'Edited');
    assert.equal(info.author, 'Me');
  }
});

/* ---------- fresh4 regressions: nested Description, XMP scoping,
   aggregate memory guard ---------- */

test('metadata: nested rdf:Description does not truncate or leak into document metadata', async () => {
  const packet = '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
    + '<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" '
    + 'xmlns:ex="http://example.invalid/ex/">'
    + '<ex:related><rdf:Description rdf:about="urn:related">'
    + '<dc:title>Related Title</dc:title></rdf:Description></ex:related>'
    + '<dc:title><rdf:Alt><rdf:li>Document Title</rdf:li></rdf:Alt></dc:title>'
    + '<dc:creator><rdf:Seq><rdf:li>After Nested</rdf:li></rdf:Seq></dc:creator>'
    + '</rdf:Description></rdf:RDF>';
  const bytes = await makeXmpPdf(packet);
  const shown = (await core.inspect(bytes)).metadata;
  assert.equal(shown.title, 'Document Title', 'nested resource title is not the document title');
  assert.equal(shown.author, 'After Nested', 'properties after the nested Description are read');
  const edited = await core.setMetadata(bytes, { title: 'Edited Title' });
  const updated = await xmpPacketOf(edited.bytes);
  assertWellFormedXmp(updated);
  assert.match(updated, /Related Title/, 'nested resource survives a document edit untouched');
  assert.doesNotMatch(updated, /Document Title/);
  assert.equal((await core.inspect(edited.bytes)).metadata.title, 'Edited Title');
  assert.equal((await core.inspect(edited.bytes)).metadata.author, 'After Nested');
});

test('metadata: XMP property scoping honors local declarations and shadowing', async () => {
  // dc declared on the property element itself; rdf declared on the
  // container; a same-spelled property locally shadowed to another
  // namespace is unrelated and must survive.
  const packet = '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
    + '<rdf:Description rdf:about="" xmlns:dc="http://example.invalid/other/">'
    + '<dc:title>Shadowed Value</dc:title>'
    + '<dc:title xmlns:dc="http://purl.org/dc/elements/1.1/">'
    + '<r:Alt xmlns:r="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
    + '<r:li xml:lang="x-default">Local Title</r:li></r:Alt></dc:title>'
    + '</rdf:Description></rdf:RDF>';
  const bytes = await makeXmpPdf(packet);
  assert.equal((await core.inspect(bytes)).metadata.title, 'Local Title');
  const edited = await core.setMetadata(bytes, { title: 'New Local' });
  const updated = await xmpPacketOf(edited.bytes);
  assertWellFormedXmp(updated);
  assert.match(updated, /Shadowed Value/, 'shadowed other-namespace property survives');
  assert.doesNotMatch(updated, /Local Title/);
  assert.equal((await core.inspect(edited.bytes)).metadata.title, 'New Local');
});

test('merge: aggregate size guard rejects before loading', async () => {
  assert.equal(core.MAX_TOTAL_BYTES, 512 * 1024 * 1024);
  const fake = (mb) => ({ name: 'big.pdf', bytes: { length: mb * 1024 * 1024 } });
  await assert.rejects(core.merge([fake(300), fake(300)]), /combined limit/);
});

/* ---------- fresh5 regressions: rdf:about scoping, malformed XMP
   validation, quadratic XMP performance ---------- */

const FRESH5_RDF = '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" '
  + 'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:ex="http://example.invalid/ex/">';

test('metadata: only rdf:about="" is read, stripped or inserted into', async () => {
  // A packet describing only another resource: its title/author are
  // not the document's, so inspect falls back to Info, and an edit
  // adds a document Description instead of writing into the other
  // resource's Description (which stays byte-for-byte intact).
  const other = '<rdf:Description rdf:about="urn:other" dc:title="Other Attr Title">'
    + '<dc:title><rdf:Alt><rdf:li>Other Title</rdf:li></rdf:Alt></dc:title>'
    + '<dc:creator><rdf:Seq><rdf:li>Other Author</rdf:li></rdf:Seq></dc:creator>'
    + '</rdf:Description>';
  const bytes = await makeXmpPdf(`${FRESH5_RDF}${other}</rdf:RDF>`);
  const shown = (await core.inspect(bytes)).metadata;
  assert.equal(shown.title, 'Info Title', 'other resource title is not a fallback');
  assert.equal(shown.author, 'Info Author', 'other resource author is not a fallback');
  const edited = await core.setMetadata(bytes, { title: 'Document Title', author: 'Document Author' });
  const updated = await xmpPacketOf(edited.bytes);
  assertWellFormedXmp(updated);
  assert.ok(updated.includes(other), 'other Description untouched byte-for-byte');
  assert.match(updated, /<rdf:Description rdf:about=""/, 'a document Description was added');
  const after = (await core.inspect(edited.bytes)).metadata;
  assert.equal(after.title, 'Document Title');
  assert.equal(after.author, 'Document Author');

  // Clearing a field that only another resource carries must not
  // strip that resource; the cleared document field reads empty.
  const cleared = await core.setMetadata(bytes, { title: '' });
  const clearedPacket = await xmpPacketOf(cleared.bytes);
  assertWellFormedXmp(clearedPacket);
  assert.ok(clearedPacket.includes(other), 'clearing does not strip other resources');
  assert.equal((await core.inspect(cleared.bytes)).metadata.title, '');
});

test('metadata: about variants and non-Description placements are not the document', async () => {
  const segments = [
    '<rdf:Description><dc:title>No About</dc:title></rdf:Description>',
    '<rdf:Description rdf:about="urn:x"><dc:title>Urn About</dc:title></rdf:Description>',
    '<rdf:Description rdf:about="#"><dc:title>Hash About</dc:title></rdf:Description>',
    '<rdf:Description rdf:about=" "><dc:title>Space About</dc:title></rdf:Description>',
    '<rdf:Description rdf:about="&#32;"><dc:title>Entity Space</dc:title></rdf:Description>',
    '<rdf:Description about=""><dc:title>Unprefixed About</dc:title></rdf:Description>',
    '<rdf:Description ex:about=""><dc:title>Wrong Ns About</dc:title></rdf:Description>',
    '<ex:Description rdf:about=""><dc:title>Wrong Ns Element</dc:title></ex:Description>',
    '<ex:wrapper><rdf:Description rdf:about=""><dc:title>Wrapped</dc:title>'
      + '</rdf:Description></ex:wrapper>',
    '<dc:title>Direct Under Rdf</dc:title>',
  ];
  const bytes = await makeXmpPdf(`${FRESH5_RDF}${segments.join('')}</rdf:RDF>`);
  assert.equal((await core.inspect(bytes)).metadata.title, 'Info Title',
    'none of these placements describes the document');
  const edited = await core.setMetadata(bytes, { title: 'Real Document Title' });
  const updated = await xmpPacketOf(edited.bytes);
  assertWellFormedXmp(updated);
  for (const segment of segments) {
    assert.ok(updated.includes(segment), `segment preserved untouched: ${segment.slice(0, 60)}`);
  }
  assert.equal((await core.inspect(edited.bytes)).metadata.title, 'Real Document Title');
});

test('metadata: document field missing means Info, not another resource; strip is document-only', async () => {
  const other = '<rdf:Description rdf:about="urn:other">'
    + '<dc:title>Other Title</dc:title>'
    + '<dc:creator><rdf:Seq><rdf:li>Other Author</rdf:li></rdf:Seq></dc:creator>'
    + '</rdf:Description>';
  const packet = `${FRESH5_RDF}${other}`
    + '<rdf:Description rdf:about=""><dc:title>Document Title</dc:title></rdf:Description>'
    + '<rdf:Description rdf:about="" dc:title="Document Attr Title">'
    + '<dc:title>Second Document Title</dc:title></rdf:Description></rdf:RDF>';
  const bytes = await makeXmpPdf(packet);
  const shown = (await core.inspect(bytes)).metadata;
  assert.equal(shown.title, 'Document Title');
  assert.equal(shown.author, 'Info Author',
    'author missing from document Descriptions falls back to Info, not urn:other');
  const cleared = await core.setMetadata(bytes, { title: '' });
  const clearedPacket = await xmpPacketOf(cleared.bytes);
  assertWellFormedXmp(clearedPacket);
  assert.ok(clearedPacket.includes(other), 'other resource survives a document clear');
  assert.doesNotMatch(clearedPacket, /Document Title|Document Attr Title|Second Document Title/,
    'every document copy (element and attribute form) is stripped');
  assert.equal((await core.inspect(cleared.bytes)).metadata.title, '');
});

test('metadata: malformed XMP falls back to Info on inspect and is removed on edit', async () => {
  const docDesc = (inner, attrs = '') => `${FRESH5_RDF}<rdf:Description rdf:about="" ${attrs}>`
    + `${inner}</rdf:Description></rdf:RDF>`;
  const deep = `${FRESH5_RDF}<rdf:Description rdf:about=""><dc:title>Secret</dc:title></rdf:Description>`
    + `<rdf:Description rdf:about="urn:deep">${'<ex:a>'.repeat(300)}x${'</ex:a>'.repeat(300)}`
    + '</rdf:Description></rdf:RDF>';
  const cases = [
    ['mismatched tags', docDesc('<dc:title>Secret</dc:creator>')],
    ['unclosed Description', `${FRESH5_RDF}<rdf:Description rdf:about=""><dc:title>Secret</dc:title></rdf:RDF>`],
    ['stray close tag', `${docDesc('<dc:title>Secret</dc:title>')}</rdf:RDF>`],
    ['unbound element prefix', docDesc('<zz:title>Secret</zz:title>')],
    ['unbound attribute prefix', docDesc('<dc:title>Secret</dc:title>', 'zz:note="x"')],
    ['duplicate attribute', `${FRESH5_RDF}<rdf:Description rdf:about="" rdf:about="">`
      + '<dc:title>Secret</dc:title></rdf:Description></rdf:RDF>'],
    ['duplicate expanded attribute', docDesc('<dc:title>Secret</dc:title>',
      'xmlns:d="http://purl.org/dc/elements/1.1/" dc:title="A" d:title="B"')],
    ['duplicate namespace declaration', docDesc('<dc:title>Secret</dc:title>',
      'xmlns:q="http://example.invalid/a/" xmlns:q="http://example.invalid/b/"')],
    ['unquoted attribute', docDesc('', 'dc:title=Secret')],
    ['attribute without value', docDesc('<dc:title>Secret</dc:title>', 'dc:title')],
    ['attribute value with <', docDesc('', 'dc:title="a < b"')],
    ['unknown entity', docDesc('<dc:title>Secret &bogus; Co</dc:title>')],
    ['bare ampersand', docDesc('<dc:title>Secret & Co</dc:title>')],
    ['entity without semicolon', docDesc('<dc:title>Secret &amp Co</dc:title>')],
    ['bad character reference', docDesc('<dc:title>Secret &#xZZ;</dc:title>')],
    ['null character reference', docDesc('<dc:title>Secret &#0;</dc:title>')],
    ['surrogate character reference', docDesc('<dc:title>Secret &#xD800;</dc:title>')],
    ['out-of-range character reference', docDesc('<dc:title>Secret &#x110000;</dc:title>')],
    ['invalid element name', docDesc('<1dc:title>Secret</1dc:title>')],
    ['double-colon name', docDesc('<dc:title:extra>Secret</dc:title:extra>')],
    ['comment with double hyphen', docDesc('<!-- a -- b --><dc:title>Secret</dc:title>')],
    ['CDATA outside root', `<![CDATA[Secret]]>${docDesc('<dc:title>Secret</dc:title>')}`],
    ['CDATA terminator in text', docDesc('<dc:title>Secret ]]> Co</dc:title>')],
    ['text outside root', `Secret${docDesc('<dc:title>Secret</dc:title>')}`],
    ['second root', `${docDesc('<dc:title>Secret</dc:title>')}${docDesc('<dc:title>Secret</dc:title>')}`],
    ['trailing junk', `${docDesc('<dc:title>Secret</dc:title>')}Secret`],
    ['DOCTYPE entity', `<!DOCTYPE rdf [<!ENTITY x "Secret">]>${docDesc('<dc:title>&x;</dc:title>')}`],
    ['empty prefix binding', docDesc('<dc:title>Secret</dc:title>', 'xmlns:q=""')],
    ['xml prefix rebound', docDesc('<dc:title>Secret</dc:title>',
      'xmlns:xml="http://example.invalid/not-xml"')],
    ['prefix bound to xml namespace', docDesc('<dc:title>Secret</dc:title>',
      'xmlns:q="http://www.w3.org/XML/1998/namespace"')],
    ['xmlns prefix declared', docDesc('<dc:title>Secret</dc:title>',
      'xmlns:xmlns="http://example.invalid/x/"')],
    ['control character', docDesc('<dc:title>Secret\u0001</dc:title>')],
    ['encoding mismatch', `<?xml version="1.0" encoding="ISO-8859-1"?>${docDesc('<dc:title>Secret</dc:title>')}`],
    ['malformed inside other Description', `${FRESH5_RDF}`
      + '<rdf:Description rdf:about=""><dc:title>Secret</dc:title></rdf:Description>'
      + '<rdf:Description rdf:about="urn:other"><dc:title>Other</dc:creator></rdf:Description>'
      + '</rdf:RDF>'],
    ['unbound prefix inside other Description', `${FRESH5_RDF}`
      + '<rdf:Description rdf:about=""><dc:title>Secret</dc:title></rdf:Description>'
      + '<rdf:Description rdf:about="urn:other"><zz:note>x</zz:note></rdf:Description>'
      + '</rdf:RDF>'],
    ['excessive nesting depth', deep],
    ['RDF in wrong namespace',
      '<foo:RDF xmlns:foo="http://example.invalid/foo/" '
      + 'xmlns:dc="http://purl.org/dc/elements/1.1/">'
      + '<foo:Description foo:about=""><dc:title>Secret</dc:title></foo:Description></foo:RDF>'],
  ];
  for (const [name, packet] of cases) {
    const bytes = await makeXmpPdf(packet);
    assert.equal((await core.inspect(bytes)).metadata.title, 'Info Title',
      `${name}: inspect falls back to Info`);
    const edited = await core.setMetadata(bytes, { title: 'Edited Title' });
    assert.equal(await xmpPacketOf(edited.bytes), null,
      `${name}: malformed packet removed on edit`);
    assert.equal((await core.inspect(edited.bytes)).metadata.title, 'Edited Title', name);
    assert.doesNotMatch(await allStreamText(edited.bytes), /Secret/,
      `${name}: no malformed packet copy left in the file`);
  }

  // Invalid UTF-8 bytes are a malformed packet, not replacement text.
  const { PDFName } = await import('pdf-lib');
  const rawDoc = await PDFDocument.create();
  const rawFont = await rawDoc.embedFont(StandardFonts.Helvetica);
  rawDoc.addPage([300, 300]).drawText('Body', { x: 50, y: 250, size: 12, font: rawFont });
  rawDoc.setTitle('Info Title');
  const rawPacket = Buffer.concat([
    Buffer.from(`${FRESH5_RDF}<rdf:Description rdf:about=""><dc:title>Secret `),
    Buffer.from([0xff, 0xfe]),
    Buffer.from('</dc:title></rdf:Description></rdf:RDF>'),
  ]);
  const rawStream = rawDoc.context.flateStream(rawPacket, {
    Type: PDFName.of('Metadata'), Subtype: PDFName.of('XML'),
  });
  rawDoc.catalog.set(PDFName.of('Metadata'), rawDoc.context.register(rawStream));
  const rawBytes = await rawDoc.save({ useObjectStreams: false });
  assert.equal((await core.inspect(rawBytes)).metadata.title, 'Info Title',
    'invalid UTF-8: inspect falls back to Info');
  const rawEdited = await core.setMetadata(rawBytes, { title: 'Edited Title' });
  assert.equal(await xmpPacketOf(rawEdited.bytes), null,
    'invalid UTF-8: packet removed on edit');
});

test('metadata: valid XMP envelopes and encodings are not rejected', async () => {
  const cases = [
    ['xml declaration and xpacket',
      // Raw UTF-8 bytes: the xpacket begin value is a real BOM, which
      // a string fixture would mangle into an invalid byte.
      Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
        + `<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?>`
        + `<x:xmpmeta xmlns:x="adobe:ns:meta/">${FRESH5_RDF}`
        + '<rdf:Description rdf:about=""><dc:title>Packet Title</dc:title></rdf:Description>'
        + `</rdf:RDF></x:xmpmeta><?xpacket end="w"?>`, 'utf8'),
      'Packet Title'],
    ['comments, CDATA and entities',
      `${FRESH5_RDF}<!-- producer note --><rdf:Description rdf:about="">`
      + '<dc:title><![CDATA[Fish & Chips <Deluxe>]]></dc:title>'
      + '</rdf:Description></rdf:RDF>',
      'Fish & Chips <Deluxe>'],
    ['entity and character references',
      `${FRESH5_RDF}<rdf:Description rdf:about="">`
      + '<dc:title>Fish &amp; Chips &#8212; &#x41;</dc:title>'
      + '</rdf:Description></rdf:RDF>',
      'Fish & Chips \u2014 A'],
    ['single-quoted attribute with >',
      `${FRESH5_RDF}<rdf:Description rdf:about='' dc:title='Single > Title'/></rdf:RDF>`,
      'Single > Title'],
    ['default-namespace RDF and Description',
      '<RDF xmlns="http://www.w3.org/1999/02/22-rdf-syntax-ns#" '
      + 'xmlns:dc="http://purl.org/dc/elements/1.1/">'
      + '<Description xmlns:r="http://www.w3.org/1999/02/22-rdf-syntax-ns#" r:about="">'
      + '<dc:title>Default NS Title</dc:title></Description></RDF>',
      'Default NS Title'],
  ];
  for (const [name, packet, title] of cases) {
    const bytes = await makeXmpPdf(packet);
    assert.equal((await core.inspect(bytes)).metadata.title, title, name);
    const edited = await core.setMetadata(bytes, { author: 'Envelope Author' });
    const updated = await xmpPacketOf(edited.bytes);
    assert.ok(updated, `${name}: valid packet is kept on edit`);
    assertWellFormedXmp(updated);
    assert.equal((await core.inspect(edited.bytes)).metadata.title, title, name);
    assert.equal((await core.inspect(edited.bytes)).metadata.author, 'Envelope Author', name);
  }

  // Non-Latin-1 values are written as UTF-8 XMP, not mangled bytes.
  const unicodeBytes = await makeXmpPdf(
    `${FRESH5_RDF}<rdf:Description rdf:about=""><dc:title>Old</dc:title>`
    + '</rdf:Description></rdf:RDF>');
  const unicodeEdited = await core.setMetadata(unicodeBytes, { title: 'Café \u6807\u9898' });
  const unicodePacket = await xmpPacketOf(unicodeEdited.bytes);
  assert.ok(unicodePacket && unicodePacket.includes('Café \u6807\u9898'),
    'unicode title survives in the XMP packet itself');
  assert.equal((await core.inspect(unicodeEdited.bytes)).metadata.title, 'Café \u6807\u9898');
});

test('metadata: large XMP packets edit in linear-ish time', async () => {
  // Many other-resource Descriptions with the document Description
  // last: stripping/inserting must not rebuild the packet per
  // Description (that was quadratic: ~6.5 s at 8000 Descriptions).
  const otherCount = 12000;
  const otherParts = [FRESH5_RDF];
  for (let i = 0; i < otherCount; i += 1) {
    otherParts.push(`<rdf:Description rdf:about="urn:item:${i}">`
      + `<dc:title>Other ${i}</dc:title><ex:v>${i}</ex:v></rdf:Description>`);
  }
  otherParts.push('<rdf:Description rdf:about=""><dc:title>Old Document</dc:title>'
    + '</rdf:Description></rdf:RDF>');
  const otherBytes = await makeXmpPdf(otherParts.join(''));
  let start = performance.now();
  const otherEdited = await core.setMetadata(otherBytes, { title: 'New Document' });
  const otherMs = performance.now() - start;
  const otherPacket = await xmpPacketOf(otherEdited.bytes);
  assert.equal((otherPacket.match(/rdf:about="urn:item:/g) || []).length, otherCount,
    'every other Description preserved');
  assert.equal((await core.inspect(otherEdited.bytes)).metadata.title, 'New Document');
  assert.ok(otherMs < 4000, `12000 other Descriptions edited in ${Math.round(otherMs)} ms`);

  // Many duplicate document Descriptions: every copy stripped in one
  // splice, exactly one new copy inserted.
  const docCount = 8000;
  const docParts = [FRESH5_RDF];
  for (let i = 0; i < docCount; i += 1) {
    docParts.push(`<rdf:Description rdf:about=""><dc:title>Old Doc ${i}</dc:title>`
      + `<ex:v>${i}</ex:v></rdf:Description>`);
  }
  docParts.push('</rdf:RDF>');
  const docBytes = await makeXmpPdf(docParts.join(''));
  start = performance.now();
  const docEdited = await core.setMetadata(docBytes, { title: 'Only New Title' });
  const docMs = performance.now() - start;
  const docPacket = await xmpPacketOf(docEdited.bytes);
  assert.doesNotMatch(docPacket, /Old Doc/);
  assert.equal((docPacket.match(/Only New Title/g) || []).length, 1);
  assert.ok(docMs < 4000, `8000 document Descriptions edited in ${Math.round(docMs)} ms`);

  // One document Description with many unrelated children: field
  // lookup must not rescan every child per field.
  const childCount = 60000;
  const childParts = [FRESH5_RDF, '<rdf:Description rdf:about="">'];
  for (let i = 0; i < childCount; i += 1) {
    childParts.push(`<ex:p${i % 50}>value ${i}</ex:p${i % 50}>`);
  }
  childParts.push('<dc:title>Child Title</dc:title></rdf:Description></rdf:RDF>');
  const childBytes = await makeXmpPdf(childParts.join(''));
  start = performance.now();
  assert.equal((await core.inspect(childBytes)).metadata.title, 'Child Title');
  const childEdited = await core.setMetadata(childBytes, { author: 'Child Author' });
  const childMs = performance.now() - start;
  const childPacket = await xmpPacketOf(childEdited.bytes);
  assert.equal((childPacket.match(/<ex:p/g) || []).length, childCount,
    'every unrelated child preserved');
  assert.equal((await core.inspect(childEdited.bytes)).metadata.author, 'Child Author');
  assert.ok(childMs < 4000, `60000 children inspected+edited in ${Math.round(childMs)} ms`);
});
