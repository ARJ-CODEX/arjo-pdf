'use strict';
/* ARJO PDF core — real offline PDF operations built on pdf-lib.
   No network, no placeholders: every function returns real PDF bytes or
   throws a descriptive Error. Encrypted PDFs are rejected honestly. */
const zlib = require('node:zlib');
const {
  PDFDocument, StandardFonts, degrees, rgb, PDFName, PDFArray, PDFDict, PDFStream,
  PDFRawStream, PDFRef, PDFString, PDFHexString,
} = require('pdf-lib');

const MAX_FILE_BYTES = 200 * 1024 * 1024;
const MAX_MERGE_FILES = 100;
/* Aggregate input guard: 100 files at the 200 MB per-file cap would
   otherwise try to hold ~20 GB in memory during a merge. */
const MAX_TOTAL_BYTES = 512 * 1024 * 1024;
const MAX_PAGES = 10000;
/* Extracted-text cap, shared with the main process save-text handler so
   text the extractor returns can always be saved (the two caps used to
   disagree: 50M extracted vs 2M savable). */
const MAX_EXTRACTED_CHARS = 50 * 1024 * 1024;

function fail(message) { const e = new Error(message); e.code = 'ARJO_PDF'; throw e; }

function assertBytes(bytes, label) {
  if (!bytes || typeof bytes.length !== 'number' || bytes.length === 0) {
    fail(`${label || 'File'} is empty or missing.`);
  }
  if (bytes.length > MAX_FILE_BYTES) {
    fail(`${label || 'File'} is larger than the 200 MB limit.`);
  }
  const head = Buffer.from(bytes.subarray(0, 1024)).toString('latin1');
  if (!head.includes('%PDF-')) fail(`${label || 'File'} is not a PDF document.`);
}

async function loadPdf(bytes, label) {
  assertBytes(bytes, label);
  let doc;
  try {
    doc = await PDFDocument.load(bytes, { ignoreEncryption: false, updateMetadata: false });
  } catch (err) {
    const msg = String((err && err.message) || err);
    if (/encrypt/i.test(msg)) {
      fail(`${label || 'This PDF'} is password-protected. ARJO PDF does not open encrypted PDFs.`);
    }
    fail(`${label || 'This PDF'} could not be read. It may be damaged or use unsupported features. (${msg.slice(0, 160)})`);
  }
  if (doc.isEncrypted) {
    fail(`${label || 'This PDF'} is password-protected. ARJO PDF does not open encrypted PDFs.`);
  }
  let count;
  try {
    // pdf-lib parses lazily: structural damage often surfaces here, not in load().
    count = doc.getPageCount();
    doc.getPages();
  } catch (err) {
    const msg = String((err && err.message) || err);
    if (/encrypt/i.test(msg)) {
      fail(`${label || 'This PDF'} is password-protected. ARJO PDF does not open encrypted PDFs.`);
    }
    fail(`${label || 'This PDF'} could not be read. It may be damaged or use unsupported features. (${msg.slice(0, 160)})`);
  }
  if (count === 0) fail(`${label || 'This PDF'} contains no pages.`);
  if (count > MAX_PAGES) fail(`${label || 'This PDF'} has more than ${MAX_PAGES} pages.`);
  return doc;
}

/* Parse a 1-based page spec such as "1-3, 5, 8-" or "all".
   Returns 0-based indices in the order written. */
function parsePageSpec(spec, pageCount, options) {
  const opts = options || {};
  if (!Number.isInteger(pageCount) || pageCount < 1) fail('Page count is invalid.');
  const text = String(spec == null ? '' : spec).trim().toLowerCase();
  if (text.length > 200000) fail('Page list is too long.');
  if (text === '' || text === 'all' || text === '*') {
    return Array.from({ length: pageCount }, (_, i) => i);
  }
  const out = [];
  const seen = new Set();
  const push = (n) => {
    if (n < 1 || n > pageCount) fail(`Page ${n} does not exist. This PDF has ${pageCount} page${pageCount === 1 ? '' : 's'}.`);
    if (opts.allowDuplicates || !seen.has(n)) {
      out.push(n - 1); seen.add(n);
      if (out.length > MAX_PAGES) fail(`Page list selects more than ${MAX_PAGES} pages.`);
    }
  };
  for (const rawPart of text.split(',')) {
    const part = rawPart.trim();
    if (!part) fail(`Empty item in page list "${spec}". Use a form like 1-3, 5, 8-`);
    let m = part.match(/^(\d+)\s*-\s*(\d+)$/);
    if (m) {
      const a = Number(m[1]); const b = Number(m[2]);
      if (a > b) fail(`Range "${part}" goes backwards. Write the smaller page first.`);
      if (b - a > MAX_PAGES) fail(`Range "${part}" is too large.`);
      for (let n = a; n <= b; n += 1) push(n);
      continue;
    }
    m = part.match(/^(\d+)\s*-$/);
    if (m) {
      const start = Number(m[1]);
      if (start < 1 || start > pageCount) fail(`Page ${start} does not exist. This PDF has ${pageCount} page${pageCount === 1 ? '' : 's'}.`);
      for (let n = start; n <= pageCount; n += 1) push(n);
      continue;
    }
    m = part.match(/^-\s*(\d+)$/);
    if (m) {
      const end = Number(m[1]);
      if (end < 1 || end > pageCount) fail(`Page ${end} does not exist. This PDF has ${pageCount} page${pageCount === 1 ? '' : 's'}.`);
      for (let n = 1; n <= end; n += 1) push(n);
      continue;
    }
    m = part.match(/^(\d+)$/);
    if (m) { push(Number(m[1])); continue; }
    fail(`Could not understand "${part}" in the page list. Use a form like 1-3, 5, 8-`);
  }
  if (out.length === 0) fail('No pages were selected.');
  return out;
}

/* Split spec into one index-array per comma group: "1-2, 4-6" -> [[0,1],[3,4,5]] */
function parseRangeGroups(spec, pageCount) {
  const text = String(spec == null ? '' : spec).trim();
  if (!text) fail('Enter at least one page range, for example 1-2, 4-6.');
  if (text.length > 200000) fail('Page list is too long.');
  const groups = text.split(',');
  if (groups.length > MAX_PAGES) fail(`Split supports at most ${MAX_PAGES} ranges at once.`);
  return groups.map((group) => {
    // An empty group (a leading, trailing or doubled comma) must never
    // reach parsePageSpec: there, blank means "all pages", so "1," used
    // to split off a second file containing the whole document.
    if (!group.trim()) {
      fail(`Empty range in page list "${spec}". Remove the extra comma; use a form like 1-2, 4-6.`);
    }
    return parsePageSpec(group, pageCount);
  });
}

/* ---- XMP metadata ----------------------------------------------------
   Many PDFs carry descriptive metadata twice: the document Info
   dictionary and an XMP packet in the catalog (/Metadata). Viewers show
   the XMP values when both exist, so reading or editing only the Info
   dictionary is a false success on such files: the old XMP title/author
   kept showing after an edit, and "strip metadata" left them behind.
   metadataOf therefore prefers XMP field by field, and every operation
   that changes metadata syncs the changed fields into the XMP packet,
   preserving unrelated XMP properties (rights, identifiers, PDF/A
   claims) and every Description that is not about the document
   itself. A malformed or unreadable packet is ignored on inspect
   (Info values stand) and removed on edit so the Info dictionary
   becomes authoritative instead of stale. */
const XMP_NAMESPACES = {
  dc: 'http://purl.org/dc/elements/1.1/',
  pdf: 'http://ns.adobe.com/pdf/1.3/',
  xmp: 'http://ns.adobe.com/xap/1.0/',
  rdf: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#',
};
const MAX_XMP_BYTES = 10 * 1024 * 1024;

/* Bounded stream decoding. Every filter in the chain is decoded here
   with a hard output cap: handing a multi-filter stream to a generic
   decoder and checking the length afterwards lets a small file expand
   without limit in memory first (a double-Flate "bomb" bypassed the
   single-Flate bound that way). Intermediate stages get a larger but
   still finite cap, because an ASCII85/ASCIIHex layer legitimately
   holds more bytes than the final result; the final stage is capped
   at exactly maxBytes. Unknown filters fail closed (null). */
const FILTER_ALIASES = {
  FlateDecode: 'flate', Fl: 'flate',
  LZWDecode: 'lzw', LZW: 'lzw',
  ASCII85Decode: 'ascii85', A85: 'ascii85',
  ASCIIHexDecode: 'asciihex', AHx: 'asciihex',
  RunLengthDecode: 'runlength', RL: 'runlength',
};
const MAX_FILTER_CHAIN = 8;

function decodeAscii85(raw, cap) {
  const text = Buffer.from(raw).toString('latin1');
  const out = [];
  let group = [];
  const pushBytes = (bytes) => {
    if (out.length + bytes.length > cap) throw new Error('decoded stream too large');
    for (const b of bytes) out.push(b);
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '<' && text[i + 1] === '~') { i += 1; continue; }
    if (ch === '~' && text[i + 1] === '>') break;
    if (/[\0\t\n\f\r ]/.test(ch)) continue;
    if (ch === 'z' && group.length === 0) { pushBytes([0, 0, 0, 0]); continue; }
    const value = ch.charCodeAt(0) - 33;
    if (value < 0 || value > 84) throw new Error('invalid ASCII85 data');
    group.push(value);
    if (group.length === 5) {
      let n = 0;
      for (const v of group) n = n * 85 + v;
      if (n > 0xffffffff) throw new Error('invalid ASCII85 group');
      pushBytes([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);
      group = [];
    }
  }
  if (group.length === 1) throw new Error('invalid ASCII85 final group');
  if (group.length > 1) {
    const padded = [...group];
    while (padded.length < 5) padded.push(84);
    let n = 0;
    for (const v of padded) n = n * 85 + v;
    const bytes = [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
    pushBytes(bytes.slice(0, group.length - 1));
  }
  return Buffer.from(out);
}

function decodeAsciiHex(raw, cap) {
  const text = Buffer.from(raw).toString('latin1');
  const out = [];
  let nibble = -1;
  for (const ch of text) {
    if (ch === '>') break;
    if (/[\0\t\n\f\r ]/.test(ch)) continue;
    const value = parseInt(ch, 16);
    if (Number.isNaN(value)) throw new Error('invalid ASCIIHex data');
    if (nibble < 0) nibble = value;
    else {
      if (out.length + 1 > cap) throw new Error('decoded stream too large');
      out.push((nibble << 4) | value);
      nibble = -1;
    }
  }
  if (nibble >= 0) {
    if (out.length + 1 > cap) throw new Error('decoded stream too large');
    out.push(nibble << 4);
  }
  return Buffer.from(out);
}

function decodeRunLength(raw, cap) {
  const out = [];
  let i = 0;
  while (i < raw.length) {
    const length = raw[i]; i += 1;
    if (length === 128) break;
    if (length < 128) {
      const count = length + 1;
      if (i + count > raw.length) throw new Error('truncated RunLength data');
      if (out.length + count > cap) throw new Error('decoded stream too large');
      for (let k = 0; k < count; k += 1) out.push(raw[i + k]);
      i += count;
    } else {
      if (i >= raw.length) throw new Error('truncated RunLength data');
      const count = 257 - length;
      if (out.length + count > cap) throw new Error('decoded stream too large');
      for (let k = 0; k < count; k += 1) out.push(raw[i]);
      i += 1;
    }
  }
  return Buffer.from(out);
}

/* PDF LZWDecode: MSB-first codes, 256 = clear table, 257 = end of
   data, first free code 258, code length grows 9..12 bits (one code
   earlier when EarlyChange is 1, the default). Output is capped. */
function decodeLzw(raw, cap, earlyChange) {
  const chunks = [];
  let total = 0;
  let table;
  let nextCode;
  let codeLength;
  let prev = null;
  const reset = () => {
    table = Array.from({ length: 256 }, (_, i) => Buffer.from([i]));
    table[256] = null; table[257] = null;
    nextCode = 258; codeLength = 9; prev = null;
  };
  reset();
  let bitBuffer = 0;
  let bitCount = 0;
  let pos = 0;
  const readCode = () => {
    while (bitCount < codeLength) {
      if (pos >= raw.length) return -1;
      bitBuffer = (bitBuffer << 8) | raw[pos]; pos += 1; bitCount += 8;
    }
    bitCount -= codeLength;
    return (bitBuffer >>> bitCount) & ((1 << codeLength) - 1);
  };
  for (;;) {
    const code = readCode();
    if (code < 0 || code === 257) break;
    if (code === 256) { reset(); continue; }
    let entry;
    if (prev === null) {
      if (code >= 256) throw new Error('invalid LZW first code');
      entry = table[code];
    } else if (code < nextCode && table[code]) {
      entry = table[code];
    } else if (code === nextCode) {
      entry = Buffer.concat([prev, prev.subarray(0, 1)]);
    } else {
      throw new Error('invalid LZW code');
    }
    total += entry.length;
    if (total > cap) throw new Error('decoded stream too large');
    chunks.push(entry);
    if (prev !== null && nextCode < 4096) {
      table[nextCode] = Buffer.concat([prev, entry.subarray(0, 1)]);
      nextCode += 1;
      if (nextCode + earlyChange === (1 << codeLength) && codeLength < 12) {
        codeLength += 1;
      }
    }
    prev = entry;
  }
  return Buffer.concat(chunks, total);
}

/* Flate/LZW DecodeParms predictor (PNG/TIFF rows). Output never grows
   beyond the input, which is already capped. */
function applyPredictor(buf, params, cap) {
  const num = (name, fallback) => {
    const value = params && params.lookup(PDFName.of(name));
    const n = value && typeof value.asNumber === 'function' ? value.asNumber() : fallback;
    return Number.isFinite(n) ? n : fallback;
  };
  const predictor = num('Predictor', 1);
  if (predictor <= 1) return buf;
  const columns = num('Columns', 1);
  const colors = num('Colors', 1);
  const bitsPerComponent = num('BitsPerComponent', 8);
  if (columns < 1 || columns > 100000 || colors < 1 || colors > 32
    || ![1, 2, 4, 8, 16].includes(bitsPerComponent)) {
    throw new Error('invalid predictor parameters');
  }
  const rowSize = Math.ceil((colors * columns * bitsPerComponent) / 8);
  const bytesPerPixel = Math.max(1, Math.ceil((colors * bitsPerComponent) / 8));
  if (predictor === 2) {
    if (bitsPerComponent !== 8) throw new Error('unsupported TIFF predictor');
    const out = Buffer.from(buf);
    for (let rowStart = 0; rowStart + rowSize <= out.length; rowStart += rowSize) {
      for (let i = colors; i < rowSize; i += 1) {
        out[rowStart + i] = (out[rowStart + i] + out[rowStart + i - colors]) & 0xff;
      }
    }
    return out;
  }
  if (predictor >= 10 && predictor <= 15) {
    const stride = rowSize + 1;
    if (buf.length % stride !== 0) throw new Error('predictor row size mismatch');
    const rows = buf.length / stride;
    if (rows * rowSize > cap) throw new Error('decoded stream too large');
    const out = Buffer.alloc(rows * rowSize);
    for (let row = 0; row < rows; row += 1) {
      const filterType = buf[row * stride];
      const src = buf.subarray(row * stride + 1, (row + 1) * stride);
      const dst = out.subarray(row * rowSize, (row + 1) * rowSize);
      const up = row > 0 ? out.subarray((row - 1) * rowSize, row * rowSize) : null;
      for (let i = 0; i < rowSize; i += 1) {
        const left = i >= bytesPerPixel ? dst[i - bytesPerPixel] : 0;
        const above = up ? up[i] : 0;
        const upperLeft = up && i >= bytesPerPixel ? up[i - bytesPerPixel] : 0;
        let value = src[i];
        if (filterType === 1) value += left;
        else if (filterType === 2) value += above;
        else if (filterType === 3) value += (left + above) >> 1;
        else if (filterType === 4) {
          const p = left + above - upperLeft;
          const pa = Math.abs(p - left); const pb = Math.abs(p - above);
          const pc = Math.abs(p - upperLeft);
          value += pa <= pb && pa <= pc ? left : pb <= pc ? above : upperLeft;
        } else if (filterType !== 0) throw new Error('invalid PNG predictor filter');
        dst[i] = value & 0xff;
      }
    }
    return out;
  }
  throw new Error('unsupported predictor');
}

function decodeStreamBytes(stream, maxBytes) {
  if (!stream) return null;
  try {
    const raw = stream.getContents();
    if (!(stream instanceof PDFRawStream)) {
      return raw.length > maxBytes ? null : Buffer.from(raw);
    }
    const filter = stream.dict.lookup(PDFName.of('Filter'));
    const filters = filter instanceof PDFArray
      ? Array.from({ length: filter.size() }, (_, i) => {
        const f = stream.dict.context.lookup(filter.get(i));
        return f && typeof f.decodeText === 'function' ? f.decodeText() : '';
      })
      : filter && typeof filter.decodeText === 'function' ? [filter.decodeText()] : [];
    if (filters.length === 0) return raw.length > maxBytes ? null : Buffer.from(raw);
    if (filters.length > MAX_FILTER_CHAIN) return null;
    const parms = stream.dict.lookup(PDFName.of('DecodeParms'))
      || stream.dict.lookup(PDFName.of('DP'));
    const parmsAt = (i) => {
      if (parms instanceof PDFArray) {
        const entry = stream.dict.context.lookup(parms.get(i));
        return entry instanceof PDFDict ? entry : null;
      }
      return parms instanceof PDFDict ? parms : null;
    };
    let current = Buffer.from(raw);
    for (let i = 0; i < filters.length; i += 1) {
      const kind = FILTER_ALIASES[filters[i]];
      if (!kind) return null; // unsupported filter: fail closed
      const isLast = i === filters.length - 1;
      // Intermediate ASCII layers are larger than the final bytes;
      // 3x covers ASCIIHex (2x) plus whitespace. Still a hard bound.
      const cap = isLast ? maxBytes : maxBytes * 3;
      if (kind === 'flate') {
        current = zlib.inflateSync(current, { maxOutputLength: cap });
      } else if (kind === 'ascii85') {
        current = decodeAscii85(current, cap);
      } else if (kind === 'asciihex') {
        current = decodeAsciiHex(current, cap);
      } else if (kind === 'runlength') {
        current = decodeRunLength(current, cap);
      } else if (kind === 'lzw') {
        const params = parmsAt(i);
        const early = params && params.lookup(PDFName.of('EarlyChange'));
        const earlyChange = early && typeof early.asNumber === 'function'
          ? early.asNumber() : 1;
        current = decodeLzw(current, cap, earlyChange === 0 ? 0 : 1);
      }
      if (kind === 'flate' || kind === 'lzw') {
        current = applyPredictor(current, parmsAt(i), cap);
      }
      if (current.length > cap) return null;
    }
    return current.length > maxBytes ? null : current;
  } catch { return null; }
}

function readXmpPacket(doc) {
  try {
    const entry = doc.catalog.get(PDFName.of('Metadata'));
    if (!entry) return null;
    const stream = doc.context.lookup(entry);
    if (!(stream instanceof PDFStream)) return { entry, text: null };
    const bytes = decodeStreamBytes(stream, MAX_XMP_BYTES);
    if (!bytes) return { entry, text: null };
    // Fatal UTF-8: invalid byte sequences are a malformed packet, not
    // text with replacement characters to read metadata out of.
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch { return { entry, text: null }; }
    return { entry, text: text.replace(/^\uFEFF/, '') };
  } catch { return null; }
}

function xmlEscape(value) {
  return String(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/* ---- XMP structure ---------------------------------------------------
   Only a direct rdf:Description child of rdf:RDF whose rdf:about is
   exactly "" describes the document. Descriptions about any other
   resource (urn:..., "#", " ", a missing about, an about in another
   namespace, or a Description nested inside a property/wrapper) are
   somebody else's data: they are never read as document metadata,
   never used as a fallback when the document Description lacks a
   field, never stripped, and never chosen as the insertion target.
   When no document Description exists, an edit adds one and leaves
   every other Description byte-for-byte intact.

   The packet is validated as XML (with namespace scoping) in a single
   linear pass before anything is read from it: mismatched or unclosed
   tags, unbound prefixes, duplicate attributes (raw or expanded),
   malformed attributes, bad entity/character references, stray text
   or a second root, DOCTYPE declarations, and illegal namespace
   bindings anywhere in the packet -- including inside unrelated
   Descriptions -- make the whole packet unreadable. Inspect then
   falls back to the Info dictionary, and an edit removes the packet
   so the edited Info values are what viewers show.

   The pass stores only what editing needs: the RDF element span and,
   per document Description, the spans of the known metadata
   properties (element and attribute form). Other Descriptions and
   unrelated children are validated but not stored, property lookup
   is by expanded-name index instead of rescanning children per
   field, and strip/insert is one sorted splice joined once -- so a
   packet with many Descriptions or children costs linear time and
   memory proportional to the document properties, not quadratic
   rescans or whole-packet rebuilds per Description. Nesting depth
   is capped; real XMP is shallow. */
const XML_NS = 'http://www.w3.org/XML/1998/namespace';
const XMLNS_NS = 'http://www.w3.org/2000/xmlns/';
const MAX_XMP_DEPTH = 256;
const XMP_KNOWN_PROPERTIES = new Set([
  ['dc', 'title'], ['dc', 'creator'], ['dc', 'description'], ['dc', 'subject'],
  ['pdf', 'Keywords'], ['pdf', 'Producer'],
  ['xmp', 'CreatorTool'], ['xmp', 'CreateDate'],
  ['xmp', 'ModifyDate'], ['xmp', 'MetadataDate'],
].map(([ns, local]) => `${XMP_NAMESPACES[ns]}\n${local}`));

function isXmlSpace(ch) {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n';
}

function isNameCharCode(code) {
  return code >= 128
    || (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
    || (code >= 48 && code <= 57)
    || code === 95 || code === 45 || code === 46 || code === 58; // _ - . :
}

/* QName at `start`: NCName or NCName ':' NCName. Null if malformed. */
function parseQNameAt(text, start, limit) {
  let end = start;
  while (end < limit && isNameCharCode(text.charCodeAt(end))) end += 1;
  if (end === start) return null;
  const qname = text.slice(start, end);
  const colon = qname.indexOf(':');
  let prefix = '';
  let local = qname;
  if (colon >= 0) {
    if (qname.indexOf(':', colon + 1) >= 0) return null;
    prefix = qname.slice(0, colon);
    local = qname.slice(colon + 1);
    if (!prefix || !local) return null;
  }
  const badStart = (s) => {
    const c = s.charCodeAt(0);
    return (c >= 48 && c <= 57) || c === 45 || c === 46;
  };
  if (badStart(prefix || local) || (prefix && badStart(local))) return null;
  return { qname, prefix, local, next: end };
}

/* One entity/character reference at text[start] === '&'. Only the five
   predefined entities and character references to valid XML 1.0
   characters are well-formed; anything else (unknown entity, bare &,
   missing ';', &#0;, surrogates, out-of-range) returns null. */
function decodeXmlReferenceAt(text, start) {
  const predefined = { amp: '&', lt: '<', gt: '>', apos: "'", quot: '"' };
  let i = start + 1;
  if (text[i] === '#') {
    i += 1;
    let base = 10;
    if (text[i] === 'x') { base = 16; i += 1; }
    let digits = 0;
    let cp = 0;
    while (i < text.length) {
      const c = text.charCodeAt(i);
      let digit = -1;
      if (c >= 48 && c <= 57) digit = c - 48;
      else if (base === 16 && c >= 97 && c <= 102) digit = c - 87;
      else if (base === 16 && c >= 65 && c <= 70) digit = c - 55;
      if (digit < 0) break;
      cp = cp * base + digit;
      if (cp > 0x10ffff) cp = 0x110000; // keep scanning digits, stay invalid
      digits += 1;
      i += 1;
    }
    if (!digits || text[i] !== ';') return null;
    const valid = cp === 9 || cp === 10 || cp === 13
      || (cp >= 0x20 && cp <= 0xd7ff)
      || (cp >= 0xe000 && cp <= 0xfffd)
      || (cp >= 0x10000 && cp <= 0x10ffff);
    return valid ? { text: String.fromCodePoint(cp), next: i + 1 } : null;
  }
  let name = '';
  while (i < text.length && name.length <= 4) {
    const c = text.charCodeAt(i);
    if (!((c >= 65 && c <= 90) || (c >= 97 && c <= 122))) break;
    name += text[i];
    i += 1;
  }
  if (text[i] !== ';' || !(name in predefined)) return null;
  return { text: predefined[name], next: i + 1 };
}

function validXmlReferences(text) {
  let i = text.indexOf('&');
  while (i >= 0) {
    const ref = decodeXmlReferenceAt(text, i);
    if (!ref) return false;
    i = text.indexOf('&', ref.next);
  }
  return true;
}

/* Decode a text run: references decoded in one pass (so &#38;lt;
   stays the literal text "&lt;"), literal CR/CRLF normalized to LF,
   a referenced &#13; kept as CR. Input is already validated. */
function decodeXmlText(value) {
  if (!/[&\r]/.test(value)) return value;
  const parts = [];
  let i = 0;
  while (i < value.length) {
    const amp = value.indexOf('&', i);
    const cr = value.indexOf('\r', i);
    let next = value.length;
    if (amp >= 0) next = Math.min(next, amp);
    if (cr >= 0) next = Math.min(next, cr);
    if (next > i) { parts.push(value.slice(i, next)); i = next; continue; }
    if (value[i] === '&') {
      const ref = decodeXmlReferenceAt(value, i);
      parts.push(ref ? ref.text : '&');
      i = ref ? ref.next : i + 1;
    } else {
      parts.push('\n');
      i += value[i + 1] === '\n' ? 2 : 1;
    }
  }
  return parts.join('');
}

/* Decode an attribute value: literal tab/newline/CR normalize to one
   space each (CRLF to one), referenced whitespace is preserved. */
function decodeXmlAttrValue(value) {
  if (!/[&\t\n\r]/.test(value)) return value;
  const parts = [];
  let i = 0;
  while (i < value.length) {
    const ch = value[i];
    if (ch === '&') {
      const ref = decodeXmlReferenceAt(value, i);
      parts.push(ref ? ref.text : '&');
      i = ref ? ref.next : i + 1;
    } else if (ch === '\t' || ch === '\n') {
      parts.push(' ');
      i += 1;
    } else if (ch === '\r') {
      parts.push(' ');
      i += value[i + 1] === '\n' ? 2 : 1;
    } else {
      let next = i + 1;
      while (next < value.length && !/[&\t\n\r]/.test(value[next])) next += 1;
      parts.push(value.slice(i, next));
      i = next;
    }
  }
  return parts.join('');
}

/* Index of the ">" closing the tag that starts at `start`, honoring
   quoted attribute values (which may contain ">"). -1 if unterminated. */
function findTagEnd(packet, start) {
  let quote = null;
  for (let i = start + 1; i < packet.length; i += 1) {
    const ch = packet[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '>') return i;
  }
  return -1;
}

/* Attributes between an element name and the tag end (exclusive).
   Strict: whitespace before each attribute, QName, '=', quoted value
   without '<' or bad references, no duplicate raw names. Returns
   { attrs, decls } or null. Attr spans include the leading whitespace
   so a stripped attribute leaves no double space behind. */
function parseTagAttrs(packet, start, limit) {
  const attrs = [];
  let decls = null;
  let seen = null;
  let pos = start;
  while (pos < limit) {
    const wsStart = pos;
    while (pos < limit && isXmlSpace(packet[pos])) pos += 1;
    if (pos >= limit) break;
    if (pos === wsStart) return null;
    const name = parseQNameAt(packet, pos, limit);
    if (!name) return null;
    pos = name.next;
    if (!seen) seen = new Set();
    if (seen.has(name.qname)) return null;
    seen.add(name.qname);
    while (pos < limit && isXmlSpace(packet[pos])) pos += 1;
    if (packet[pos] !== '=') return null;
    pos += 1;
    while (pos < limit && isXmlSpace(packet[pos])) pos += 1;
    const quote = packet[pos];
    if (quote !== '"' && quote !== "'") return null;
    const valueStart = pos + 1;
    const valueEnd = packet.indexOf(quote, valueStart);
    if (valueEnd < 0 || valueEnd > limit) return null;
    const raw = packet.slice(valueStart, valueEnd);
    if (raw.includes('<') || !validXmlReferences(raw)) return null;
    pos = valueEnd + 1;
    attrs.push({
      qname: name.qname, prefix: name.prefix, local: name.local,
      value: decodeXmlAttrValue(raw), start: wsStart, end: pos,
      uri: null, key: null,
    });
    if (name.qname === 'xmlns' || name.prefix === 'xmlns') {
      if (!decls) decls = new Map();
      decls.set(name.qname === 'xmlns' ? '' : name.local, attrs[attrs.length - 1].value);
    }
  }
  return { attrs, decls };
}

function validNamespaceDecls(decls) {
  if (!decls) return true;
  for (const [prefix, uri] of decls) {
    if (prefix === 'xmlns') return false;
    if (/\s/.test(uri)) return false;
    if (prefix === 'xml') {
      if (uri !== XML_NS) return false;
    } else if (uri === XML_NS || uri === XMLNS_NS) return false;
    if (prefix !== '' && uri === '') return false;
  }
  return true;
}

function restoreBindings(bindings, undo) {
  if (!undo) return;
  for (let i = undo.length - 1; i >= 0; i -= 1) {
    const [prefix, previous] = undo[i];
    if (previous === undefined) bindings.delete(prefix);
    else bindings.set(prefix, previous);
  }
}

/* Namespace bindings in scope at a retained frame (RDF, a document
   Description, or a known property), materialized on demand by
   walking its ancestor chain. Called at most a few times per packet,
   never per element. */
function materializeBindings(frame) {
  if (frame.bindingsCache) return frame.bindingsCache;
  const chain = [];
  for (let f = frame; f; f = f.parent) chain.push(f);
  const map = new Map([['xml', XML_NS]]);
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const { decls } = chain[i];
    if (decls) for (const [prefix, uri] of decls) map.set(prefix, uri);
  }
  frame.bindingsCache = map;
  return map;
}

function validXmlDeclaration(text) {
  const m = text.match(/^<\?xml\s+version\s*=\s*(["'])1\.0\1(?:\s+encoding\s*=\s*(["'])([A-Za-z][A-Za-z0-9._-]*)\2)?(?:\s+standalone\s*=\s*(["'])(?:yes|no)\4)?\s*\?>$/);
  if (!m) return false;
  // The packet bytes are decoded as UTF-8 (fatally); a declaration
  // claiming another encoding does not describe these bytes.
  return !m[3] || /^utf-?8$/i.test(m[3]);
}

/* Validate the whole packet and index the document Descriptions.
   Returns { rdf, docDescriptions } or null when the packet is
   malformed XML, has no rdf:RDF (as root, or as the one direct RDF
   child of an xmpmeta root), or nests beyond the depth cap. */
function parseXmpStructure(packet) {
  if (!packet || typeof packet !== 'string') return null;
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/.test(packet)) return null;
  const len = packet.length;
  const stack = [];
  const bindings = new Map([['xml', XML_NS]]);
  let rootSeen = false;
  let rootClosed = false;
  let rdf = null;
  const docDescriptions = [];
  let pos = 0;
  while (pos < len) {
    const lt = packet.indexOf('<', pos);
    const textEnd = lt < 0 ? len : lt;
    if (textEnd > pos) {
      const text = packet.slice(pos, textEnd);
      if (stack.length === 0) {
        if (/[^ \t\r\n]/.test(text)) return null;
      } else if (text.includes(']]>') || !validXmlReferences(text)) return null;
      pos = textEnd;
      if (lt < 0) break;
    }
    if (packet.startsWith('<!--', pos)) {
      const end = packet.indexOf('-->', pos + 4);
      if (end < 0 || packet.slice(pos + 4, end).includes('--')) return null;
      pos = end + 3;
      continue;
    }
    if (packet.startsWith('<![CDATA[', pos)) {
      if (stack.length === 0) return null;
      const end = packet.indexOf(']]>', pos + 9);
      if (end < 0) return null;
      pos = end + 3;
      continue;
    }
    if (packet.startsWith('<?', pos)) {
      const end = packet.indexOf('?>', pos + 2);
      if (end < 0) return null;
      const target = parseQNameAt(packet, pos + 2, end);
      if (!target || target.prefix) return null;
      if (target.next < end && !isXmlSpace(packet[target.next])) return null;
      if (target.qname.toLowerCase() === 'xml'
        && (target.qname !== 'xml' || pos !== 0
          || !validXmlDeclaration(packet.slice(pos, end + 2)))) return null;
      pos = end + 2;
      continue;
    }
    if (packet.startsWith('<!', pos)) return null; // DOCTYPE and friends
    if (packet.startsWith('</', pos)) {
      const name = parseQNameAt(packet, pos + 2, len);
      if (!name) return null;
      let p = name.next;
      while (p < len && isXmlSpace(packet[p])) p += 1;
      if (packet[p] !== '>') return null;
      const frame = stack.pop();
      if (!frame || frame.qname !== name.qname) return null;
      if (frame.rdfRecord) { frame.rdfRecord.closeStart = pos; frame.rdfRecord.closeEnd = p + 1; }
      if (frame.docRecord) { frame.docRecord.closeStart = pos; frame.docRecord.closeEnd = p + 1; }
      if (frame.knownRecord) { frame.knownRecord.closeStart = pos; frame.knownRecord.closeEnd = p + 1; }
      restoreBindings(bindings, frame.undo);
      if (stack.length === 0) rootClosed = true;
      pos = p + 1;
      continue;
    }
    const name = parseQNameAt(packet, pos + 1, len);
    if (!name || name.prefix === 'xmlns') return null;
    const tagEnd = findTagEnd(packet, pos);
    if (tagEnd < 0) return null;
    const selfClosing = packet[tagEnd - 1] === '/';
    const parsed = parseTagAttrs(packet, name.next, selfClosing ? tagEnd - 1 : tagEnd);
    if (!parsed || !validNamespaceDecls(parsed.decls)) return null;
    const { attrs, decls } = parsed;
    let undo = null;
    if (decls) {
      undo = [];
      for (const [prefix, uri] of decls) {
        undo.push([prefix, bindings.get(prefix)]);
        bindings.set(prefix, uri);
      }
    }
    let uri;
    if (name.prefix) {
      uri = bindings.get(name.prefix);
      if (!uri) return null; // unbound element prefix
    } else uri = bindings.get('') || '';
    let about;
    let expandedSeen = null;
    for (const attr of attrs) {
      if (attr.qname === 'xmlns' || attr.prefix === 'xmlns') continue;
      if (attr.local === 'xmlns') return null;
      let attrUri = '';
      if (attr.prefix) {
        attrUri = bindings.get(attr.prefix);
        if (!attrUri) return null; // unbound attribute prefix
      }
      attr.uri = attrUri;
      attr.key = `${attrUri}\n${attr.local}`;
      if (!expandedSeen) expandedSeen = new Set();
      if (expandedSeen.has(attr.key)) return null; // duplicate expanded name
      expandedSeen.add(attr.key);
      if (attrUri === XMP_NAMESPACES.rdf && attr.local === 'about') about = attr.value;
    }
    const parent = stack.length ? stack[stack.length - 1] : null;
    if (!parent && rootSeen) return null; // second root element
    if (!selfClosing && stack.length >= MAX_XMP_DEPTH) return null;
    const frame = {
      qname: name.qname, local: name.local, uri, parent, decls, undo,
      kind: 'other', rdfRecord: null, docRecord: null, knownRecord: null,
      bindingsCache: null,
    };
    const rdfRecord = () => ({
      start: pos, openEnd: tagEnd, selfClosing, qname: name.qname, frame,
      closeStart: selfClosing ? tagEnd + 1 : -1, closeEnd: tagEnd + 1,
    });
    if (!parent) {
      rootSeen = true;
      if (uri === XMP_NAMESPACES.rdf && name.local === 'RDF') {
        frame.kind = 'rdf';
        rdf = rdfRecord();
        frame.rdfRecord = rdf;
      } else if (name.local === 'xmpmeta') frame.kind = 'xmpmeta';
      else return null;
    } else if (parent.kind === 'xmpmeta'
      && uri === XMP_NAMESPACES.rdf && name.local === 'RDF') {
      if (rdf) return null; // two RDF elements: ambiguous packet
      frame.kind = 'rdf';
      rdf = rdfRecord();
      frame.rdfRecord = rdf;
    } else if (parent.kind === 'rdf'
      && uri === XMP_NAMESPACES.rdf && name.local === 'Description'
      && about === '') {
      frame.kind = 'docDescription';
      const record = {
        start: pos, openEnd: tagEnd, selfClosing, qname: name.qname, frame,
        closeStart: selfClosing ? tagEnd + 1 : -1, closeEnd: tagEnd + 1,
        knownChildren: null, knownAttrs: null,
      };
      for (const attr of attrs) {
        if (attr.key && XMP_KNOWN_PROPERTIES.has(attr.key)) {
          if (!record.knownAttrs) record.knownAttrs = [];
          record.knownAttrs.push(attr);
        }
      }
      frame.docRecord = record;
      docDescriptions.push(record);
    } else if (parent.kind === 'docDescription') {
      const key = `${uri}\n${name.local}`;
      if (XMP_KNOWN_PROPERTIES.has(key)) {
        const record = {
          start: pos, openEnd: tagEnd, selfClosing, qname: name.qname,
          uri, local: name.local, key, frame,
          closeStart: selfClosing ? tagEnd + 1 : -1, closeEnd: tagEnd + 1,
        };
        frame.knownRecord = record;
        const { docRecord } = parent;
        if (!docRecord.knownChildren) docRecord.knownChildren = new Map();
        const list = docRecord.knownChildren.get(key);
        if (list) list.push(record);
        else docRecord.knownChildren.set(key, [record]);
      }
    }
    if (selfClosing) {
      if (!parent) rootClosed = true;
      restoreBindings(bindings, undo);
    } else stack.push(frame);
    pos = tagEnd + 1;
  }
  if (!rootSeen || !rootClosed || stack.length || !rdf) return null;
  return { rdf, docDescriptions };
}

/* Direct child elements of a validated fragment, with spans. Only
   direct children are reported; nested markup belongs to its parent.
   `lookup(prefix)` resolves namespace prefixes in the fragment's
   scope ('' is the default namespace). */
function xmlDirectChildren(packet, start, end, lookup) {
  const children = [];
  const stack = [];
  let cursor = start;
  while (cursor < end) {
    const lt = packet.indexOf('<', cursor);
    if (lt < 0 || lt >= end) break;
    if (packet.startsWith('<!--', lt)) {
      cursor = packet.indexOf('-->', lt + 4) + 3;
      continue;
    }
    if (packet.startsWith('<![CDATA[', lt)) {
      cursor = packet.indexOf(']]>', lt + 9) + 3;
      continue;
    }
    if (packet.startsWith('<?', lt)) {
      cursor = packet.indexOf('?>', lt + 2) + 2;
      continue;
    }
    if (packet.startsWith('</', lt)) {
      const tagEnd = packet.indexOf('>', lt);
      const frame = stack.pop();
      if (frame && frame.record && stack.length === 0) {
        frame.record.closeStart = lt;
        frame.record.closeEnd = tagEnd + 1;
        children.push(frame.record);
      }
      cursor = tagEnd + 1;
      continue;
    }
    const name = parseQNameAt(packet, lt + 1, end);
    const tagEnd = findTagEnd(packet, lt);
    const selfClosing = packet[tagEnd - 1] === '/';
    let record = null;
    if (stack.length === 0) {
      const parsed = parseTagAttrs(packet, name.next, selfClosing ? tagEnd - 1 : tagEnd);
      const decls = parsed ? parsed.decls : null;
      let uri;
      if (name.prefix) {
        uri = decls && decls.has(name.prefix) ? decls.get(name.prefix) : lookup(name.prefix);
      } else {
        uri = decls && decls.has('') ? decls.get('') : lookup('') || '';
      }
      const attrs = parsed ? parsed.attrs : [];
      for (const attr of attrs) {
        if (attr.qname === 'xmlns' || attr.prefix === 'xmlns') continue;
        attr.uri = attr.prefix
          ? (decls && decls.has(attr.prefix) ? decls.get(attr.prefix) : lookup(attr.prefix)) || ''
          : '';
        attr.key = `${attr.uri}\n${attr.local}`;
      }
      record = {
        qname: name.qname, prefix: name.prefix, local: name.local,
        uri: uri || '', start: lt, openEnd: tagEnd, selfClosing,
        closeStart: selfClosing ? tagEnd + 1 : -1,
        closeEnd: selfClosing ? tagEnd + 1 : -1,
        decls, attrs,
      };
      if (selfClosing) children.push(record);
    }
    if (!selfClosing) stack.push({ record });
    cursor = tagEnd + 1;
  }
  return children;
}

function overlayLookup(base, decls) {
  if (!decls || decls.size === 0) return base;
  return (prefix) => (decls.has(prefix) ? decls.get(prefix) : base(prefix));
}

/* Text of a validated fragment: nested markup contributes its text,
   comments/PIs contribute nothing, CDATA is literal. */
function xmlTextContent(packet, start, end) {
  const parts = [];
  let cursor = start;
  while (cursor < end) {
    const lt = packet.indexOf('<', cursor);
    if (lt < 0 || lt >= end) {
      parts.push(decodeXmlText(packet.slice(cursor, end)));
      break;
    }
    if (lt > cursor) parts.push(decodeXmlText(packet.slice(cursor, lt)));
    if (packet.startsWith('<![CDATA[', lt)) {
      const close = packet.indexOf(']]>', lt + 9);
      parts.push(packet.slice(lt + 9, close).replace(/\r\n?/g, '\n'));
      cursor = close + 3;
    } else if (packet.startsWith('<!--', lt)) {
      cursor = packet.indexOf('-->', lt + 4) + 3;
    } else if (packet.startsWith('<?', lt)) {
      cursor = packet.indexOf('?>', lt + 2) + 2;
    } else {
      cursor = findTagEnd(packet, lt) + 1;
    }
  }
  return parts.join('').trim();
}

/* One known property in one document Description: element form
   (optionally an rdf:Alt/Seq/Bag of rdf:li items) wins over
   attribute form. A copy whose value is a nested rdf:Description
   describes a related resource, not this property, so the next copy
   is tried. Returns { items, langItems } or null; an explicitly
   empty property returns empty items. */
function xmpPropertyInDescription(packet, desc, key) {
  const copies = desc.knownChildren ? desc.knownChildren.get(key) : null;
  if (copies) {
    for (const child of copies) {
      if (child.selfClosing) return { items: [], langItems: [] };
      const bindings = materializeBindings(child.frame);
      const lookup = (prefix) => bindings.get(prefix);
      const direct = xmlDirectChildren(packet, child.openEnd + 1, child.closeStart, lookup);
      const container = direct.find((c) => c.uri === XMP_NAMESPACES.rdf
        && (c.local === 'Alt' || c.local === 'Seq' || c.local === 'Bag'));
      if (container) {
        if (container.selfClosing) return { items: [], langItems: [] };
        const containerLookup = overlayLookup(lookup, container.decls);
        const langItems = [];
        const items = xmlDirectChildren(
          packet, container.openEnd + 1, container.closeStart, containerLookup);
        for (const li of items) {
          if (li.uri !== XMP_NAMESPACES.rdf || li.local !== 'li') continue;
          let text = '';
          if (!li.selfClosing) {
            const liLookup = overlayLookup(containerLookup, li.decls);
            const liDirect = xmlDirectChildren(packet, li.openEnd + 1, li.closeStart, liLookup);
            if (liDirect.some((c) => c.uri === XMP_NAMESPACES.rdf
              && c.local === 'Description')) continue;
            text = xmlTextContent(packet, li.openEnd + 1, li.closeStart);
          }
          const langAttr = li.attrs.find((a) => a.local === 'lang'
            && (a.prefix === 'xml' || a.uri === XML_NS));
          langItems.push({ lang: langAttr ? langAttr.value : '', text });
        }
        return langItems.length
          ? { items: langItems.map((i) => i.text), langItems }
          : { items: [], langItems: [] };
      }
      if (direct.some((c) => c.uri === XMP_NAMESPACES.rdf
        && c.local === 'Description')) continue;
      const text = xmlTextContent(packet, child.openEnd + 1, child.closeStart);
      return { items: text ? [text] : [], langItems: [] };
    }
  }
  if (desc.knownAttrs) {
    const attr = desc.knownAttrs.find((a) => a.key === key);
    if (attr) {
      const text = attr.value.trim();
      return { items: text ? [text] : [], langItems: [] };
    }
  }
  return null;
}

/* Property lookup: document Descriptions only, in order. Other
   resources are not a fallback. */
function xmpProperty(packet, structure, ns, local) {
  const key = `${XMP_NAMESPACES[ns]}\n${local}`;
  for (const desc of structure.docDescriptions) {
    const prop = xmpPropertyInDescription(packet, desc, key);
    if (prop) return prop;
  }
  return null;
}

function xmpAltText(prop) {
  if (!prop) return null;
  const preferred = prop.langItems.find((i) => i.lang === 'x-default') || prop.langItems[0];
  if (preferred) return preferred.text;
  return prop.items.length ? prop.items[0] : '';
}

function xmpFields(packet) {
  const structure = parseXmpStructure(packet);
  if (!structure) return null;
  const get = (ns, local) => xmpProperty(packet, structure, ns, local);
  const date = (prop) => {
    const text = xmpAltText(prop);
    if (text == null) return null;
    if (!text) return '';
    const parsed = new Date(text);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
  };
  const keywordsProp = get('pdf', 'Keywords');
  const subjectBag = get('dc', 'subject');
  return {
    title: xmpAltText(get('dc', 'title')),
    author: (() => { const p = get('dc', 'creator'); return p ? p.items.join(', ') : null; })(),
    subject: xmpAltText(get('dc', 'description')),
    keywords: keywordsProp ? xmpAltText(keywordsProp)
      : subjectBag ? subjectBag.items.join(', ') : null,
    creator: xmpAltText(get('xmp', 'CreatorTool')),
    producer: xmpAltText(get('pdf', 'Producer')),
    creationDate: date(get('xmp', 'CreateDate')),
    modificationDate: date(get('xmp', 'ModifyDate')) ?? date(get('xmp', 'MetadataDate')),
  };
}

function removeXmpPacket(doc, packetInfo) {
  doc.catalog.delete(PDFName.of('Metadata'));
  // Delete the old stream object too, or pdf-lib would still serialize
  // it as an orphan and the stripped values would remain in the file.
  if (packetInfo && packetInfo.entry instanceof PDFRef) {
    try { doc.context.delete(packetInfo.entry); } catch { /* already gone */ }
  }
}

/* Sync changed fields into the existing XMP packet. `values` keys are
   metadataOf field names; only present keys are touched, so editing
   the title never collapses a multi-author dc:creator list. Empty
   string removes the property from every document Description.
   No packet: nothing to do (Info alone is valid). Malformed or
   unreadable packet: removed, so edited values are what viewers
   show instead of stale ones. Other resources stay untouched; with
   no document Description a new one is added for the insertions. */
function syncXmpMetadata(doc, values) {
  const packetInfo = readXmpPacket(doc);
  if (!packetInfo) return false;
  const packet = packetInfo.text;

  // [namespace, local name, value descriptor] — markup is built later,
  // once insertion prefixes are chosen for the target scope.
  const edits = [];
  const add = (ns, local, kind, value) => edits.push([ns, local, kind, value]);
  if ('title' in values) add('dc', 'title', 'alt', values.title || '');
  if ('author' in values) add('dc', 'creator', 'seq', values.author ? [values.author] : []);
  if ('subject' in values) add('dc', 'description', 'alt', values.subject || '');
  if ('keywords' in values) {
    const items = String(values.keywords || '').split(',').map((k) => k.trim()).filter(Boolean);
    add('pdf', 'Keywords', 'simple', items.join(', '));
    add('dc', 'subject', 'bag', items);
  }
  if ('creator' in values) add('xmp', 'CreatorTool', 'simple', values.creator || '');
  if ('producer' in values) add('pdf', 'Producer', 'simple', values.producer || '');
  if ('creationDate' in values) add('xmp', 'CreateDate', 'simple', values.creationDate || '');
  if ('modificationDate' in values) {
    add('xmp', 'ModifyDate', 'simple', values.modificationDate || '');
    add('xmp', 'MetadataDate', 'simple', values.modificationDate || '');
  }
  if (!edits.length) return false;

  const structure = parseXmpStructure(packet);
  if (!structure) {
    removeXmpPacket(doc, packetInfo);
    return true;
  }

  // Strip spans: every element/attribute copy of an edited property
  // in every document Description. Nothing outside them is touched.
  const editedKeys = new Set(edits.map(([ns, local]) => `${XMP_NAMESPACES[ns]}\n${local}`));
  const ops = [];
  for (const desc of structure.docDescriptions) {
    if (desc.knownAttrs) {
      for (const attr of desc.knownAttrs) {
        if (editedKeys.has(attr.key)) ops.push({ start: attr.start, end: attr.end, text: '' });
      }
    }
    if (desc.knownChildren) {
      for (const [key, copies] of desc.knownChildren) {
        if (!editedKeys.has(key)) continue;
        for (const child of copies) ops.push({ start: child.start, end: child.closeEnd, text: '' });
      }
    }
  }

  const hasInsertions = edits.some(([, , kind, value]) => (
    kind === 'seq' || kind === 'bag' ? value.length > 0 : Boolean(value)));
  if (hasInsertions) {
    const target = structure.docDescriptions[0] || null;
    const targetBindings = materializeBindings(
      target ? target.frame : structure.rdf.frame);

    // Choose a prefix per namespace that is either already bound to
    // the right URI in the target scope or free to declare on the
    // target element. A prefix bound only on a sibling Description,
    // or shadowed to another URI in the target, is never reused
    // undeclared — that produced unbound-prefix (malformed) packets.
    const chosen = {};
    const declarations = [];
    for (const ns of [...new Set([...edits.map(([n]) => n), 'rdf'])]) {
      const uri = XMP_NAMESPACES[ns];
      let picked = null;
      for (const [prefix, bound] of targetBindings) {
        if (prefix && bound === uri) { picked = prefix; break; }
      }
      if (!picked) {
        for (let attempt = 0; ; attempt += 1) {
          const candidate = attempt === 0 ? ns
            : attempt === 1 ? `arj${ns}` : `arj${ns}${attempt}`;
          if (!targetBindings.has(candidate)) { picked = candidate; break; }
        }
        declarations.push(` xmlns:${picked}="${uri}"`);
      }
      chosen[ns] = picked;
    }
    const p = chosen;
    const markupFor = ([ns, local, kind, value]) => {
      if (kind === 'alt') {
        return value ? `<${p[ns]}:${local}><${p.rdf}:Alt>`
          + `<${p.rdf}:li xml:lang="x-default">${xmlEscape(value)}</${p.rdf}:li>`
          + `</${p.rdf}:Alt></${p[ns]}:${local}>` : '';
      }
      if (kind === 'seq' || kind === 'bag') {
        if (!value.length) return '';
        const container = kind === 'seq' ? 'Seq' : 'Bag';
        return `<${p[ns]}:${local}><${p.rdf}:${container}>`
          + value.map((item) => `<${p.rdf}:li>${xmlEscape(item)}</${p.rdf}:li>`).join('')
          + `</${p.rdf}:${container}></${p[ns]}:${local}>`;
      }
      return value ? `<${p[ns]}:${local}>${xmlEscape(value)}</${p[ns]}:${local}>` : '';
    };
    const insertions = edits.map(markupFor).join('');
    const declarationText = declarations.join('');

    if (!target) {
      // No document Description yet: add one instead of writing the
      // document's metadata into another resource's Description.
      const desc = `<${p.rdf}:Description ${p.rdf}:about=""${declarationText}>`
        + `${insertions}</${p.rdf}:Description>`;
      if (structure.rdf.selfClosing) {
        ops.push({
          start: structure.rdf.openEnd - 1, end: structure.rdf.openEnd + 1,
          text: `>${desc}</${structure.rdf.qname}>`,
        });
      } else {
        ops.push({ start: structure.rdf.closeStart, end: structure.rdf.closeStart, text: desc });
      }
    } else if (target.selfClosing) {
      ops.push({
        start: target.openEnd - 1, end: target.openEnd + 1,
        text: `${declarationText}>${insertions}</${target.qname}>`,
      });
    } else {
      if (declarationText) {
        ops.push({ start: target.openEnd, end: target.openEnd, text: declarationText });
      }
      ops.push({ start: target.closeStart, end: target.closeStart, text: insertions });
    }
  }

  if (!ops.length) return false; // nothing in the packet to change
  ops.sort((a, b) => a.start - b.start || a.end - b.end);
  const parts = [];
  let cursor = 0;
  for (const op of ops) {
    if (op.start < cursor) { // overlapping spans: refuse to guess
      removeXmpPacket(doc, packetInfo);
      return true;
    }
    parts.push(packet.slice(cursor, op.start), op.text);
    cursor = op.end;
  }
  parts.push(packet.slice(cursor));
  const updated = parts.join('');

  // Never write a packet our own parser cannot read back.
  if (!parseXmpStructure(updated)) {
    removeXmpPacket(doc, packetInfo);
    return true;
  }
  // Write UTF-8 bytes explicitly: flateStream(string) encodes each
  // char code's low byte, which corrupts non-Latin-1 titles and
  // preserved properties into a malformed packet.
  const stream = doc.context.flateStream(Buffer.from(updated, 'utf8'), {
    Type: PDFName.of('Metadata'),
    Subtype: PDFName.of('XML'),
  });
  doc.catalog.set(PDFName.of('Metadata'), doc.context.register(stream));
  if (packetInfo.entry instanceof PDFRef) {
    try { doc.context.delete(packetInfo.entry); } catch { /* already gone */ }
  }
  return true;
}

function metadataOf(doc) {
  const safe = (fn) => { try { const v = fn(); return v == null ? '' : String(v); } catch { return ''; } };
  const date = (fn) => {
    try { const d = fn(); return d instanceof Date && !Number.isNaN(d.getTime()) ? d.toISOString() : ''; }
    catch { return ''; }
  };
  let keywords = [];
  try { keywords = doc.getKeywords() || []; } catch { keywords = []; }
  const info = {
    title: safe(() => doc.getTitle()),
    author: safe(() => doc.getAuthor()),
    subject: safe(() => doc.getSubject()),
    keywords: Array.isArray(keywords) ? keywords.join(', ') : String(keywords || ''),
    creator: safe(() => doc.getCreator()),
    producer: safe(() => doc.getProducer()),
    creationDate: date(() => doc.getCreationDate()),
    modificationDate: date(() => doc.getModificationDate()),
  };
  // XMP wins field by field when present: that is what viewers display.
  try {
    const packetInfo = readXmpPacket(doc);
    const xmp = packetInfo ? xmpFields(packetInfo.text) : null;
    if (xmp) {
      for (const key of Object.keys(info)) {
        if (xmp[key] != null) info[key] = xmp[key];
      }
    }
  } catch { /* Info dictionary values stand */ }
  return info;
}

async function inspect(bytes, label) {
  const doc = await loadPdf(bytes, label);
  const pages = doc.getPages().map((page, i) => {
    const size = page.getSize();
    return {
      page: i + 1,
      width: Math.round(size.width * 10) / 10,
      height: Math.round(size.height * 10) / 10,
      rotation: ((page.getRotation().angle % 360) + 360) % 360,
    };
  });
  return { pageCount: doc.getPageCount(), sizeBytes: bytes.length, metadata: metadataOf(doc), pages };
}

async function merge(list) {
  if (!Array.isArray(list) || list.length < 2) fail('Choose at least two PDF files to merge.');
  if (list.length > MAX_MERGE_FILES) fail(`Merge supports at most ${MAX_MERGE_FILES} files at once.`);
  const totalBytes = list.reduce((sum, item) => sum + ((item && item.bytes && item.bytes.length) || 0), 0);
  if (totalBytes > MAX_TOTAL_BYTES) {
    fail(`Selected files total more than the ${Math.round(MAX_TOTAL_BYTES / (1024 * 1024))} MB combined limit. Merge fewer or smaller files at a time.`);
  }
  const out = await PDFDocument.create();
  let total = 0;
  for (const item of list) {
    const doc = await loadPdf(item.bytes, item.name || 'A selected file');
    total += doc.getPageCount();
    if (total > MAX_PAGES) fail(`Merged result would exceed ${MAX_PAGES} pages.`);
    const copied = await out.copyPages(doc, doc.getPageIndices());
    for (const page of copied) out.addPage(page);
  }
  out.setProducer('ARJO PDF');
  out.setCreator('ARJO PDF');
  out.setModificationDate(new Date());
  return { bytes: await out.save({ useObjectStreams: true }), pageCount: out.getPageCount() };
}

async function buildFromPages(doc, indices) {
  const out = await PDFDocument.create();
  const copied = await out.copyPages(doc, indices);
  for (const page of copied) out.addPage(page);
  const meta = metadataOf(doc);
  if (meta.title) out.setTitle(meta.title);
  if (meta.author) out.setAuthor(meta.author);
  if (meta.subject) out.setSubject(meta.subject);
  if (meta.keywords) out.setKeywords([meta.keywords]);
  if (meta.creator) out.setCreator(meta.creator);
  out.setProducer('ARJO PDF');
  out.setModificationDate(new Date());
  return out;
}

/* mode: 'ranges' one file per comma group, 'single' one file with all
   selected pages, 'each' one file per page. */
async function split(bytes, spec, mode, baseName) {
  const doc = await loadPdf(bytes, baseName || 'This PDF');
  const count = doc.getPageCount();
  const stem = String(baseName || 'document').replace(/\.pdf$/i, '').replace(/[^\w.-]+/g, '_') || 'document';
  let groups;
  if (mode === 'each') {
    const indices = parsePageSpec(spec, count);
    groups = indices.map((i) => [i]);
  } else if (mode === 'single') {
    groups = [parsePageSpec(spec, count)];
  } else if (mode === 'ranges' || mode == null) {
    groups = parseRangeGroups(spec, count);
  } else {
    fail(`Unknown split mode "${mode}".`);
  }
  const totalSelected = groups.reduce((sum, g) => sum + g.length, 0);
  if (groups.length > MAX_PAGES || totalSelected > MAX_PAGES) {
    fail(`Split would create more than ${MAX_PAGES} pages of output.`);
  }
  const results = [];
  const usedNames = new Set();
  for (const group of groups) {
    const out = await buildFromPages(doc, group);
    // Label the pages actually in the group as compact runs, so a
    // non-contiguous group ("1,3" -> pages-1+3) cannot collide with
    // the contiguous range covering the same span ("1-3").
    let label;
    if (group.length === 1) {
      label = `page-${group[0] + 1}`;
    } else {
      const runs = [];
      let runStart = group[0];
      let previous = group[0];
      for (const index of group.slice(1)) {
        if (index === previous + 1) { previous = index; continue; }
        runs.push(runStart === previous ? `${runStart + 1}` : `${runStart + 1}-${previous + 1}`);
        runStart = index; previous = index;
      }
      runs.push(runStart === previous ? `${runStart + 1}` : `${runStart + 1}-${previous + 1}`);
      label = `pages-${runs.join('+')}`;
    }
    // Duplicate ranges ("1-2,1-2") are legitimate output; give repeats
    // a numeric suffix instead of the same file name twice, which the
    // writer would have to reject (or worse, overwrite).
    let name = `${stem}-${label}.pdf`;
    for (let suffix = 2; usedNames.has(name.toLowerCase()); suffix += 1) {
      name = `${stem}-${label}-${suffix}.pdf`;
    }
    usedNames.add(name.toLowerCase());
    results.push({
      name,
      bytes: await out.save({ useObjectStreams: true }),
      pageCount: group.length,
      pages: group.map((i) => i + 1),
    });
  }
  return results;
}

/* Keep / reorder / duplicate pages exactly as listed, e.g. "3,1,2,2". */
async function reorder(bytes, spec, label) {
  const doc = await loadPdf(bytes, label || 'This PDF');
  const indices = parsePageSpec(spec, doc.getPageCount(), { allowDuplicates: true });
  const out = await buildFromPages(doc, indices);
  return { bytes: await out.save({ useObjectStreams: true }), pageCount: indices.length };
}

async function rotate(bytes, spec, angle, label) {
  const turn = Number(angle);
  if (![90, 180, 270, -90, -180, -270].includes(turn)) {
    fail('Rotation must be 90, 180 or 270 degrees.');
  }
  const doc = await loadPdf(bytes, label || 'This PDF');
  const indices = parsePageSpec(spec, doc.getPageCount());
  for (const i of indices) {
    const page = doc.getPage(i);
    const current = page.getRotation().angle;
    page.setRotation(degrees(((current + turn) % 360 + 360) % 360));
  }
  const modified = new Date();
  doc.setModificationDate(modified);
  syncXmpMetadata(doc, { modificationDate: modified.toISOString() });
  return { bytes: await doc.save({ useObjectStreams: true }), pageCount: doc.getPageCount(), rotated: indices.length };
}

async function setMetadata(bytes, fields, label) {
  const doc = await loadPdf(bytes, label || 'This PDF');
  const f = fields || {};
  const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max || 500);
  // Only fields the caller actually sent are changed, in both the Info
  // dictionary and the XMP packet; unmentioned fields keep their values
  // in both places.
  const synced = {};
  if ('title' in f) { synced.title = clean(f.title); doc.setTitle(synced.title); }
  if ('author' in f) { synced.author = clean(f.author); doc.setAuthor(synced.author); }
  if ('subject' in f) { synced.subject = clean(f.subject, 1000); doc.setSubject(synced.subject); }
  if ('keywords' in f) {
    const list = String(f.keywords || '').split(',').map((k) => clean(k, 100)).filter(Boolean).slice(0, 50);
    // pdf-lib joins keyword arrays with spaces, losing the separators the
    // user typed; store one comma-joined string so read-back is faithful.
    doc.setKeywords(list.length ? [list.join(', ')] : []);
    synced.keywords = list.join(', ');
  }
  if ('creator' in f) { synced.creator = clean(f.creator); doc.setCreator(synced.creator); }
  const modified = new Date();
  doc.setProducer('ARJO PDF');
  doc.setModificationDate(modified);
  synced.producer = 'ARJO PDF';
  synced.modificationDate = modified.toISOString();
  syncXmpMetadata(doc, synced);
  return { bytes: await doc.save({ useObjectStreams: true }), metadata: metadataOf(doc) };
}

/* Re-save with object streams. This removes redundant structure but does
   not recompress images, so the result can occasionally be larger; the
   caller is told both sizes and nothing is hidden. */
async function compress(bytes, options, label) {
  const doc = await loadPdf(bytes, label || 'This PDF');
  const modified = new Date();
  if (options && options.removeMetadata) {
    doc.setTitle(''); doc.setAuthor(''); doc.setSubject('');
    doc.setKeywords([]); doc.setCreator('');
    // Stripping must take the XMP packet with it: it repeats the same
    // descriptive fields (and more), and viewers prefer it.
    const packetInfo = readXmpPacket(doc);
    if (packetInfo) removeXmpPacket(doc, packetInfo);
  }
  doc.setProducer('ARJO PDF');
  doc.setModificationDate(modified);
  if (!(options && options.removeMetadata)) {
    syncXmpMetadata(doc, { producer: 'ARJO PDF', modificationDate: modified.toISOString() });
  }
  const out = await doc.save({ useObjectStreams: true, addDefaultPage: false });
  return {
    bytes: out,
    pageCount: doc.getPageCount(),
    beforeBytes: bytes.length,
    afterBytes: out.length,
    savedBytes: bytes.length - out.length,
  };
}

const WATERMARK_COLORS = {
  red: rgb(0.78, 0.05, 0.08),
  gold: rgb(0.72, 0.52, 0.05),
  black: rgb(0.08, 0.08, 0.08),
  gray: rgb(0.45, 0.45, 0.45),
};

/* Standard PDF fonts encode WinAnsi; report any characters we must drop. */
function winAnsiSafe(text) {
  let dropped = 0;
  const out = [...String(text)].filter((ch) => {
    const code = ch.codePointAt(0);
    const ok = (code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff)
      || [0x20ac, 0x2013, 0x2014, 0x2018, 0x2019, 0x201c, 0x201d, 0x2026].includes(code);
    if (!ok) dropped += 1;
    return ok;
  }).join('');
  return { text: out, dropped };
}

/* Visible page box. getSize() reports the MediaBox size, but viewers
   clip to the CropBox, whose origin need not be (0, 0); stamping against
   the MediaBox can place text outside the visible page. A CropBox that
   extends past the MediaBox is visible only where the two overlap. */
function pageBox(page) {
  const valid = (box) => box && [box.x, box.y, box.width, box.height].every(Number.isFinite)
    && box.width > 0 && box.height > 0;
  let crop = null;
  let media = null;
  try { crop = page.getCropBox(); } catch { /* fall through */ }
  try { media = page.getMediaBox(); } catch { /* fall through */ }
  if (valid(crop) && valid(media)) {
    const x = Math.max(crop.x, media.x);
    const y = Math.max(crop.y, media.y);
    const width = Math.min(crop.x + crop.width, media.x + media.width) - x;
    const height = Math.min(crop.y + crop.height, media.y + media.height) - y;
    if (width > 0 && height > 0) return { x, y, width, height };
    return crop;
  }
  if (valid(crop)) return crop;
  if (valid(media)) return media;
  const { width, height } = page.getSize();
  return { x: 0, y: 0, width, height };
}

/* Page /Rotate, normalized to a multiple of 90. Viewers rotate the page
   clockwise by this angle for display, so content drawn in unrotated
   user space appears turned by the same amount: a horizontal header on
   a /Rotate 90 page reads top-to-bottom down one side, and fitting it
   against the unrotated width/height fits the wrong axes entirely.
   Stamps are therefore laid out in displayed coordinates (u right,
   v up, origin at the displayed CropBox lower-left; width/height swap
   for 90/270) and mapped back into user space for drawing. A displayed
   text angle A needs user-space rotation A + /Rotate, because the
   viewer then turns it clockwise by /Rotate back to A. */
function pageRotation(page) {
  let angle = 0;
  try { angle = Number(page.getRotation().angle) || 0; } catch { angle = 0; }
  return ((Math.round(angle / 90) * 90) % 360 + 360) % 360;
}

function displayedBox(box, rotation) {
  return rotation === 90 || rotation === 270
    ? { width: box.height, height: box.width }
    : { width: box.width, height: box.height };
}

/* Displayed point (u, v) -> unrotated user-space point, for a CropBox
   at (box.x, box.y) sized box.width x box.height. */
function displayedToUser(box, rotation, u, v) {
  if (rotation === 90) return { x: box.x + box.width - v, y: box.y + u };
  if (rotation === 180) return { x: box.x + box.width - u, y: box.y + box.height - v };
  if (rotation === 270) return { x: box.x + v, y: box.y + box.height - u };
  return { x: box.x + u, y: box.y + v };
}

/* Conservative glyph box relative to the baseline, in ems: Helvetica-Bold
   ascends 0.718em and descends 0.207em, so 0.75/0.25 covers every glyph. */
const TEXT_ASCENT_EM = 0.75;
const TEXT_DESCENT_EM = 0.25;

/* Largest size <= requested whose rotated glyph box fits inside the page
   box minus margins. The rotated box is textWidth x 1em, so its axis-aligned
   extent is (w*|cos| + h*|sin|) by (w*|sin| + h*|cos|). Fitting only the
   text length against the page diagonal clips at shallow/steep angles and
   ignores glyph height; there is deliberately no minimum-size floor, since
   a floor reintroduces clipping on small pages or long text. */
function fittedTextSize(font, text, requested, box, angleDeg, marginX, marginY) {
  const unitWidth = font.widthOfTextAtSize(text, 1);
  const rad = (angleDeg * Math.PI) / 180;
  const cos = Math.abs(Math.cos(rad));
  const sin = Math.abs(Math.sin(rad));
  const availWidth = Math.max(1, box.width - 2 * marginX);
  const availHeight = Math.max(1, box.height - 2 * marginY);
  const byWidth = availWidth / (unitWidth * cos + sin);
  const byHeight = availHeight / (unitWidth * sin + cos);
  const fitted = Math.min(requested, byWidth, byHeight);
  return Number.isFinite(fitted) && fitted > 0 ? fitted : requested;
}

async function watermark(bytes, options, label) {
  const opts = options || {};
  const rawText = String(opts.text || '').trim();
  if (!rawText) fail('Enter watermark text first.');
  if (rawText.length > 120) fail('Watermark text is limited to 120 characters.');
  const { text, dropped } = winAnsiSafe(rawText);
  if (!text.trim()) fail('Watermark text contains no characters the standard PDF font can draw. Use Latin letters or numbers.');
  const rawSize = Number(opts.size);
  const size = Math.min(200, Math.max(8, Number.isFinite(rawSize) && rawSize ? rawSize : 48));
  const rawOpacity = Number(opts.opacity == null ? 0.25 : opts.opacity);
  const opacity = Math.min(1, Math.max(0.05, Number.isFinite(rawOpacity) ? rawOpacity : 0.25));
  const rawAngle = Number(opts.angle == null ? 45 : opts.angle);
  const angle = Math.min(90, Math.max(-90, Number.isFinite(rawAngle) ? rawAngle : 45));
  const color = WATERMARK_COLORS[opts.color] || WATERMARK_COLORS.red;
  const position = ['diagonal', 'header', 'footer'].includes(opts.position) ? opts.position : 'diagonal';

  const doc = await loadPdf(bytes, label || 'This PDF');
  const font = await doc.embedFont(StandardFonts.HelveticaBold);
  const indices = parsePageSpec(opts.pages, doc.getPageCount());
  for (const i of indices) {
    const page = doc.getPage(i);
    const box = pageBox(page);
    const rotation = pageRotation(page);
    // Fit and place against the page as displayed (CropBox as turned by
    // /Rotate), so a header sits at the displayed top reading left to
    // right and a diagonal keeps its requested displayed angle, instead
    // of running sideways along an edge or clipping on swapped axes.
    const view = displayedBox(box, rotation);
    const margin = Math.min(24, view.width / 8, view.height / 8);
    const rot = position === 'diagonal' ? angle : 0;
    const effSize = fittedTextSize(font, text, size, view, rot, margin, margin);
    const textWidth = font.widthOfTextAtSize(text, effSize);
    let u; let v;
    if (position === 'diagonal') {
      // Center the glyph box (not just the baseline) on the page center.
      const rad = (angle * Math.PI) / 180;
      const localCenterY = ((TEXT_ASCENT_EM - TEXT_DESCENT_EM) / 2) * effSize;
      u = view.width / 2 - (textWidth / 2) * Math.cos(rad) + localCenterY * Math.sin(rad);
      v = view.height / 2 - (textWidth / 2) * Math.sin(rad) - localCenterY * Math.cos(rad);
    } else if (position === 'header') {
      u = (view.width - textWidth) / 2;
      v = view.height - margin - TEXT_ASCENT_EM * effSize;
    } else {
      u = (view.width - textWidth) / 2;
      v = margin + TEXT_DESCENT_EM * effSize;
    }
    const { x, y } = displayedToUser(box, rotation, u, v);
    page.drawText(text, {
      x, y, size: effSize, font, color, opacity, rotate: degrees(rot + rotation),
    });
  }
  const modified = new Date();
  doc.setModificationDate(modified);
  syncXmpMetadata(doc, { modificationDate: modified.toISOString() });
  return {
    bytes: await doc.save({ useObjectStreams: true }),
    pageCount: doc.getPageCount(),
    stamped: indices.length,
    droppedCharacters: dropped,
  };
}

async function pageNumbers(bytes, options, label) {
  const opts = options || {};
  const rawStart = Number(opts.startAt);
  const startAt = opts.startAt == null || !Number.isFinite(rawStart)
    ? 1 : Math.max(0, Math.min(100000, Math.floor(rawStart)));
  const format = ['plain', 'of', 'dash'].includes(opts.format) ? opts.format : 'of';
  const position = ['footer-center', 'footer-right', 'header-center', 'header-right'].includes(opts.position)
    ? opts.position : 'footer-center';
  const size = Math.min(36, Math.max(7, Number(opts.size) || 11));
  const doc = await loadPdf(bytes, label || 'This PDF');
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const indices = parsePageSpec(opts.pages, doc.getPageCount());
  const total = doc.getPageCount();
  indices.forEach((pageIndex, order) => {
    const page = doc.getPage(pageIndex);
    const box = pageBox(page);
    const rotation = pageRotation(page);
    // Same displayed-coordinate rule as the watermark: fit and place
    // against the page as displayed (CropBox as turned by /Rotate), so
    // a footer sits at the displayed bottom reading left to right on
    // rotated pages, instead of running sideways along an edge or
    // fitting the swapped unrotated axes.
    const view = displayedBox(box, rotation);
    const marginX = Math.min(36, view.width / 8);
    const marginY = Math.min(28, view.height / 8);
    const n = startAt + order;
    const text = format === 'plain' ? String(n) : format === 'dash' ? `- ${n} -` : `${n} / ${total}`;
    // Same fit rule as the watermark: shrink instead of clipping on
    // narrow/short pages or pages whose CropBox is offset.
    const effSize = fittedTextSize(font, text, size, view, 0, marginX, marginY);
    const textWidth = font.widthOfTextAtSize(text, effSize);
    const u = position.endsWith('right')
      ? view.width - marginX - textWidth
      : (view.width - textWidth) / 2;
    const v = position.startsWith('header')
      ? view.height - marginY - TEXT_ASCENT_EM * effSize
      : marginY + TEXT_DESCENT_EM * effSize;
    const { x, y } = displayedToUser(box, rotation, u, v);
    page.drawText(text, {
      x, y, size: effSize, font, color: rgb(0.15, 0.15, 0.15), rotate: degrees(rotation),
    });
  });
  const modified = new Date();
  doc.setModificationDate(modified);
  syncXmpMetadata(doc, { modificationDate: modified.toISOString() });
  return { bytes: await doc.save({ useObjectStreams: true }), pageCount: total, stamped: indices.length };
}

/* ---- Text extraction -------------------------------------------------
   Reads the text-showing operators (Tj, TJ, ', ") from each page content
   stream in page order, following Form XObjects invoked with Do. This is
   real extraction of embedded text; scanned image PDFs contain no text
   operators and correctly yield empty text. Fonts with custom encodings
   can produce imperfect characters.

   Tagged PDFs wrap text in marked content (/Span <</Lang (en-US)>> BDC
   ... EMC). The property dictionary is not page text: treating its
   strings as shown text glued "en-US" and figure descriptions onto the
   extracted text. So operands are tracked properly and only strings
   actually shown by a text operator are emitted. Marked-content rules:
   - /ActualText replaces the enclosed glyphs (it is the text meant for
     extraction and copy/paste), it is not added to them.
   - /Artifact content (page furniture: headers, folios, watermarks) is
     not document text and is skipped.
   - /Alt, /Lang, /E and other properties are never emitted as text.
   Comments and inline-image data are skipped for the same reason:
   bytes that are not shown must not become extracted text. */
const MAX_CONTENT_STREAM_BYTES = 64 * 1024 * 1024;

function decodeLiteralString(raw) {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch !== '\\') { out += ch; continue; }
    const next = raw[i + 1];
    if (next == null) break;
    if (next === 'n') { out += '\n'; i += 1; }
    else if (next === 'r') { out += '\r'; i += 1; }
    else if (next === 't') { out += '\t'; i += 1; }
    else if (next === 'b' || next === 'f') { out += ' '; i += 1; }
    else if (next === '(' || next === ')' || next === '\\') { out += next; i += 1; }
    else if (/[0-7]/.test(next)) {
      let oct = next; let j = i + 2;
      while (j < raw.length && oct.length < 3 && /[0-7]/.test(raw[j])) { oct += raw[j]; j += 1; }
      out += String.fromCharCode(parseInt(oct, 8) & 0xff);
      i = j - 1;
    } else if (next === '\n' || next === '\r') {
      i += 1; if (next === '\r' && raw[i + 1] === '\n') i += 1;
    } else { out += next; i += 1; }
  }
  return out;
}

function decodeHexString(hex) {
  const clean = hex.replace(/\s+/g, '');
  const padded = clean.length % 2 ? `${clean}0` : clean;
  const buf = Buffer.from(padded, 'hex');
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    let out = '';
    for (let i = 2; i + 1 < buf.length; i += 2) out += String.fromCharCode(buf.readUInt16BE(i));
    return out;
  }
  // Two-byte codes without a BOM are common for embedded CID fonts; only
  // accept that reading when it looks like printable text.
  if (buf.length >= 4 && buf.length % 2 === 0) {
    let wide = '';
    let printable = true;
    for (let i = 0; i < buf.length; i += 2) {
      const code = buf.readUInt16BE(i);
      if (code < 0x20 || code > 0x2fff) { printable = false; break; }
      wide += String.fromCharCode(code);
    }
    if (printable && /[A-Za-z0-9 ]/.test(wide)) return wide;
  }
  return buf.toString('latin1');
}

/* ActualText is a PDF text string: usually UTF-16BE with a BOM when it
   holds anything beyond Latin-1. Literal-string decoding above yields
   one character per byte, so decode the BOM form here. */
function decodeTextStringValue(value) {
  const text = String(value == null ? '' : value);
  if (text.length >= 2 && text.charCodeAt(0) === 0xfe && text.charCodeAt(1) === 0xff) {
    let out = '';
    for (let i = 2; i + 1 < text.length; i += 2) {
      out += String.fromCharCode((text.charCodeAt(i) << 8) | text.charCodeAt(i + 1));
    }
    return out;
  }
  if (text.length >= 2 && text.charCodeAt(0) === 0xff && text.charCodeAt(1) === 0xfe) {
    let out = '';
    for (let i = 2; i + 1 < text.length; i += 2) {
      out += String.fromCharCode((text.charCodeAt(i + 1) << 8) | text.charCodeAt(i));
    }
    return out;
  }
  return text;
}

function createTextExtractor() {
  // One frame per marked-content sequence; the root frame is the page.
  const frames = [{ buffer: [], actualText: null, suppress: false }];
  let totalChars = 0;
  const top = () => frames[frames.length - 1];

  function emit(text) {
    if (!text || top().suppress) return;
    totalChars += text.length;
    if (totalChars > MAX_EXTRACTED_CHARS) {
      fail('Extracted text is larger than the 50 MB limit. Split the PDF and extract it in parts.');
    }
    top().buffer.push(text);
  }
  function newline() {
    if (top().suppress) return;
    const buffer = top().buffer;
    if (!buffer.length || !buffer[buffer.length - 1].endsWith('\n')) buffer.push('\n');
  }
  function lastChar() {
    const buffer = top().buffer;
    for (let i = buffer.length - 1; i >= 0; i -= 1) {
      if (buffer[i]) return buffer[i][buffer[i].length - 1];
    }
    return '';
  }
  function popFrame() {
    if (frames.length <= 1) return;
    const frame = frames.pop();
    if (frame.actualText != null) {
      // Replacement text, emitted once in place of the enclosed glyphs,
      // unless an enclosing artifact/ActualText already suppresses it.
      if (!top().suppress && frame.actualText) {
        totalChars += frame.actualText.length;
        if (totalChars > MAX_EXTRACTED_CHARS) {
          fail('Extracted text is larger than the 50 MB limit. Split the PDF and extract it in parts.');
        }
        top().buffer.push(frame.actualText);
      }
    } else if (!frame.suppress) {
      const joined = frame.buffer.join('');
      if (joined) top().buffer.push(joined);
    }
  }

  function process(content, env, depth, path) {
    const src = String(content || '');
    if (src.length > MAX_CONTENT_STREAM_BYTES) {
      fail('A page content stream is larger than the 64 MB limit and cannot be extracted safely.');
    }
    const environment = env || {};
    let i = 0;
    let operands = [];

    const skipSpaceAndComments = () => {
      for (;;) {
        while (i < src.length && /[\0\t\n\f\r ]/.test(src[i])) i += 1;
        if (src[i] === '%') {
          while (i < src.length && src[i] !== '\n' && src[i] !== '\r') i += 1;
          continue;
        }
        return;
      }
    };

    function readLiteralString() {
      // src[i] === '('; unescaped balanced parentheses are part of the text.
      let depthParen = 1;
      let raw = '';
      i += 1;
      while (i < src.length && depthParen > 0) {
        const c = src[i];
        if (c === '\\' && i + 1 < src.length) { raw += c + src[i + 1]; i += 2; continue; }
        if (c === '(') { depthParen += 1; raw += c; i += 1; continue; }
        if (c === ')') {
          depthParen -= 1; i += 1;
          if (depthParen > 0) raw += c;
          continue;
        }
        raw += c; i += 1;
      }
      return { kind: 'string', value: decodeLiteralString(raw) };
    }

    function readToken(depthNest) {
      skipSpaceAndComments();
      if (i >= src.length) return null;
      const ch = src[i];
      if (ch === '(') return readLiteralString();
      if (ch === '<' && src[i + 1] === '<') {
        i += 2;
        const entries = {};
        if (depthNest > 20) return { kind: 'dict', entries };
        for (;;) {
          skipSpaceAndComments();
          if (i >= src.length) break;
          if (src[i] === '>' && src[i + 1] === '>') { i += 2; break; }
          const key = readToken(depthNest + 1);
          if (!key) break;
          if (key.kind !== 'name') continue; // tolerate stray ref parts etc.
          const value = readToken(depthNest + 1);
          if (value) entries[key.value] = value;
        }
        return { kind: 'dict', entries };
      }
      if (ch === '<') {
        const end = src.indexOf('>', i + 1);
        if (end < 0) { i = src.length; return null; }
        const hex = src.slice(i + 1, end);
        i = end + 1;
        return { kind: 'string', value: /^[0-9A-Fa-f\s]*$/.test(hex) ? decodeHexString(hex) : '' };
      }
      if (ch === '[') {
        i += 1;
        const items = [];
        if (depthNest > 20) return { kind: 'array', items };
        for (;;) {
          skipSpaceAndComments();
          if (i >= src.length) break;
          if (src[i] === ']') { i += 1; break; }
          const item = readToken(depthNest + 1);
          if (!item) break;
          items.push(item);
        }
        return { kind: 'array', items };
      }
      if (ch === ']' || (ch === '>' && src[i + 1] === '>')) {
        // Stray closer outside its container: hand it back so container
        // parsers above can stop; at top level it is simply ignored.
        const token = { kind: 'closer', value: ch === ']' ? ']' : '>>' };
        i += ch === ']' ? 1 : 2;
        return token;
      }
      if (ch === '/') {
        const m = src.slice(i).match(/^\/([^\s\[\]<>()/%]*)/);
        i += m[0].length;
        const name = m[1].replace(/#([0-9A-Fa-f]{2})/g,
          (_, hex) => String.fromCharCode(parseInt(hex, 16)));
        return { kind: 'name', value: name };
      }
      const rest = src.slice(i);
      let m = rest.match(/^[+-]?(?:\d+\.\d*|\.\d+|\d+)(?=[\s\[\]<>()/%]|$)/);
      if (m) { i += m[0].length; return { kind: 'number', value: Number(m[0]) }; }
      m = rest.match(/^[^\s\[\]<>()/%]+/);
      if (m) {
        i += m[0].length;
        if (m[0] === 'true' || m[0] === 'false') return { kind: 'bool', value: m[0] === 'true' };
        if (m[0] === 'null') return { kind: 'null', value: null };
        return { kind: 'word', value: m[0] };
      }
      i += 1;
      return { kind: 'word', value: ch };
    }

    function skipInlineImage() {
      // BI ... ID <binary data> EI. The image dictionary is name/value
      // pairs terminated by the ID operator; one whitespace byte follows,
      // then raw data up to a whitespace-delimited EI.
      for (;;) {
        const token = readToken(0);
        if (!token) return;
        if (token.kind === 'word' && token.value === 'ID') break;
      }
      if (src[i] === '\r' && src[i + 1] === '\n') i += 2;
      else if (/[\0\t\n\f\r ]/.test(src[i] || '')) i += 1;
      const end = src.slice(i).search(/(?:^|[\0\t\n\f\r ])EI(?=[\0\t\n\f\r \[\]<>()/%]|$)/);
      if (end < 0) { i = src.length; return; }
      const eiIndex = src.indexOf('EI', i + end);
      i = eiIndex + 2;
    }

    const stringOperand = () => {
      for (let k = operands.length - 1; k >= 0; k -= 1) {
        if (operands[k].kind === 'string') return operands[k].value;
      }
      return null;
    };

    for (;;) {
      const token = readToken(0);
      if (!token) break;
      if (token.kind !== 'word') {
        if (token.kind !== 'closer') operands.push(token);
        continue;
      }
      const op = token.value;
      if (op === 'BI') { skipInlineImage(); operands = []; continue; }
      if (op === 'Tj') {
        const text = stringOperand();
        if (text != null) emit(text);
      } else if (op === 'TJ') {
        const array = operands.find((o) => o.kind === 'array');
        if (array) {
          for (const item of array.items) {
            if (item.kind === 'string') emit(item.value);
            else if (item.kind === 'number' && item.value < -180) {
              // Large negative TJ adjustments mark word gaps.
              const last = lastChar();
              if (last && last !== ' ' && last !== '\n') emit(' ');
            }
          }
        }
      } else if (op === "'" || op === '"') {
        // ' and " move to the next line, then show the string.
        const text = stringOperand();
        newline();
        if (text != null) emit(text);
      } else if (op === 'Td' || op === 'TD' || op === 'T*' || op === 'ET') {
        newline();
      } else if (op === 'BDC' || op === 'BMC') {
        const tag = operands.find((o) => o.kind === 'name');
        let props = null;
        if (op === 'BDC') {
          const dict = operands.find((o) => o.kind === 'dict');
          const propName = operands.filter((o) => o.kind === 'name')[1];
          if (dict) {
            const actual = dict.entries.ActualText;
            props = {
              actualText: actual && actual.kind === 'string'
                ? decodeTextStringValue(actual.value) : null,
            };
          } else if (propName && environment.properties
            && environment.properties[propName.value]) {
            props = environment.properties[propName.value];
          }
        }
        const actualText = props && props.actualText != null ? props.actualText : null;
        const artifact = Boolean(tag && tag.value === 'Artifact');
        frames.push({
          buffer: [],
          actualText,
          suppress: top().suppress || artifact || actualText != null,
        });
      } else if (op === 'EMC') {
        popFrame();
      } else if (op === 'Do') {
        const name = operands.find((o) => o.kind === 'name');
        if (name && environment.resolveXObject && depth < 10) {
          const target = environment.resolveXObject(name.value);
          if (target && target.content != null && !path.has(target.key)) {
            path.add(target.key);
            try {
              process(target.content, target.env || environment, depth + 1, path);
            } finally {
              path.delete(target.key);
            }
          }
        }
      }
      // Every operator consumes its operands; strings that no text
      // operator showed are discarded, never emitted.
      operands = [];
    }
  }

  function finish() {
    while (frames.length > 1) popFrame();
    return frames[0].buffer.join('')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  return { process: (content, env) => process(content, env, 0, new Set()), finish };
}

function textFromContentStream(content, options) {
  const extractor = createTextExtractor();
  extractor.process(content, options || {});
  return extractor.finish();
}

function streamText(stream) {
  const bytes = decodeStreamBytes(stream, MAX_CONTENT_STREAM_BYTES);
  if (!bytes) {
    fail('A page content stream could not be decoded, so its text cannot be extracted reliably. '
      + 'The PDF may be damaged or use an unsupported stream filter.');
  }
  return bytes.toString('latin1');
}

/* Resources for one content stream: named marked-content property lists
   (which can carry ActualText) and Form XObjects invoked with Do. */
function resourceEnvironment(doc, resources, fallback) {
  const environment = { properties: {}, resolveXObject: null };
  if (!(resources instanceof PDFDict)) return fallback || environment;
  try {
    const properties = resources.lookup(PDFName.of('Properties'));
    if (properties instanceof PDFDict) {
      for (const [key, value] of properties.entries()) {
        const dict = doc.context.lookup(value);
        if (!(dict instanceof PDFDict)) continue;
        const actual = dict.lookup(PDFName.of('ActualText'));
        environment.properties[key.decodeText()] = {
          actualText: actual instanceof PDFString || actual instanceof PDFHexString
            ? decodeTextStringValue(actual.decodeText()) : null,
        };
      }
    }
  } catch { /* named properties are optional */ }
  environment.resolveXObject = (name) => {
    try {
      const xobjects = resources.lookup(PDFName.of('XObject'));
      if (!(xobjects instanceof PDFDict)) return null;
      const entry = xobjects.get(PDFName.of(name));
      if (!entry) return null;
      const stream = doc.context.lookup(entry);
      if (!(stream instanceof PDFStream)) return null;
      const subtype = stream.dict.lookup(PDFName.of('Subtype'));
      if (!subtype || subtype.decodeText() !== 'Form') return null;
      const formResources = stream.dict.lookup(PDFName.of('Resources'));
      return {
        key: entry instanceof PDFRef ? `ref:${entry.objectNumber}:${entry.generationNumber}` : stream,
        content: streamText(stream),
        env: formResources instanceof PDFDict
          ? resourceEnvironment(doc, formResources, environment)
          : environment,
      };
    } catch (err) {
      if (err && err.code === 'ARJO_PDF') throw err;
      return null;
    }
  };
  return environment;
}

async function extractText(bytes, label) {
  const doc = await loadPdf(bytes, label || 'This PDF');
  const pageTexts = [];
  let totalChars = 0;
  for (const page of doc.getPages()) {
    const extractor = createTextExtractor();
    const environment = resourceEnvironment(doc, page.node.Resources());
    const contents = page.node.Contents();
    const resolved = contents ? doc.context.lookup(contents) : null;
    if (resolved instanceof PDFArray) {
      for (let i = 0; i < resolved.size(); i += 1) {
        const part = doc.context.lookup(resolved.get(i));
        if (part instanceof PDFStream) extractor.process(streamText(part), environment);
      }
    } else if (resolved instanceof PDFStream) {
      extractor.process(streamText(resolved), environment);
    }
    const pageText = extractor.finish();
    totalChars += pageText.length;
    if (totalChars > MAX_EXTRACTED_CHARS) {
      fail('Extracted text is larger than the 50 MB limit. Split the PDF and extract it in parts.');
    }
    pageTexts.push(pageText);
  }
  const text = pageTexts
    .join('\n\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return {
    text,
    pageCount: doc.getPageCount(),
    pagesWithText: pageTexts.filter(Boolean).length,
    characters: text.length,
    pageTexts,
  };
}

/* Create a clean multi-page PDF from plain text (word wrapped). */
async function textToPdf(text, options) {
  const opts = options || {};
  const raw = String(text == null ? '' : text);
  if (!raw.trim()) fail('Enter some text first.');
  if (raw.length > 500000) fail('Text is limited to 500,000 characters.');
  const size = Math.min(28, Math.max(8, Number(opts.size) || 12));
  const titleSafe = winAnsiSafe(String(opts.title || 'Document'));
  const title = titleSafe.text.slice(0, 200) || 'Document';
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const pageWidth = 595.28; const pageHeight = 841.89; const margin = 56;
  const maxWidth = pageWidth - margin * 2;
  const lineHeight = size * 1.45;
  let page = doc.addPage([pageWidth, pageHeight]);
  let y = pageHeight - margin;
  const newPage = () => { page = doc.addPage([pageWidth, pageHeight]); y = pageHeight - margin; };
  let dropped = opts.title ? titleSafe.dropped : 0;
  if (opts.title) {
    // Wrap (and break) long titles so they never run off the page.
    const titleSize = size + 6;
    const titleWords = title.split(/\s+/).filter(Boolean);
    let titleLine = '';
    const drawTitleLine = (value) => {
      if (y < margin) newPage();
      page.drawText(value, { x: margin, y, size: titleSize, font: bold, color: rgb(0.62, 0.04, 0.06) });
      y -= titleSize * 1.35;
    };
    for (const word of titleWords) {
      const trial = titleLine ? `${titleLine} ${word}` : word;
      if (bold.widthOfTextAtSize(trial, titleSize) <= maxWidth) { titleLine = trial; continue; }
      if (titleLine) drawTitleLine(titleLine);
      if (bold.widthOfTextAtSize(word, titleSize) > maxWidth) {
        let chunk = '';
        for (const ch of word) {
          if (bold.widthOfTextAtSize(chunk + ch, titleSize) > maxWidth && chunk) { drawTitleLine(chunk); chunk = ch; }
          else chunk += ch;
        }
        titleLine = chunk;
      } else titleLine = word;
    }
    if (titleLine) drawTitleLine(titleLine);
    y -= titleSize * 0.45;
  }
  for (const paragraph of raw.replace(/\r\n?/g, '\n').split('\n')) {
    const safe = winAnsiSafe(paragraph);
    dropped += safe.dropped;
    const words = safe.text.split(/\s+/).filter(Boolean);
    if (words.length === 0) { y -= lineHeight; if (y < margin) newPage(); continue; }
    let line = '';
    const drawLine = (value) => {
      if (y < margin) newPage();
      page.drawText(value, { x: margin, y, size, font, color: rgb(0.1, 0.1, 0.1) });
      y -= lineHeight;
    };
    for (const word of words) {
      const trial = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(trial, size) <= maxWidth) { line = trial; continue; }
      if (line) drawLine(line);
      if (font.widthOfTextAtSize(word, size) > maxWidth) {
        // Break a single over-long word by characters.
        let chunk = '';
        for (const ch of word) {
          if (font.widthOfTextAtSize(chunk + ch, size) > maxWidth && chunk) { drawLine(chunk); chunk = ch; }
          else chunk += ch;
        }
        line = chunk;
      } else line = word;
    }
    if (line) drawLine(line);
    y -= lineHeight * 0.4;
  }
  doc.setTitle(title);
  doc.setProducer('ARJO PDF');
  doc.setCreator('ARJO PDF');
  doc.setCreationDate(new Date());
  doc.setModificationDate(new Date());
  return { bytes: await doc.save({ useObjectStreams: true }), pageCount: doc.getPageCount(), droppedCharacters: dropped };
}

module.exports = {
  MAX_FILE_BYTES, MAX_MERGE_FILES, MAX_TOTAL_BYTES, MAX_PAGES, MAX_EXTRACTED_CHARS,
  parsePageSpec, parseRangeGroups, inspect, merge, split, reorder,
  rotate, setMetadata, compress, watermark, pageNumbers, extractText,
  textToPdf, winAnsiSafe, textFromContentStream,
};
