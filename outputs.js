'use strict';
/* Output path safety for ARJO PDF. Kept separate from the Electron
   main process so it can be unit-tested directly.
   Originals are never modified: a target that reaches an original
   through a symlinked directory, a symlink file, or a hard link is
   the original, however its path is spelled. Comparing path.resolve()
   strings missed all of those, so targets and originals are compared
   by canonical (realpath) location and by device+inode identity. */
const fs = require('node:fs');
const path = require('node:path');

/* Canonical location of a path that may not exist yet: resolve the
   nearest existing ancestor (following symlinks) and append the rest.
   A broken symlink resolves to its own location, since renaming onto
   it replaces the link itself, not anything it pointed at. */
function canonicalPath(filePath) {
  const resolved = path.resolve(String(filePath));
  try {
    return fs.realpathSync(resolved);
  } catch { /* does not exist (or broken symlink): walk up */ }
  const rest = [];
  let current = resolved;
  for (;;) {
    const parent = path.dirname(current);
    if (parent === current) return resolved;
    rest.unshift(path.basename(current));
    current = parent;
    try {
      return path.join(fs.realpathSync(current), ...rest);
    } catch { /* keep walking up */ }
  }
}

/* Device+inode identity of the file a path reaches, following
   symlinks; null when there is no such file. Two names with the same
   identity are the same file (hard links included). */
function fileIdentity(filePath) {
  try {
    const stat = fs.statSync(filePath);
    return `${stat.dev}:${stat.ino}`;
  } catch { return null; }
}

/* Throw when two targets are the same file, or a target is one of the
   protected originals — by canonical path or by identity. Returns the
   canonical target paths. */
function assertOutputsSafe(targets, protectedPaths) {
  const canonicalTargets = (targets || []).map(canonicalPath);
  if (new Set(canonicalTargets).size !== canonicalTargets.length) {
    throw new Error('Two results would be written to the same file. Nothing was written.');
  }
  const targetIdentities = (targets || []).map(fileIdentity).filter(Boolean);
  if (new Set(targetIdentities).size !== targetIdentities.length) {
    throw new Error('Two results would be written to the same file. Nothing was written.');
  }
  const protectedCanonical = new Set((protectedPaths || []).map(canonicalPath));
  const protectedIdentities = new Set(
    (protectedPaths || []).map(fileIdentity).filter(Boolean));
  const hitsOriginal = canonicalTargets.some((t) => protectedCanonical.has(t))
    || targetIdentities.some((id) => protectedIdentities.has(id));
  if (hitsOriginal) {
    throw new Error('That is one of the original files. Originals are never modified; '
      + 'choose a different name or folder. Nothing was written.');
  }
  return canonicalTargets;
}

/* Filename length limits are bytes, not characters: filesystems cap
   one path component at 255 bytes, and a 120-character name of emoji
   (4 bytes each), CJK (3) or Arabic/Persian (2) text is 240-480 UTF-8
   bytes, so counting characters produced names the write then refused
   with ENAMETOOLONG. Suggested names stay within 120 bytes; no
   component uniquePath hands back exceeds 255 bytes. Truncation cuts
   on grapheme-cluster boundaries so emoji sequences (flags, skin
   tones, ZWJ families) and combining marks are never split. */
const MAX_COMPONENT_BYTES = 255;
const MAX_SUGGESTED_BYTES = 120;

function utf8Bytes(value) {
  return Buffer.byteLength(String(value), 'utf8');
}

function truncateToBytes(value, maxBytes) {
  const text = String(value);
  if (maxBytes <= 0) return '';
  if (utf8Bytes(text) <= maxBytes) return text;
  const clusters = typeof Intl !== 'undefined' && Intl.Segmenter
    ? [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)]
      .map((part) => part.segment)
    : [...text];
  let out = '';
  let used = 0;
  for (const cluster of clusters) {
    const size = utf8Bytes(cluster);
    if (used + size > maxBytes) break;
    out += cluster;
    used += size;
  }
  return out;
}

/* stem + middle + ext fitted into maxBytes, extension preserved (an
   extension longer than the whole budget is itself cut, leaving room
   for at least one stem byte). A stem cut down to nothing — or to
   trailing dots/spaces, which some filesystems strip — falls back to
   "document" cut to whatever room there is. */
function fitName(stem, middle, ext, maxBytes) {
  const fittedExt = truncateToBytes(ext, Math.max(0, maxBytes - utf8Bytes(middle) - 1));
  const room = Math.max(1, maxBytes - utf8Bytes(middle) - utf8Bytes(fittedExt));
  const cut = truncateToBytes(stem, room);
  const fittedStem = (cut === stem ? cut : cut.replace(/[.\s]+$/, ''))
    || truncateToBytes('document', room);
  return `${fittedStem}${middle}${fittedExt}`;
}

/* First free "name (n).ext" in a folder. lstat (not existsSync) so a
   broken symlink also counts as taken and is never followed, and
   canonical locations already reserved for earlier results in the
   same batch count too, so duplicate suggested names in one batch
   cannot be handed the same path. The component never exceeds 255
   UTF-8 bytes; a suggested name (already within 120 bytes from
   safeName) stays within 120 bytes once its " (n)" suffix is added,
   by cutting the stem on a grapheme boundary, never the extension. */
function uniquePath(dir, name, reservedCanonical) {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  const cap = Math.min(MAX_COMPONENT_BYTES,
    Math.max(MAX_SUGGESTED_BYTES, utf8Bytes(name)));
  const taken = (target) => {
    try { fs.lstatSync(target); return true; } catch { /* free */ }
    return Boolean(reservedCanonical && reservedCanonical.has(canonicalPath(target)));
  };
  let candidate = path.join(dir,
    utf8Bytes(name) <= MAX_COMPONENT_BYTES ? name : fitName(stem, '', ext, MAX_COMPONENT_BYTES));
  let counter = 1;
  while (taken(candidate)) {
    candidate = path.join(dir, fitName(stem, ` (${counter})`, ext, cap));
    counter += 1;
    if (counter > 999) {
      throw new Error('Too many files with the same name in the output folder.');
    }
  }
  return candidate;
}

/* Suggested output name, at most 120 UTF-8 bytes, with its .pdf/.txt
   extension always preserved: truncating the whole string used to
   cut the extension off long names, producing extensionless files.
   A name without an extension takes the fallback's extension, so a
   text-to-PDF title "Report" and "Report.pdf" both yield Report.pdf
   (never Report.pdf.pdf). */
function safeName(name, fallback) {
  const clean = (value) => {
    const text = String(value || '');
    // Lone surrogates cannot be encoded as UTF-8; replace them up front
    // so the byte count below is the byte count actually written.
    const wellFormed = typeof text.toWellFormed === 'function' ? text.toWellFormed() : text;
    return wellFormed
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
      .replace(/^\.+/, '')
      .trim();
  };
  const fallbackClean = clean(fallback) || 'document.pdf';
  const extOf = (value) => {
    const match = /\.(pdf|txt)$/i.exec(value);
    return match ? `.${match[1].toLowerCase()}` : '';
  };
  let cleaned = clean(name);
  const ext = extOf(cleaned) || extOf(fallbackClean);
  if (ext && cleaned.toLowerCase().endsWith(ext)) {
    cleaned = cleaned.slice(0, cleaned.length - ext.length).replace(/[.\s]+$/, '');
  }
  if (!cleaned) {
    cleaned = ext && fallbackClean.toLowerCase().endsWith(ext)
      ? fallbackClean.slice(0, fallbackClean.length - ext.length) : fallbackClean;
  }
  cleaned = cleaned.replace(/[.\s]+$/, '') || 'document';
  return fitName(cleaned, '', ext, MAX_SUGGESTED_BYTES);
}

module.exports = { canonicalPath, fileIdentity, assertOutputsSafe, uniquePath, safeName };
