/* Real Electron launch smoke + overflow check under Xvfb (when available).
   Runs the packaged entry point (main.js) at desktop and narrow sizes,
   clicks through every tool panel, the drawer and every view inside the
   app, and fails on any horizontal overflow or footer overlap. */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const electron = path.join(root, 'node_modules', '.bin', 'electron');
if (!fs.existsSync(electron)) {
  console.error('Electron is not installed. Run npm install first.');
  process.exit(1);
}

const sizes = process.argv[2] ? [process.argv[2]] : ['1180x820', '760x640', '700x900'];
let failures = 0;

for (const size of sizes) {
  const shot = path.join('/tmp', `arjo-pdf-smoke-${size}.png`);
  const env = {
    ...process.env,
    ARJO_PDF_SMOKE: '1',
    ARJO_PDF_SIZE: size,
    ARJO_PDF_SHOT: shot,
    ELECTRON_DISABLE_SECURITY_WARNINGS: '1',
  };
  const args = ['--no-sandbox', '--disable-gpu', root];
  const hasXvfb = spawnSync('which', ['xvfb-run'], { encoding: 'utf8' }).status === 0;
  const command = hasXvfb ? 'xvfb-run' : electron;
  const commandArgs = hasXvfb ? ['-a', electron, ...args] : args;
  const result = spawnSync(command, commandArgs, {
    cwd: root, env, encoding: 'utf8', timeout: 90000,
  });
  const smokeLine = (result.stdout || '').split('\n').find((line) => line.startsWith('SMOKE '));
  console.log(`[${size}] exit=${result.status} ${smokeLine || '(no SMOKE line)'}`);
  if (result.status !== 0 || !smokeLine) {
    failures += 1;
    if (result.stderr) console.error(result.stderr.split('\n').slice(-8).join('\n'));
  } else {
    const report = JSON.parse(smokeLine.slice('SMOKE '.length));
    console.log(`[${size}] overflow=${report.horizontalOverflow.length} tools=${report.tools} `
      + `footerLinks=${report.footerLinks} drawerLinks=${report.drawerLinks} `
      + `drawerClearsFooter=${report.drawerClearsFooter} guideSections=${report.guideSections} `
      + `screenshot=${shot} (${fs.existsSync(shot) ? fs.statSync(shot).size : 0} bytes)`);
  }
}

if (failures > 0) {
  console.error(`Smoke FAILED for ${failures} size(s).`);
  process.exit(1);
}
console.log('Smoke PASS for all sizes.');
