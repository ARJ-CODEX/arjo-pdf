'use strict';
/* ARJO PDF — Electron main process. All PDF work happens locally through
   core.js (pdf-lib). No network requests are made by the app itself. */
const { app, BrowserWindow, ipcMain, shell, dialog, session } = require('electron');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const core = require('./core');
const outputs = require('./outputs');

const EXTERNAL_ALLOWLIST = new Set([
  'https://github.com/ARJ-CODEX',
  'https://github.com/ARJ-CODEX/',
  'https://arj-apps.pages.dev',
  'https://arj-apps.pages.dev/',
  'https://arj-donate.pages.dev',
  'https://arj-donate.pages.dev/',
]);

let mainWindow = null;

function userFile(name) { return path.join(app.getPath('userData'), name); }

async function readJson(name, fallback) {
  try {
    const parsed = JSON.parse(await fsp.readFile(userFile(name), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch { return fallback; }
}

async function writeJson(name, value) {
  const target = userFile(name);
  await fsp.mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  await fsp.writeFile(tmp, JSON.stringify(value, null, 2), 'utf8');
  await fsp.rename(tmp, target);
}

const DEFAULT_SETTINGS = {
  outputMode: 'ask', // 'ask' | 'folder'
  outputDir: '',
  watermarkText: 'CONFIDENTIAL',
  watermarkSize: 48,
  watermarkOpacity: 0.25,
  watermarkAngle: 45,
  watermarkColor: 'red',
  watermarkPosition: 'diagonal',
  openAfterSave: false,
};

async function getSettings() {
  const stored = await readJson('settings.json', {});
  const merged = { ...DEFAULT_SETTINGS, ...stored };
  if (!['ask', 'folder'].includes(merged.outputMode)) merged.outputMode = 'ask';
  if (typeof merged.outputDir !== 'string') merged.outputDir = '';
  if (typeof merged.watermarkText !== 'string') merged.watermarkText = DEFAULT_SETTINGS.watermarkText;
  merged.watermarkText = merged.watermarkText.slice(0, 120);
  const clampNum = (v, lo, hi, fallback) => (Number.isFinite(Number(v))
    ? Math.min(hi, Math.max(lo, Number(v))) : fallback);
  merged.watermarkSize = clampNum(merged.watermarkSize, 8, 200, DEFAULT_SETTINGS.watermarkSize);
  merged.watermarkOpacity = clampNum(merged.watermarkOpacity, 0.05, 1, DEFAULT_SETTINGS.watermarkOpacity);
  merged.watermarkAngle = clampNum(merged.watermarkAngle, -90, 90, DEFAULT_SETTINGS.watermarkAngle);
  if (!['red', 'gold', 'black', 'gray'].includes(merged.watermarkColor)) merged.watermarkColor = 'red';
  if (!['diagonal', 'header', 'footer'].includes(merged.watermarkPosition)) merged.watermarkPosition = 'diagonal';
  merged.openAfterSave = merged.openAfterSave === true;
  return merged;
}

function sanitizeHistoryItems(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item) => item && typeof item === 'object').map((item) => ({
    id: typeof item.id === 'string' ? item.id : '',
    at: typeof item.at === 'string' ? item.at : '',
    op: typeof item.op === 'string' ? item.op.slice(0, 60) : '',
    note: typeof item.note === 'string' ? item.note.slice(0, 500) : '',
    inputs: Array.isArray(item.inputs) ? item.inputs.filter((v) => typeof v === 'string').slice(0, 100) : [],
    outputs: Array.isArray(item.outputs) ? item.outputs.filter((v) => typeof v === 'string').slice(0, 100) : [],
  })).slice(0, 200);
}

async function addHistory(entry) {
  const history = await readJson('history.json', { items: [] });
  const items = sanitizeHistoryItems(history.items);
  items.unshift({ id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, at: new Date().toISOString(), ...entry });
  await writeJson('history.json', { items: items.slice(0, 200) });
}

const safeName = outputs.safeName;

async function readPdfFile(filePath) {
  if (typeof filePath !== 'string' || !/\.pdf$/i.test(filePath)) {
    throw new Error('Only PDF files can be opened.');
  }
  const stat = await fsp.stat(filePath);
  if (!stat.isFile()) throw new Error(`"${path.basename(filePath)}" is not a file.`);
  if (stat.size > core.MAX_FILE_BYTES) {
    throw new Error(`"${path.basename(filePath)}" is larger than the 200 MB limit.`);
  }
  return { path: filePath, name: path.basename(filePath), bytes: await fsp.readFile(filePath), size: stat.size };
}

/* Resolve where outputs go. Returns null when the user cancels. */
async function resolveOutputs(suggestedNames, settings, isText) {
  if (settings.outputMode === 'folder' && settings.outputDir) {
    const stat = await fsp.stat(settings.outputDir).catch(() => null);
    if (!stat || !stat.isDirectory()) {
      throw new Error('The saved output folder no longer exists. Choose a new folder in Settings.');
    }
    const chosen = [];
    const reserved = new Set();
    for (const name of suggestedNames) {
      const target = outputs.uniquePath(settings.outputDir, safeName(name), reserved);
      reserved.add(outputs.canonicalPath(target));
      chosen.push(target);
    }
    return chosen;
  }
  if (suggestedNames.length === 1) {
    const result = await dialog.showSaveDialog(mainWindow, {
      title: 'Save result',
      defaultPath: safeName(suggestedNames[0]),
      filters: isText
        ? [{ name: 'Text', extensions: ['txt'] }]
        : [{ name: 'PDF', extensions: ['pdf'] }],
    });
    if (result.canceled || !result.filePath) return null;
    return [result.filePath];
  }
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose a folder for the split files',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (result.canceled || !result.filePaths[0]) return null;
  const chosen = [];
  const reserved = new Set();
  for (const name of suggestedNames) {
    const target = outputs.uniquePath(result.filePaths[0], safeName(name), reserved);
    reserved.add(outputs.canonicalPath(target));
    chosen.push(target);
  }
  return chosen;
}

async function writeOutputs(results, settings, isText, protectedPaths) {
  const targets = await resolveOutputs(results.map((r) => r.name), settings, isText);
  if (!targets) return null;
  // Canonical (realpath) + device/inode comparison: a target reaching
  // an original through a symlinked folder, a symlink, or a hard link
  // is the original, however the path is spelled.
  outputs.assertOutputsSafe(targets, protectedPaths);
  // Write every result to a temp file first, then rename into place, so a
  // failure midway never leaves a half-written result behind.
  const temps = targets.map((t) => `${t}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`);
  try {
    for (let i = 0; i < results.length; i += 1) {
      await fsp.writeFile(temps[i], results[i].bytes, { flag: 'wx' });
    }
    // Re-check immediately before renaming, in case a path was
    // swapped for a symlink to an original while temps were written.
    outputs.assertOutputsSafe(targets, protectedPaths);
    for (let i = 0; i < results.length; i += 1) {
      await fsp.rename(temps[i], targets[i]);
    }
  } catch (err) {
    await Promise.all(temps.map((t) => fsp.unlink(t).catch(() => {})));
    throw err;
  }
  const written = results.map((r, i) => ({
    path: targets[i],
    name: path.basename(targets[i]),
    size: r.bytes.length,
    pageCount: r.pageCount || null,
  }));
  if (settings.openAfterSave && written.length === 1) {
    shell.openPath(written[0].path).catch(() => {});
  }
  return written;
}

const OPERATIONS = {
  async merge(files) {
    if (files.length < 2) throw new Error('Add at least two PDF files to merge.');
    const result = await core.merge(files);
    return { results: [{ name: 'merged.pdf', bytes: result.bytes, pageCount: result.pageCount }],
      note: `Merged ${files.length} files into ${result.pageCount} pages.` };
  },
  async split(files, options) {
    const parts = await core.split(files[0].bytes, options.spec, options.mode, files[0].name);
    return { results: parts, note: `Created ${parts.length} file${parts.length === 1 ? '' : 's'} from ${files[0].name}.` };
  },
  async reorder(files, options) {
    const result = await core.reorder(files[0].bytes, options.spec, files[0].name);
    return { results: [{ name: `${stemOf(files[0].name)}-pages.pdf`, bytes: result.bytes, pageCount: result.pageCount }],
      note: `Kept ${result.pageCount} page${result.pageCount === 1 ? '' : 's'} in the order listed.` };
  },
  async rotate(files, options) {
    const result = await core.rotate(files[0].bytes, options.spec, options.angle, files[0].name);
    return { results: [{ name: `${stemOf(files[0].name)}-rotated.pdf`, bytes: result.bytes, pageCount: result.pageCount }],
      note: `Rotated ${result.rotated} page${result.rotated === 1 ? '' : 's'} by ${options.angle} degrees.` };
  },
  async metadata(files, options) {
    const result = await core.setMetadata(files[0].bytes, options.fields || {}, files[0].name);
    return { results: [{ name: `${stemOf(files[0].name)}-metadata.pdf`, bytes: result.bytes }],
      note: 'Metadata saved into a new copy. The original file was not changed.' };
  },
  async compress(files, options) {
    const result = await core.compress(files[0].bytes, options, files[0].name);
    const pct = result.beforeBytes ? Math.round((result.savedBytes / result.beforeBytes) * 100) : 0;
    const note = result.savedBytes > 0
      ? `Size reduced from ${formatBytes(result.beforeBytes)} to ${formatBytes(result.afterBytes)} (saved ${formatBytes(result.savedBytes)}, ${pct}%).`
      : `Re-saving did not make this file smaller (${formatBytes(result.beforeBytes)} before, ${formatBytes(result.afterBytes)} after); images are not recompressed. The copy is still valid.`;
    return { results: [{ name: `${stemOf(files[0].name)}-compressed.pdf`, bytes: result.bytes, pageCount: result.pageCount }], note };
  },
  async watermark(files, options) {
    const result = await core.watermark(files[0].bytes, options, files[0].name);
    let note = `Watermark added to ${result.stamped} page${result.stamped === 1 ? '' : 's'}.`;
    if (result.droppedCharacters) note += ` ${result.droppedCharacters} character(s) the standard PDF font cannot draw were left out.`;
    return { results: [{ name: `${stemOf(files[0].name)}-watermarked.pdf`, bytes: result.bytes, pageCount: result.pageCount }], note };
  },
  async pagenumbers(files, options) {
    const result = await core.pageNumbers(files[0].bytes, options, files[0].name);
    return { results: [{ name: `${stemOf(files[0].name)}-numbered.pdf`, bytes: result.bytes, pageCount: result.pageCount }],
      note: `Page numbers added to ${result.stamped} page${result.stamped === 1 ? '' : 's'}.` };
  },
};

function stemOf(name) { return String(name).replace(/\.pdf$/i, ''); }

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function handle(channel, fn) {
  ipcMain.handle(channel, async (_event, payload) => {
    try {
      return { ok: true, ...(await fn(payload || {})) };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err).slice(0, 500) };
    }
  });
}

function registerIpc() {
  handle('app:info', async () => ({ version: app.getVersion(), platform: process.platform }));

  handle('pdf:pick', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose PDF files',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'PDF', extensions: ['pdf'] }],
    });
    if (result.canceled) return { files: [] };
    const files = [];
    const notices = [];
    if (result.filePaths.length > core.MAX_MERGE_FILES) {
      notices.push(`Only the first ${core.MAX_MERGE_FILES} of ${result.filePaths.length} selected files were added; the list holds at most ${core.MAX_MERGE_FILES}.`);
    }
    let totalBytes = 0;
    for (const filePath of result.filePaths.slice(0, core.MAX_MERGE_FILES)) {
      const stat = await fsp.stat(filePath).catch(() => null);
      if (!stat || !stat.isFile()) continue;
      if (stat.size > core.MAX_FILE_BYTES) {
        notices.push(`"${path.basename(filePath)}" is larger than the 200 MB limit and was not added.`);
        continue;
      }
      if (totalBytes + stat.size > core.MAX_TOTAL_BYTES) {
        notices.push(`"${path.basename(filePath)}" was not added: selected files may total at most ${Math.round(core.MAX_TOTAL_BYTES / (1024 * 1024))} MB.`);
        continue;
      }
      totalBytes += stat.size;
      files.push({ path: filePath, name: path.basename(filePath), size: stat.size });
    }
    return { files, notice: notices.join(' ') };
  });

  handle('pdf:inspect', async ({ path: filePath }) => {
    const file = await readPdfFile(filePath);
    const info = await core.inspect(file.bytes, file.name);
    return { name: file.name, size: file.size, ...info };
  });

  handle('pdf:run', async ({ op, paths, options }) => {
    if (!OPERATIONS[op]) throw new Error(`Unknown operation "${op}".`);
    if (!Array.isArray(paths) || paths.length === 0) throw new Error('Add a PDF file first.');
    if (paths.length > core.MAX_MERGE_FILES) {
      throw new Error(`At most ${core.MAX_MERGE_FILES} files can be processed at once.`);
    }
    // Aggregate memory guard, checked from file sizes before any file
    // is read into memory: per-file caps alone allowed ~20 GB total.
    let totalBytes = 0;
    for (const filePath of paths) {
      const stat = await fsp.stat(filePath).catch(() => null);
      if (stat && stat.isFile()) totalBytes += stat.size;
    }
    if (totalBytes > core.MAX_TOTAL_BYTES) {
      throw new Error(`Selected files total more than the ${Math.round(core.MAX_TOTAL_BYTES / (1024 * 1024))} MB combined limit. Process fewer or smaller files at a time.`);
    }
    const files = [];
    for (const filePath of paths) files.push(await readPdfFile(filePath));
    const { results, note } = await OPERATIONS[op](files, options || {});
    const settings = await getSettings();
    const written = await writeOutputs(results, settings, false, files.map((f) => f.path));
    if (!written) return { cancelled: true };
    await addHistory({ op, note, inputs: files.map((f) => f.name), outputs: written.map((w) => w.path) });
    return { outputs: written, note };
  });

  handle('pdf:extract', async ({ path: filePath }) => {
    const file = await readPdfFile(filePath);
    const result = await core.extractText(file.bytes, file.name);
    await addHistory({
      op: 'extract',
      note: `Extracted ${result.characters} characters from ${result.pagesWithText} of ${result.pageCount} pages.`,
      inputs: [file.name],
      outputs: [],
    });
    return { ...result, name: file.name };
  });

  handle('pdf:save-text', async ({ name, text, sourcePath }) => {
    // Same cap the extractor enforces, so extracted text can always
    // be saved (this used to reject anything over 2M characters).
    if (typeof text !== 'string' || text.length > core.MAX_EXTRACTED_CHARS) {
      throw new Error('Text is missing or larger than the 50 MB extracted-text limit.');
    }
    const settings = await getSettings();
    const written = await writeOutputs(
      [{ name: safeName(name, 'extracted.txt'), bytes: Buffer.from(text, 'utf8') }],
      settings, true,
      typeof sourcePath === 'string' && sourcePath ? [sourcePath] : [],
    );
    if (!written) return { cancelled: true };
    return { outputs: written };
  });

  handle('pdf:text-to-pdf', async ({ text, title, size }) => {
    const result = await core.textToPdf(text, { title, size });
    const settings = await getSettings();
    const written = await writeOutputs(
      [{ name: safeName(title || 'document', 'document.pdf'), bytes: result.bytes, pageCount: result.pageCount }],
      settings, false,
    );
    if (!written) return { cancelled: true };
    let note = `Created a ${result.pageCount}-page PDF from text.`;
    if (result.droppedCharacters) note += ` ${result.droppedCharacters} character(s) the standard PDF font cannot draw were left out.`;
    await addHistory({ op: 'text-to-pdf', note, inputs: [], outputs: written.map((w) => w.path) });
    return { outputs: written, note };
  });

  handle('settings:get', async () => ({ settings: await getSettings() }));

  handle('settings:set', async ({ settings }) => {
    const current = await getSettings();
    const next = { ...current };
    const incoming = settings || {};
    if (['ask', 'folder'].includes(incoming.outputMode)) next.outputMode = incoming.outputMode;
    if (typeof incoming.outputDir === 'string') next.outputDir = incoming.outputDir.slice(0, 1000);
    if (typeof incoming.watermarkText === 'string') next.watermarkText = incoming.watermarkText.slice(0, 120);
    for (const key of ['watermarkSize', 'watermarkOpacity', 'watermarkAngle']) {
      if (Number.isFinite(Number(incoming[key]))) next[key] = Number(incoming[key]);
    }
    if (['red', 'gold', 'black', 'gray'].includes(incoming.watermarkColor)) next.watermarkColor = incoming.watermarkColor;
    if (['diagonal', 'header', 'footer'].includes(incoming.watermarkPosition)) next.watermarkPosition = incoming.watermarkPosition;
    if (typeof incoming.openAfterSave === 'boolean') next.openAfterSave = incoming.openAfterSave;
    await writeJson('settings.json', next);
    return { settings: next };
  });

  handle('settings:pick-folder', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose the output folder',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || !result.filePaths[0]) return { folder: '' };
    return { folder: result.filePaths[0] };
  });

  handle('history:get', async () => {
    const history = await readJson('history.json', { items: [] });
    return { items: sanitizeHistoryItems(history.items) };
  });

  handle('history:clear', async () => {
    await writeJson('history.json', { items: [] });
    return { items: [] };
  });

  handle('file:open', async ({ path: filePath }) => {
    if (typeof filePath !== 'string' || !/\.(pdf|txt)$/i.test(filePath)) {
      throw new Error('Only saved PDF or text results can be opened from here.');
    }
    const stat = await fsp.stat(filePath).catch(() => null);
    if (!stat || !stat.isFile()) throw new Error('That file no longer exists.');
    const error = await shell.openPath(filePath);
    if (error) throw new Error(error);
    return {};
  });

  handle('file:reveal', async ({ path: filePath }) => {
    if (typeof filePath !== 'string' || !/\.(pdf|txt)$/i.test(filePath)) {
      throw new Error('Only saved PDF or text results can be shown from here.');
    }
    shell.showItemInFolder(filePath);
    return {};
  });
}

function createWindow() {
  const sizeMatch = /^(\d+)x(\d+)$/.exec(process.env.ARJO_PDF_SIZE || '');
  mainWindow = new BrowserWindow({
    width: sizeMatch ? Number(sizeMatch[1]) : 1180,
    height: sizeMatch ? Number(sizeMatch[2]) : 820,
    minWidth: 700,
    minHeight: 540,
    title: 'ARJO PDF',
    icon: path.join(__dirname, 'icon-512.png'),
    backgroundColor: '#14100c',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (EXTERNAL_ALLOWLIST.has(url)) shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });
  const appPageUrl = require('node:url').pathToFileURL(path.join(__dirname, 'index.html')).href;
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (EXTERNAL_ALLOWLIST.has(url)) {
      event.preventDefault();
      shell.openExternal(url).catch(() => {});
    } else if (url !== appPageUrl) {
      // Never navigate to another local file: the preload bridge would
      // attach to it and expose the PDF file APIs.
      event.preventDefault();
    }
  });
  mainWindow.webContents.on('will-attach-webview', (event) => event.preventDefault());

  mainWindow.loadFile(path.join(__dirname, 'index.html'));

  if (process.env.ARJO_PDF_SMOKE === '1') runSmoke();
}

async function runSmoke() {
  const shotPath = process.env.ARJO_PDF_SHOT || '';
  if (process.env.ARJO_PDF_E2E === '1') {
    // End-to-end IPC check: settings -> text-to-PDF -> rotate -> extract -> history.
    try {
      await new Promise((resolve) => mainWindow.webContents.once('did-finish-load', resolve));
      await new Promise((resolve) => setTimeout(resolve, 500));
      const outDir = process.env.ARJO_PDF_E2E_DIR || '/tmp/arjo-pdf-e2e';
      const report = await mainWindow.webContents.executeJavaScript(`(async () => {
        const api = window.arjoPdf;
        const outDir = ${JSON.stringify('OUT_DIR_PLACEHOLDER')};
        const steps = {};
        steps.settings = await api.setSettings({ outputMode: 'folder', outputDir: outDir });
        steps.created = await api.textToPdf('End to end page text for ARJO PDF.', 'E2E Doc', 12);
        const createdPath = steps.created.outputs && steps.created.outputs[0].path;
        steps.inspect = await api.inspect(createdPath);
        steps.rotated = await api.run('rotate', [createdPath], { spec: 'all', angle: 90 });
        const rotatedPath = steps.rotated.outputs && steps.rotated.outputs[0].path;
        steps.inspectRotated = await api.inspect(rotatedPath);
        steps.extract = await api.extract(createdPath);
        steps.history = await api.getHistory();
        return {
          settingsOk: steps.settings.ok,
          createdOk: steps.created.ok,
          createdPath,
          pages: steps.inspect.pageCount,
          rotatedOk: steps.rotated.ok,
          rotation: steps.inspectRotated.pages && steps.inspectRotated.pages[0].rotation,
          extractText: steps.extract.text,
          historyCount: steps.history.items ? steps.history.items.length : -1,
        };
      })()`.replace('OUT_DIR_PLACEHOLDER', outDir.replace(/\\/g, '\\\\').replace(/"/g, '\\"')));
      console.log(`E2E ${JSON.stringify(report)}`);
      const ok = report.settingsOk && report.createdOk && report.pages === 1
        && report.rotatedOk && report.rotation === 90
        && /End to end/.test(report.extractText || '') && report.historyCount >= 3;
      app.exit(ok ? 0 : 2);
    } catch (err) {
      console.error(`E2E-FAILED ${String((err && err.message) || err)}`);
      app.exit(3);
    }
    return;
  }
  try {
    await new Promise((resolve) => mainWindow.webContents.once('did-finish-load', resolve));
    await new Promise((resolve) => setTimeout(resolve, 700));
    const report = await mainWindow.webContents.executeJavaScript(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const collect = (label, sink) => {
        document.querySelectorAll('body *').forEach((el) => {
          const r = el.getBoundingClientRect();
          const style = getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden') return;
          if (r.width > 0 && (r.right > window.innerWidth + 1 || r.left < -1)) {
            sink.push(label + ': ' + el.tagName + '.' + (el.className || '') + ' right=' + Math.round(r.right) + ' vw=' + window.innerWidth);
          }
        });
        if (document.body.scrollWidth > window.innerWidth + 1) {
          sink.push(label + ': body scrollWidth=' + document.body.scrollWidth + ' vw=' + window.innerWidth);
        }
      };
      const overflow = [];
      collect('initial', overflow);
      // Every tool panel.
      for (const btn of document.querySelectorAll('[data-tool]')) {
        btn.click(); await sleep(30); collect('tool:' + btn.dataset.tool, overflow);
      }
      // Drawer open (menu links must not overlap the fixed footer).
      document.getElementById('menuBtn').click(); await sleep(60);
      collect('drawer-open', overflow);
      const drawer = document.getElementById('drawer').getBoundingClientRect();
      const footerRect = document.querySelector('.arj-footer').getBoundingClientRect();
      const drawerClearsFooter = drawer.bottom <= footerRect.top + 1;
      // Every view.
      for (const btn of document.querySelectorAll('.nav-item')) {
        btn.click(); await sleep(60); collect('view:' + btn.dataset.view, overflow);
      }
      document.querySelector('[data-view="tools"]').click(); await sleep(60);
      collect('back-to-tools', overflow);
      const footer = document.querySelector('.arj-footer');
      const fr = footer ? footer.getBoundingClientRect() : null;
      return {
        title: document.title,
        tools: document.querySelectorAll('[data-tool]').length,
        footerLinks: document.querySelectorAll('.arj-footer .arj-links a').length,
        drawerLinks: document.querySelectorAll('.drawer .arj-links a').length,
        copyLines: [...document.querySelectorAll('.arj-copy')].map((e) => e.textContent.trim()),
        footerAtBottom: fr ? Math.abs(fr.bottom - window.innerHeight) < 2 : false,
        drawerClearsFooter,
        guideSections: document.querySelectorAll('.guide-body section').length,
        horizontalOverflow: overflow.slice(0, 12),
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        hasApi: typeof window.arjoPdf === 'object',
      };
    })()`);
    if (shotPath) {
      const image = await mainWindow.webContents.capturePage();
      await fsp.writeFile(shotPath, image.toPNG());
      report.screenshot = shotPath;
    }
    console.log(`SMOKE ${JSON.stringify(report)}`);
    const ok = report.horizontalOverflow.length === 0
      && report.footerLinks === 3 && report.drawerLinks === 3
      && report.footerAtBottom && report.drawerClearsFooter
      && report.tools === 10 && report.hasApi;
    app.exit(ok ? 0 : 2);
  } catch (err) {
    console.error(`SMOKE-FAILED ${String((err && err.message) || err)}`);
    app.exit(3);
  }
}

app.whenReady().then(() => {
  // Deny every permission except clipboard write from this app's own
  // page: denying all also broke the Extract "Copy" button, which
  // needs clipboard-sanitized-write in Electron.
  const appPageUrl = require('node:url').pathToFileURL(path.join(__dirname, 'index.html')).href;
  const clipboardAllowed = (webContents, permission, requestingUrl) => (
    permission === 'clipboard-sanitized-write'
    && mainWindow && webContents === mainWindow.webContents
    && (!requestingUrl || requestingUrl === appPageUrl || requestingUrl === 'file://'));
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    callback(clipboardAllowed(webContents, permission, details && details.requestingUrl));
  });
  session.defaultSession.setPermissionCheckHandler((webContents, permission, requestingOrigin) => (
    clipboardAllowed(webContents, permission, requestingOrigin)));
  registerIpc();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
