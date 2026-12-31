/* Packaged install test: verifies the built Linux artifacts, not the
   source tree. For each artifact it extracts the package into a temporary
   directory (AppImage --appimage-extract, .deb via dpkg-deb -x), checks the
   desktop entry, icon and app.asar contents, then launches the packaged
   binary under Xvfb with the in-app smoke hook and asserts a clean report.
   The whole process group is killed on timeout and verified gone.
   This is an extraction-level install check: it does not run maintainer
   scripts or install into the system, so a real desktop install remains
   a separate manual check.
 *
 * Usage:
 *   npm run dist:linux                 # build artifacts into dist/ first
 *   node tests/packaged-install.mjs    # test every artifact in dist/
 *   node tests/packaged-install.mjs path/to/ARJO-PDF-1.0.0-linux-x64.AppImage
 *   node tests/packaged-install.mjs --build   # build, then test
 *
 * Exit codes: 0 = all artifacts passed, 1 = a check failed,
 * 2 = NOT TESTED (no artifact, or no display/Xvfb available). */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);
const REQUIRED_ASAR_ENTRIES = [
  '/main.js', '/preload.js', '/core.js', '/index.html', '/style.css',
  '/app.js', '/guide.js', '/outputs.js', '/icon-512.png', '/LICENSE', '/GUIDE.md',
  '/node_modules/pdf-lib/package.json',
];

let checks = 0;
let failures = 0;
function check(name, condition, detail = '') {
  checks += 1;
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (!condition) failures += 1;
  return condition;
}

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

function isExecutable(file) {
  try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); }
  catch { return false; }
}

/* Launch the packaged binary with the smoke hook; resolve with its output.
   Kills the whole process group on timeout so no orphan survives. */
function launchSmoke(binary, workDir, label) {
  return new Promise((resolve) => {
    const env = {
      ...process.env,
      HOME: path.join(workDir, 'home'),
      XDG_CONFIG_HOME: path.join(workDir, 'config'),
      ARJO_PDF_SMOKE: '1',
      ARJO_PDF_SIZE: '1180x820',
      ELECTRON_DISABLE_SECURITY_WARNINGS: '1',
    };
    fs.mkdirSync(env.HOME, { recursive: true });
    fs.mkdirSync(env.XDG_CONFIG_HOME, { recursive: true });
    const hasXvfb = spawnSync('which', ['xvfb-run'], { encoding: 'utf8' }).status === 0;
    const command = !process.env.DISPLAY && hasXvfb ? 'xvfb-run' : binary;
    const args = command === 'xvfb-run'
      ? ['-a', binary, '--no-sandbox', '--disable-gpu']
      : ['--no-sandbox', '--disable-gpu'];
    const child = spawn(command, args, {
      cwd: workDir, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout = (stdout + d).slice(-20000); });
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
    let timedOut = false;
    const killGroup = (signal) => { try { process.kill(-child.pid, signal); } catch { /* gone */ } };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup('SIGTERM');
      setTimeout(() => killGroup('SIGKILL'), 3000).unref();
    }, 90000);
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ status: null, stdout, stderr: `${stderr}\n${err.message}`, timedOut });
    });
    child.on('close', async (status) => {
      clearTimeout(timer);
      // Nothing from the packaged process group may remain. Poll briefly:
      // xvfb-run's X server can outlive the app by a moment while it shuts
      // down, which is not an orphan.
      const groupAlive = () => {
        try { process.kill(-child.pid, 0); return true; } catch { return false; }
      };
      const waitGone = async (ms) => {
        const deadline = Date.now() + ms;
        while (groupAlive() && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 100));
        }
        return !groupAlive();
      };
      let gone = await waitGone(3000);
      if (!gone) {
        killGroup('SIGKILL');
        gone = await waitGone(1000);
      }
      check(`${label}: no packaged processes left after exit`, gone);
      resolve({ status, stdout, stderr, timedOut });
    });
  });
}

async function testArtifact(artifact) {
  const label = path.basename(artifact);
  console.log(`\n== ${label} ==`);
  if (!check(`${label}: artifact exists and is non-empty`,
    fs.existsSync(artifact) && fs.statSync(artifact).size > 0,
    fs.existsSync(artifact) ? `${fs.statSync(artifact).size} bytes` : 'missing')) return;

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'arjo-pdf-packaged-'));
  try {
    const extractDir = path.join(work, 'extracted');
    fs.mkdirSync(extractDir, { recursive: true });
    let binary = null;
    if (artifact.endsWith('.AppImage')) {
      if (!check(`${label}: AppImage is executable`, isExecutable(artifact))) return;
      const extract = spawnSync(path.resolve(artifact), ['--appimage-extract'], {
        cwd: extractDir, encoding: 'utf8', timeout: 120000,
      });
      const squash = path.join(extractDir, 'squashfs-root');
      if (!check(`${label}: AppImage extracts`, extract.status === 0 && fs.existsSync(squash),
        (extract.stderr || '').slice(-300))) return;
      binary = path.join(squash, 'AppRun');
      check(`${label}: AppRun entry point exists`, isExecutable(binary));
    } else if (artifact.endsWith('.deb')) {
      const info = spawnSync('dpkg-deb', ['--info', artifact], { encoding: 'utf8' });
      check(`${label}: dpkg-deb reads package metadata`,
        info.status === 0 && /Package:/.test(info.stdout || ''),
        (info.stdout || '').split('\n').find((l) => l.includes('Package:')) || '');
      // Ubuntu 24.04 renamed libgtk-3-0/libatspi2.0-0/libasound2 to *t64;
      // the built .deb must carry t64-first alternatives so apt can resolve
      // it on 24.04 and on older releases alike.
      const dependsLine = (info.stdout || '').split('\n')
        .find((l) => l.trim().startsWith('Depends:')) || '';
      for (const alternative of [
        'libgtk-3-0t64 | libgtk-3-0',
        'libatspi2.0-0t64 | libatspi2.0-0',
        'libasound2t64 | libasound2',
      ]) {
        check(`${label}: Depends includes ${alternative}`,
          dependsLine.includes(alternative), dependsLine.trim());
      }
      const extract = spawnSync('dpkg-deb', ['-x', artifact, extractDir], {
        encoding: 'utf8', timeout: 120000,
      });
      if (!check(`${label}: .deb extracts`, extract.status === 0,
        (extract.stderr || '').slice(-300))) return;
    } else {
      check(`${label}: artifact type is AppImage or .deb`, false);
      return;
    }

    const files = walk(extractDir);
    // Desktop entry: present, names the app, Exec target shipped, icon shipped.
    const desktopFile = files.find((f) => f.endsWith('.desktop'));
    if (check(`${label}: desktop entry shipped`, Boolean(desktopFile))) {
      const desktop = fs.readFileSync(desktopFile, 'utf8');
      check(`${label}: desktop entry names ARJO PDF`, /^Name=ARJO PDF$/m.test(desktop));
      const execLine = (desktop.match(/^Exec=(.+)$/m) || [])[1] || '';
      // Exec may be a quoted path containing spaces: "/opt/ARJO PDF/arjo-pdf" %U
      const quotedExec = execLine.match(/^"([^"]+)"/);
      const execTarget = quotedExec ? quotedExec[1] : execLine.split(/\s+/)[0];
      const execBase = path.basename(execTarget || '');
      const shipped = files.filter((f) => path.basename(f) === execBase && isExecutable(f));
      check(`${label}: desktop Exec target shipped and executable`, shipped.length > 0, execLine);
      if (!binary && shipped.length) {
        // Prefer the largest matching executable (the Electron binary).
        binary = shipped.sort((a, b) => fs.statSync(b).size - fs.statSync(a).size)[0];
      }
      const iconName = (desktop.match(/^Icon=(.+)$/m) || [])[1]?.trim();
      check(`${label}: desktop icon shipped`,
        Boolean(iconName) && files.some((f) => path.basename(f).startsWith(iconName)),
        iconName || 'no Icon= line');
    }

    // app.asar must contain the full app plus its runtime dependency.
    const asarFile = files.find((f) => path.basename(f) === 'app.asar');
    if (check(`${label}: resources/app.asar shipped`, Boolean(asarFile))) {
      let entries = null;
      try {
        entries = require('@electron/asar').listPackage(asarFile);
      } catch (err) {
        check(`${label}: app.asar readable via @electron/asar (run npm install)`, false, err.message);
      }
      if (entries) {
        for (const required of REQUIRED_ASAR_ENTRIES) {
          check(`${label}: asar contains ${required}`, entries.includes(required));
        }
      }
    }

    if (!check(`${label}: packaged binary found`, Boolean(binary) && isExecutable(binary),
      binary || 'none')) return;
    const run = await launchSmoke(binary, work, label);
    const smokeLine = run.stdout.split('\n').find((l) => l.startsWith('SMOKE '));
    check(`${label}: packaged binary launches and exits cleanly`,
      run.status === 0 && !run.timedOut,
      `exit=${run.status}${run.timedOut ? ' (timed out)' : ''} ${(run.stderr || '').slice(-300)}`);
    if (check(`${label}: smoke report emitted`, Boolean(smokeLine))) {
      const report = JSON.parse(smokeLine.slice('SMOKE '.length));
      check(`${label}: no horizontal overflow in packaged UI`,
        Array.isArray(report.horizontalOverflow) && report.horizontalOverflow.length === 0,
        JSON.stringify(report.horizontalOverflow || []).slice(0, 200));
      check(`${label}: all 10 tools and A.R.J links present`,
        report.tools === 10 && report.footerLinks === 3 && report.drawerLinks === 3 && report.hasApi === true,
        `tools=${report.tools} footer=${report.footerLinks} drawer=${report.drawerLinks}`);
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--build')) {
    console.log('Building Linux artifacts (electron-builder --linux AppImage deb)...');
    const build = spawnSync('npx', ['electron-builder', '--linux', 'AppImage', 'deb', '--x64'], {
      cwd: root, stdio: 'inherit', timeout: 900000,
    });
    if (build.status !== 0) {
      console.error('FAIL  artifact build failed');
      process.exit(1);
    }
  }
  let artifacts = args.filter((a) => a !== '--build').map((a) => path.resolve(a));
  if (!artifacts.length) {
    const dist = path.join(root, 'dist');
    artifacts = fs.existsSync(dist)
      ? fs.readdirSync(dist)
        .filter((name) => name.endsWith('.AppImage') || name.endsWith('.deb'))
        .sort()
        .map((name) => path.join(dist, name))
      : [];
  }
  if (!artifacts.length) {
    console.error('NOT TESTED: no packaged artifact found. Run `npm run dist:linux` '
      + '(or pass --build / an artifact path), then rerun this script. '
      + 'Packaged install has not been verified.');
    process.exit(2);
  }
  if (!process.env.DISPLAY
    && spawnSync('which', ['xvfb-run'], { encoding: 'utf8' }).status !== 0) {
    console.error('NOT TESTED: no DISPLAY and no xvfb-run available to launch the packaged binary.');
    process.exit(2);
  }
  for (const artifact of artifacts) await testArtifact(artifact);
  console.log(failures
    ? `\nPackaged install: ${failures}/${checks} checks FAILED`
    : `\nPackaged install: all ${checks} checks passed for ${artifacts.length} artifact(s)`);
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error(`FAIL  packaged install test crashed: ${err.stack || err}`);
  process.exit(1);
});
