'use strict';
/* ARJO PDF renderer. Talks to the main process only through window.arjoPdf. */
const api = window.arjoPdf;
const $ = (id) => document.getElementById(id);

const state = {
  files: [], // {path, name, size, info|null, error|null, inspectPromise|null}
  tool: 'merge',
  view: 'tools',
  settings: null,
  settingsDirty: false,
  busy: false,
  extracted: null, // {name, text}
};

const TOOL_HINTS = {
  merge: 'Add at least two PDFs, order them, then run.',
  split: 'Uses the first file in the list.',
  reorder: 'Uses the first file in the list.',
  rotate: 'Uses the first file in the list.',
  watermark: 'Uses the first file in the list.',
  pagenumbers: 'Uses the first file in the list.',
  metadata: 'Uses the first file in the list.',
  compress: 'Uses the first file in the list.',
  extract: 'Uses the first file in the list.',
  texttopdf: 'No input file needed.',
};

function formatBytes(n) {
  if (!Number.isFinite(n)) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

let toastTimer = null;
function toast(message) {
  const el = $('toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 4200);
}

let confirmChain = Promise.resolve();
function confirmDialog(text) {
  const run = () => new Promise((resolve) => {
    const modal = $('confirmModal');
    $('confirmText').textContent = text;
    modal.hidden = false;
    $('confirmNo').focus();
    const done = (value) => {
      modal.hidden = true;
      $('confirmYes').onclick = null;
      $('confirmNo').onclick = null;
      resolve(value);
    };
    $('confirmYes').onclick = () => done(true);
    $('confirmNo').onclick = () => done(false);
  });
  const result = confirmChain.then(run, run);
  confirmChain = result.then(() => {}, () => {});
  return result;
}

/* ---------- Drawer / views ---------- */
function setDrawer(open) {
  $('drawer').hidden = !open;
  $('drawerBackdrop').hidden = !open;
  $('menuBtn').setAttribute('aria-expanded', String(open));
}

async function showView(view) {
  if (state.view === 'settings' && state.settingsDirty && view !== 'settings') {
    const leave = await confirmDialog('Settings have unsaved changes. Leave without saving?');
    if (!leave) return;
    state.settingsDirty = false;
    $('settingsState').textContent = '';
    fillSettingsForm();
  }
  state.view = view;
  for (const name of ['tools', 'history', 'guide', 'settings']) {
    $(`view-${name}`).hidden = name !== view;
  }
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.view === view);
  });
  setDrawer(false);
  if (view === 'history') refreshHistory();
}

/* ---------- File queue ---------- */
async function addFiles(candidates) {
  let added = 0;
  for (const candidate of candidates) {
    if (!candidate || !candidate.path) continue;
    if (!/\.pdf$/i.test(candidate.name || candidate.path)) {
      toast(`Skipped "${candidate.name || 'a file'}": only PDF files can be added.`);
      continue;
    }
    if (state.files.some((f) => f.path === candidate.path)) continue;
    if (state.files.length >= 100) { toast('The list holds at most 100 files.'); break; }
    const totalBytes = state.files.reduce((sum, f) => sum + (f.size || 0), 0);
    if (candidate.size > 200 * 1024 * 1024) {
      toast(`Skipped "${candidate.name}": larger than the 200 MB limit.`);
      continue;
    }
    if (totalBytes + (candidate.size || 0) > 512 * 1024 * 1024) {
      toast(`Skipped "${candidate.name}": selected files may total at most 512 MB.`);
      continue;
    }
    state.files.push({
      path: candidate.path, name: candidate.name, size: candidate.size,
      info: null, error: null, inspectPromise: null,
    });
    added += 1;
  }
  renderFiles();
  // Reflect a still-reading first file in the metadata panel at once, so
  // its fields are disabled rather than blank-but-runnable (see below).
  if (added > 0) fillMetadataFromFirst();
  // Inspect newly added files so page counts and errors are real, not guessed.
  for (const file of state.files) {
    await inspectFile(file);
  }
  if (added > 0) fillMetadataFromFirst();
}

/* Inspect one file, deduplicated: concurrent callers (the add-files
   loop and a metadata run started before inspect finished) share the
   same promise instead of racing two reads. Resolves once file.info
   or file.error is set. */
function inspectFile(file) {
  if (file.info || file.error) return Promise.resolve(file);
  if (!file.inspectPromise) {
    file.inspectPromise = (async () => {
      try {
        const result = await api.inspect(file.path);
        if (result.ok) {
          file.info = result;
          file.size = result.size;
        } else {
          file.error = result.error;
        }
      } catch (err) {
        file.error = String((err && err.message) || err);
      } finally {
        file.inspectPromise = null;
        renderFiles();
        if (state.files[0] === file) fillMetadataFromFirst();
      }
      return file;
    })();
  }
  return file.inspectPromise;
}

function renderFiles() {
  const list = $('fileList');
  list.textContent = '';
  state.files.forEach((file, index) => {
    const li = document.createElement('li');
    li.className = `file-item${index === 0 ? ' is-first' : ''}`;

    const main = document.createElement('div');
    main.className = 'file-main';
    const name = document.createElement('div');
    name.className = 'file-name';
    name.textContent = `${index + 1}. ${file.name}`;
    const meta = document.createElement('div');
    meta.className = 'file-meta';
    if (file.error) meta.textContent = file.error;
    else if (file.info) {
      meta.textContent = `${file.info.pageCount} page${file.info.pageCount === 1 ? '' : 's'} · ${formatBytes(file.size)}${index === 0 ? ' · first file (used by single-file tools)' : ''}`;
    } else meta.textContent = 'Reading…';
    main.append(name, meta);

    const actions = document.createElement('div');
    actions.className = 'file-actions';
    const mkBtn = (label, title, fn, disabled) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn small';
      btn.textContent = label;
      btn.title = title;
      btn.disabled = Boolean(disabled);
      btn.addEventListener('click', fn);
      return btn;
    };
    actions.append(
      mkBtn('↑', 'Move up', () => moveFile(index, -1), index === 0),
      mkBtn('↓', 'Move down', () => moveFile(index, 1), index === state.files.length - 1),
      mkBtn('Details', 'Show document details', () => showInspect(file), !file.info),
      mkBtn('Remove', 'Remove from list', () => {
        metadataEdits.delete(file.path);
        state.files.splice(index, 1);
        renderFiles();
        fillMetadataFromFirst();
      }),
    );
    li.append(main, actions);
    list.appendChild(li);
  });

  const totalPages = state.files.reduce((sum, f) => sum + (f.info ? f.info.pageCount : 0), 0);
  $('queueSummary').textContent = state.files.length === 0
    ? 'No files yet.'
    : `${state.files.length} file${state.files.length === 1 ? '' : 's'} · ${totalPages} page${totalPages === 1 ? '' : 's'} total`;
  $('clearBtn').disabled = state.files.length === 0;
  if (state.files.length === 0) $('inspectPanel').hidden = true;
}

function moveFile(index, delta) {
  const target = index + delta;
  if (target < 0 || target >= state.files.length) return;
  const [item] = state.files.splice(index, 1);
  state.files.splice(target, 0, item);
  renderFiles();
  fillMetadataFromFirst();
}

function showInspect(file) {
  const panel = $('inspectPanel');
  panel.textContent = '';
  if (!file.info) { panel.hidden = true; return; }
  const heading = document.createElement('strong');
  heading.textContent = file.name;
  panel.appendChild(heading);
  const table = document.createElement('table');
  const m = file.info.metadata || {};
  const rows = [
    ['Pages', String(file.info.pageCount)],
    ['Size', formatBytes(file.size)],
    ['Title', m.title || '—'],
    ['Author', m.author || '—'],
    ['Subject', m.subject || '—'],
    ['Keywords', m.keywords || '—'],
    ['Creator', m.creator || '—'],
    ['Producer', m.producer || '—'],
    ['Created', m.creationDate ? new Date(m.creationDate).toLocaleString() : '—'],
    ['Modified', m.modificationDate ? new Date(m.modificationDate).toLocaleString() : '—'],
  ];
  const first = file.info.pages && file.info.pages[0];
  if (first) rows.push(['First page', `${first.width} × ${first.height} pt, rotation ${first.rotation}°`]);
  for (const [key, value] of rows) {
    const tr = document.createElement('tr');
    const tdKey = document.createElement('td'); tdKey.textContent = key;
    const tdVal = document.createElement('td'); tdVal.textContent = value;
    tr.append(tdKey, tdVal);
    table.appendChild(tr);
  }
  panel.appendChild(table);
  panel.hidden = false;
}

const METADATA_FIELDS = [
  ['mdTitle', 'title'], ['mdAuthor', 'author'], ['mdSubject', 'subject'],
  ['mdCreator', 'creator'], ['mdKeywords', 'keywords'],
];
let metadataFilledFor = null;
/* Fields the user actually typed in, per file path. Kept field by field
   so an edit made before inspect finished (or before another file
   briefly became first) survives the fill, while every untouched field
   still takes the file's real value instead of staying blank and being
   written back as an empty wipe. */
const metadataEdits = new Map();

function setMetadataFieldsEnabled(enabled) {
  for (const [id] of METADATA_FIELDS) $(id).disabled = !enabled;
}

function fillMetadataFromFirst(force) {
  const first = state.files[0];
  const firstPath = first ? first.path : null;
  if (!first) {
    metadataFilledFor = null;
    for (const [id] of METADATA_FIELDS) $(id).value = '';
    setMetadataFieldsEnabled(false);
    $('mdReadonly').textContent = 'Add a PDF to read its metadata.';
    return;
  }
  if (first.error) {
    metadataFilledFor = null;
    for (const [id] of METADATA_FIELDS) $(id).value = '';
    setMetadataFieldsEnabled(false);
    $('mdReadonly').textContent = first.error;
    return;
  }
  if (!first.info) {
    // Inspect has not loaded this file yet. The fields do not hold its
    // metadata, so they must not be editable or runnable as if blank
    // were the file's real values: disable them and leave their
    // contents alone (clearing them here, then running, used to write
    // empty metadata over the document). ensureMetadataLoaded() awaits
    // inspect and refills before any metadata run reads the fields.
    setMetadataFieldsEnabled(false);
    $('mdReadonly').textContent = `Reading metadata from "${first.name}"…`;
    return;
  }
  // Skip refills for the same first file once its metadata is shown, so
  // typed edits survive reordering, adding files and tool switches.
  if (!force && firstPath === metadataFilledFor) {
    setMetadataFieldsEnabled(true);
    return;
  }
  if (force) metadataEdits.delete(firstPath);
  metadataFilledFor = firstPath;
  const m = first.info.metadata || {};
  const edits = metadataEdits.get(firstPath);
  for (const [id, key] of METADATA_FIELDS) {
    $(id).value = edits && edits.has(id) ? edits.get(id) : (m[key] || '');
  }
  setMetadataFieldsEnabled(true);
  $('mdReadonly').textContent = `Producer: ${m.producer || '—'} · Created: ${m.creationDate ? new Date(m.creationDate).toLocaleString() : '—'} · Modified: ${m.modificationDate ? new Date(m.modificationDate).toLocaleString() : '—'}`;
}

/* The first file, with its inspect finished and the metadata fields
   showing that file's values (plus any typed edits). A metadata run
   must go through here: reading the fields before inspect loaded
   wrote blanks over the document's real metadata. If the list is
   reordered or the file removed while waiting, follow the new first
   file instead of writing one file's fields into another. */
async function ensureMetadataLoaded() {
  for (;;) {
    const first = firstFileOrThrow();
    await inspectFile(first);
    if (state.files[0] !== first) continue;
    if (first.error) throw new Error(first.error);
    if (!first.info) {
      throw new Error(`Still reading "${first.name}". Wait for it to finish, then run again.`);
    }
    fillMetadataFromFirst();
    if (metadataFilledFor !== first.path) {
      throw new Error(`Still reading "${first.name}". Wait for it to finish, then run again.`);
    }
    return first;
  }
}

/* ---------- Tools ---------- */
function setTool(tool) {
  state.tool = tool;
  document.querySelectorAll('[data-tool]').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.tool === tool);
  });
  document.querySelectorAll('[data-panel]').forEach((panel) => {
    panel.hidden = panel.dataset.panel !== tool;
  });
  $('runHint').textContent = TOOL_HINTS[tool] || '';
  $('runBtn').textContent = tool === 'extract' ? 'Extract text' : 'Run tool';
  if (tool === 'metadata') fillMetadataFromFirst();
}

function showResult(htmlNodes, isError) {
  const panel = $('resultPanel');
  panel.textContent = '';
  panel.className = `result${isError ? ' error' : ''}`;
  for (const node of htmlNodes) panel.appendChild(node);
  panel.hidden = false;
}

function resultNodes(note, outputs) {
  const nodes = [];
  const p = document.createElement('p');
  p.textContent = note;
  nodes.push(p);
  if (outputs && outputs.length) {
    const ul = document.createElement('ul');
    for (const output of outputs) {
      const li = document.createElement('li');
      const label = document.createElement('div');
      label.textContent = `${output.name} · ${formatBytes(output.size)}${output.pageCount ? ` · ${output.pageCount} page${output.pageCount === 1 ? '' : 's'}` : ''}`;
      const pathLine = document.createElement('div');
      pathLine.className = 'history-path';
      pathLine.textContent = output.path;
      const row = document.createElement('div');
      row.className = 'row wrap';
      const openBtn = document.createElement('button');
      openBtn.type = 'button'; openBtn.className = 'btn small'; openBtn.textContent = 'Open';
      openBtn.addEventListener('click', async () => {
        const r = await api.openFile(output.path);
        if (!r.ok) toast(r.error);
      });
      const revealBtn = document.createElement('button');
      revealBtn.type = 'button'; revealBtn.className = 'btn small'; revealBtn.textContent = 'Show in folder';
      revealBtn.addEventListener('click', async () => {
        const r = await api.revealFile(output.path);
        if (!r.ok) toast(r.error);
      });
      row.append(openBtn, revealBtn);
      li.append(label, pathLine, row);
      ul.appendChild(li);
    }
    nodes.push(ul);
  }
  return nodes;
}

function firstFileOrThrow() {
  const first = state.files[0];
  if (!first) throw new Error('Add a PDF file first.');
  if (first.error) throw new Error(first.error);
  return first;
}

async function runTool() {
  if (state.busy) return;
  state.busy = true;
  $('runBtn').disabled = true;
  $('runBtn').textContent = 'Working…';
  try {
    const tool = state.tool;
    if (tool === 'texttopdf') {
      const result = await api.textToPdf($('ttText').value, $('ttTitle').value, Number($('ttSize').value));
      if (!result.ok) throw new Error(result.error);
      if (result.cancelled) { toast('Save cancelled. Nothing was written.'); return; }
      showResult(resultNodes(result.note, result.outputs));
    } else if (tool === 'extract') {
      const first = firstFileOrThrow();
      const result = await api.extract(first.path);
      if (!result.ok) throw new Error(result.error);
      state.extracted = { name: first.name.replace(/\.pdf$/i, ''), text: result.text, path: first.path };
      $('extractOut').value = result.text;
      $('extractSaveBtn').disabled = result.text.length === 0;
      $('extractCopyBtn').disabled = result.text.length === 0;
      $('extractStats').textContent = result.characters > 0
        ? `${result.characters} characters from ${result.pagesWithText} of ${result.pageCount} pages.`
        : `No embedded text found in ${result.pageCount} page${result.pageCount === 1 ? '' : 's'}. This is likely a scanned document.`;
      showResult(resultNodes($('extractStats').textContent, []));
    } else {
      let paths;
      let options = {};
      // Metadata fields are only meaningful once inspect has loaded the
      // first file into them; wait for that (following any reorder made
      // while waiting) before reading a single field, so a run started
      // early can never write blank fields over real metadata.
      const metadataFirst = tool === 'metadata' ? await ensureMetadataLoaded() : null;
      if (tool === 'merge') {
        if (state.files.length < 2) throw new Error('Add at least two PDF files to merge.');
        const bad = state.files.find((f) => f.error);
        if (bad) throw new Error(`"${bad.name}" cannot be used: ${bad.error}`);
        paths = state.files.map((f) => f.path);
      } else {
        paths = [(metadataFirst || firstFileOrThrow()).path];
        if (tool === 'split') options = { spec: $('splitSpec').value, mode: $('splitMode').value };
        else if (tool === 'reorder') {
          if (!$('reorderSpec').value.trim()) throw new Error('Enter the pages to keep, for example 3, 1, 2.');
          options = { spec: $('reorderSpec').value };
        } else if (tool === 'rotate') options = { spec: $('rotateSpec').value, angle: Number($('rotateAngle').value) };
        else if (tool === 'watermark') {
          options = {
            text: $('wmText').value,
            size: Number($('wmSize').value),
            opacity: Number($('wmOpacity').value),
            angle: Number($('wmAngle').value),
            color: $('wmColor').value,
            position: $('wmPosition').value,
            pages: $('wmPages').value,
          };
        } else if (tool === 'pagenumbers') {
          options = {
            startAt: Number($('pnStart').value),
            format: $('pnFormat').value,
            position: $('pnPosition').value,
            pages: $('pnPages').value,
          };
        } else if (tool === 'metadata') {
          options = {
            fields: {
              title: $('mdTitle').value,
              author: $('mdAuthor').value,
              subject: $('mdSubject').value,
              creator: $('mdCreator').value,
              keywords: $('mdKeywords').value,
            },
          };
        } else if (tool === 'compress') {
          options = { removeMetadata: $('compressStrip').checked };
        }
      }
      const result = await api.run(tool, paths, options);
      if (!result.ok) throw new Error(result.error);
      if (result.cancelled) { toast('Save cancelled. Nothing was written.'); return; }
      showResult(resultNodes(result.note, result.outputs));
      toast('Done. The original file was not changed.');
    }
    refreshHistory();
  } catch (err) {
    showResult(resultNodes(String((err && err.message) || err), []), true);
  } finally {
    state.busy = false;
    $('runBtn').disabled = false;
    $('runBtn').textContent = state.tool === 'extract' ? 'Extract text' : 'Run tool';
  }
}

/* ---------- History ---------- */
async function refreshHistory() {
  const result = await api.getHistory();
  const items = result.ok ? result.items : [];
  const renderInto = (listEl, limit) => {
    listEl.textContent = '';
    const shown = items.slice(0, limit);
    if (shown.length === 0) {
      const li = document.createElement('li');
      li.className = 'muted';
      li.textContent = 'Nothing yet.';
      listEl.appendChild(li);
      return;
    }
    for (const item of shown) {
      const li = document.createElement('li');
      const head = document.createElement('div');
      const op = document.createElement('span');
      op.className = 'history-op';
      op.textContent = String(item.op || '').replace(/-/g, ' ');
      const when = document.createElement('span');
      when.className = 'muted';
      when.textContent = ` · ${new Date(item.at).toLocaleString()}`;
      head.append(op, when);
      const note = document.createElement('div');
      note.textContent = item.note || '';
      li.append(head, note);
      for (const outputPath of item.outputs || []) {
        const line = document.createElement('div');
        line.className = 'history-path';
        line.textContent = outputPath;
        li.appendChild(line);
        const row = document.createElement('div');
        row.className = 'row wrap';
        const openBtn = document.createElement('button');
        openBtn.type = 'button'; openBtn.className = 'btn small'; openBtn.textContent = 'Open';
        openBtn.addEventListener('click', async () => {
          const r = await api.openFile(outputPath);
          if (!r.ok) toast(r.error);
        });
        const revealBtn = document.createElement('button');
        revealBtn.type = 'button'; revealBtn.className = 'btn small'; revealBtn.textContent = 'Show in folder';
        revealBtn.addEventListener('click', async () => {
          const r = await api.revealFile(outputPath);
          if (!r.ok) toast(r.error);
        });
        row.append(openBtn, revealBtn);
        li.appendChild(row);
      }
      listEl.appendChild(li);
    }
  };
  renderInto($('recentList'), 5);
  renderInto($('historyList'), 200);
}

/* ---------- Guide ---------- */
function renderGuide(filter) {
  const body = $('guideBody');
  body.textContent = '';
  const needle = String(filter || '').trim().toLowerCase();
  let shown = 0;
  for (const section of window.ARJO_GUIDE || []) {
    const haystack = `${section.title} ${section.body.join(' ')}`.toLowerCase();
    if (needle && !haystack.includes(needle)) continue;
    shown += 1;
    const el = document.createElement('section');
    const h = document.createElement('h3');
    h.textContent = section.title;
    el.appendChild(h);
    for (const paragraph of section.body) {
      const p = document.createElement('p');
      p.textContent = paragraph;
      el.appendChild(p);
    }
    body.appendChild(el);
  }
  if (shown === 0) {
    const p = document.createElement('p');
    p.className = 'muted';
    p.textContent = 'No guide section matches that search.';
    body.appendChild(p);
  }
}

/* ---------- Settings ---------- */
function fillSettingsForm(seedTool) {
  const s = state.settings;
  if (!s) return;
  $('setOutputMode').value = s.outputMode;
  $('setOutputDir').value = s.outputDir || '';
  $('setOpenAfter').checked = Boolean(s.openAfterSave);
  $('setWmText').value = s.watermarkText;
  $('setWmSize').value = s.watermarkSize;
  $('setWmOpacity').value = s.watermarkOpacity;
  $('setWmAngle').value = s.watermarkAngle;
  $('setWmColor').value = s.watermarkColor;
  $('setWmPosition').value = s.watermarkPosition;
  if (!seedTool) return;
  // Watermark tool starts from the saved defaults (initial load only).
  $('wmText').value = s.watermarkText;
  $('wmSize').value = s.watermarkSize;
  $('wmOpacity').value = s.watermarkOpacity;
  $('wmAngle').value = s.watermarkAngle;
  $('wmColor').value = s.watermarkColor;
  $('wmPosition').value = s.watermarkPosition;
}

async function saveSettings() {
  const next = {
    outputMode: $('setOutputMode').value,
    outputDir: $('setOutputDir').value,
    openAfterSave: $('setOpenAfter').checked,
    watermarkText: $('setWmText').value,
    watermarkSize: Number($('setWmSize').value),
    watermarkOpacity: Number($('setWmOpacity').value),
    watermarkAngle: Number($('setWmAngle').value),
    watermarkColor: $('setWmColor').value,
    watermarkPosition: $('setWmPosition').value,
  };
  if (next.outputMode === 'folder' && !next.outputDir) {
    toast('Choose an output folder first, or switch back to asking every time.');
    return;
  }
  const result = await api.setSettings(next);
  if (!result.ok) { toast(result.error); return; }
  state.settings = result.settings;
  state.settingsDirty = false;
  $('settingsState').textContent = 'Saved.';
  fillSettingsForm();
  toast('Settings saved.');
}

/* ---------- Wiring ---------- */
function init() {
  $('menuBtn').addEventListener('click', () => setDrawer($('drawer').hidden));
  $('drawerClose').addEventListener('click', () => setDrawer(false));
  $('drawerBackdrop').addEventListener('click', () => setDrawer(false));
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => showView(btn.dataset.view));
  });
  document.querySelectorAll('[data-tool]').forEach((btn) => {
    btn.addEventListener('click', () => setTool(btn.dataset.tool));
  });

  const pick = async () => {
    const result = await api.pickFiles();
    if (!result.ok) { toast(result.error); return; }
    if (result.notice) toast(result.notice);
    await addFiles(result.files);
  };
  $('addBtn').addEventListener('click', pick);
  $('dropZone').addEventListener('click', pick);
  $('dropZone').addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); pick(); }
  });
  $('clearBtn').addEventListener('click', async () => {
    if (state.files.length === 0) return;
    const ok = await confirmDialog('Remove all files from the list? The files themselves are not deleted.');
    if (!ok) return;
    state.files = [];
    metadataEdits.clear();
    renderFiles();
    fillMetadataFromFirst();
  });

  const zone = $('dropZone');
  for (const eventName of ['dragenter', 'dragover']) {
    zone.addEventListener(eventName, (event) => { event.preventDefault(); zone.classList.add('dragging'); });
  }
  for (const eventName of ['dragleave', 'drop']) {
    zone.addEventListener(eventName, (event) => { event.preventDefault(); zone.classList.remove('dragging'); });
  }
  zone.addEventListener('drop', async (event) => {
    const dropped = [...event.dataTransfer.files].map((file) => ({
      path: api.pathForFile(file),
      name: file.name,
      size: file.size,
    }));
    await addFiles(dropped);
  });
  window.addEventListener('dragover', (event) => event.preventDefault());
  window.addEventListener('drop', (event) => event.preventDefault());

  $('runBtn').addEventListener('click', runTool);

  for (const [id] of METADATA_FIELDS) {
    $(id).addEventListener('input', () => {
      const first = state.files[0];
      if (!first) return;
      if (!metadataEdits.has(first.path)) metadataEdits.set(first.path, new Map());
      metadataEdits.get(first.path).set(id, $(id).value);
    });
  }

  $('extractSaveBtn').addEventListener('click', async () => {
    if (!state.extracted) return;
    const result = await api.saveText(`${state.extracted.name}.txt`, state.extracted.text, state.extracted.path);
    if (!result.ok) { toast(result.error); return; }
    if (result.cancelled) { toast('Save cancelled. Nothing was written.'); return; }
    showResult(resultNodes('Text saved.', result.outputs));
  });
  $('extractCopyBtn').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('extractOut').value);
      toast('Text copied.');
    } catch {
      $('extractOut').select();
      toast('Copy was blocked; the text is selected so you can copy it manually.');
    }
  });

  $('historyClearBtn').addEventListener('click', async () => {
    const ok = await confirmDialog('Clear the whole history? Saved files are not deleted.');
    if (!ok) return;
    await api.clearHistory();
    refreshHistory();
    toast('History cleared.');
  });

  $('guideSearch').addEventListener('input', (event) => renderGuide(event.target.value));

  for (const id of ['setOutputMode', 'setOpenAfter', 'setWmText', 'setWmSize', 'setWmOpacity', 'setWmAngle', 'setWmColor', 'setWmPosition']) {
    $(id).addEventListener('input', () => {
      state.settingsDirty = true;
      $('settingsState').textContent = 'Unsaved changes.';
    });
    $(id).addEventListener('change', () => {
      state.settingsDirty = true;
      $('settingsState').textContent = 'Unsaved changes.';
    });
  }
  $('setPickFolder').addEventListener('click', async () => {
    const result = await api.pickFolder();
    if (!result.ok) { toast(result.error); return; }
    if (result.folder) {
      $('setOutputDir').value = result.folder;
      state.settingsDirty = true;
      $('settingsState').textContent = 'Unsaved changes.';
    }
  });
  $('settingsSaveBtn').addEventListener('click', saveSettings);

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      if (!$('confirmModal').hidden) $('confirmNo').click();
      else if (!$('drawer').hidden) setDrawer(false);
    }
  });

  setTool('merge');
  renderFiles();
  renderGuide('');
  fillMetadataFromFirst();

  (async () => {
    const info = await api.info();
    if (info.ok) {
      $('versionBadge').textContent = `v${info.version}`;
      $('aboutVersion').textContent = `v${info.version}`;
    }
    const settingsResult = await api.getSettings();
    if (settingsResult.ok) {
      state.settings = settingsResult.settings;
      fillSettingsForm(true);
    }
    refreshHistory();
  })();
}

document.addEventListener('DOMContentLoaded', init);
