/* Real IPC end-to-end check through the Electron main process:
   settings (folder mode) -> text-to-PDF -> inspect -> rotate -> extract
   -> history, verifying files actually written to disk. */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const electron = path.join(root, 'node_modules', '.bin', 'electron');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'arjo-pdf-e2e-'));
const outDir = path.join(work, 'out');
fs.mkdirSync(outDir, { recursive: true });

const env = {
  ...process.env,
  ARJO_PDF_SMOKE: '1',
  ARJO_PDF_E2E: '1',
  ARJO_PDF_E2E_DIR: outDir,
  XDG_CONFIG_HOME: path.join(work, 'config'),
  ELECTRON_DISABLE_SECURITY_WARNINGS: '1',
};
const args = ['--no-sandbox', '--disable-gpu', root];
const hasXvfb = spawnSync('which', ['xvfb-run'], { encoding: 'utf8' }).status === 0;
const result = spawnSync(
  hasXvfb ? 'xvfb-run' : electron,
  hasXvfb ? ['-a', electron, ...args] : args,
  { cwd: root, env, encoding: 'utf8', timeout: 90000 },
);
const line = (result.stdout || '').split('\n').find((l) => l.startsWith('E2E '));
console.log(line || '(no E2E line)');
console.log('files written:', fs.readdirSync(outDir));
if (result.status !== 0 || !line) {
  if (result.stderr) console.error(result.stderr.split('\n').slice(-8).join('\n'));
  console.error('E2E FAILED');
  process.exit(1);
}
const report = JSON.parse(line.slice(4));
const pdfs = fs.readdirSync(outDir).filter((name) => name.endsWith('.pdf'));
if (pdfs.length < 2 || report.rotation !== 90) {
  console.error('E2E FAILED: expected created + rotated PDFs on disk');
  process.exit(1);
}
console.log(`E2E PASS (${pdfs.length} PDFs written, rotation=${report.rotation}, history=${report.historyCount})`);
fs.rmSync(work, { recursive: true, force: true });
