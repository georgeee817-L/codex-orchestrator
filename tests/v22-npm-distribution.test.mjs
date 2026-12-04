import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ORCH_ROOT,
  resolveDefaultConfigDir,
  resolveDefaultHomeDir,
  resolveDefaultStateDir,
} from '../src/config.mjs';
import { loadTestRuntime } from './helpers/test-runtime.mjs';

const realRuntime = loadTestRuntime();

function resolveNpmCmd(nodeExe) {
  if (process.platform === 'win32') {
    const sibling = path.join(path.dirname(nodeExe), 'npm.cmd');
    if (fs.existsSync(sibling)) return sibling;
    return 'npm.cmd';
  }
  const sibling = path.join(path.dirname(nodeExe), 'npm');
  if (fs.existsSync(sibling)) return sibling;
  return 'npm';
}

function runNpm(args, opts = {}) {
  const npmCmd = resolveNpmCmd(realRuntime.node_exe);
  if (process.platform === 'win32') {
    return spawnSync('cmd.exe', ['/d', '/c', npmCmd, ...args], {
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      ...opts,
    });
  }
  return spawnSync(npmCmd, args, {
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    ...opts,
  });
}

test('V22.1: resolveDefaultHomeDir respects MACA_HOME, local repo checkout, and node_modules ~/.maca isolation', () => {
  const fakeHome = path.join(os.tmpdir(), 'maca-fake-user-home');
  const fakeCustom = path.join(os.tmpdir(), 'maca-custom-home');

  // 1. Explicit macaHome overrides everything
  assert.equal(resolveDefaultHomeDir({ macaHome: fakeCustom, homedir: fakeHome }), path.resolve(fakeCustom));
  assert.equal(
    resolveDefaultConfigDir({ macaHome: fakeCustom, homedir: fakeHome }),
    path.join(path.resolve(fakeCustom), 'config')
  );
  assert.equal(
    resolveDefaultStateDir({ macaHome: fakeCustom, homedir: fakeHome }),
    path.join(path.resolve(fakeCustom), 'state')
  );

  // 2. Local git repo checkout uses ORCH_ROOT when MACA_HOME is unset
  const prevHome = process.env.MACA_HOME;
  delete process.env.MACA_HOME;
  try {
    assert.equal(resolveDefaultHomeDir({ orchRoot: ORCH_ROOT, homedir: fakeHome }), ORCH_ROOT);

    // 3. Simulated global/npx install inside node_modules resolves to ~/.maca
    const nmRoot = path.join(os.tmpdir(), 'global-prefix', 'node_modules', 'maca-orchestrator');
    assert.equal(
      resolveDefaultHomeDir({ orchRoot: nmRoot, homedir: fakeHome }),
      path.join(fakeHome, '.maca')
    );

    // 4. Non-git extracted directory without config/runtime.json also resolves to ~/.maca
    const isolatedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maca-nogit-'));
    try {
      assert.equal(
        resolveDefaultHomeDir({ orchRoot: isolatedDir, homedir: fakeHome }),
        path.join(fakeHome, '.maca')
      );
    } finally {
      fs.rmSync(isolatedDir, { recursive: true, force: true });
    }
  } finally {
    if (prevHome !== undefined) process.env.MACA_HOME = prevHome;
  }
});

test('V22.2: bin/maca.mjs handles --version, --help, and host config generation', () => {
  const binPath = path.join(ORCH_ROOT, 'bin', 'maca.mjs');
  const pkg = JSON.parse(fs.readFileSync(path.join(ORCH_ROOT, 'package.json'), 'utf8'));

  const verRes = spawnSync(realRuntime.node_exe, [binPath, '--version'], {
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
  assert.equal(verRes.status, 0, verRes.stderr);
  assert.equal(verRes.stdout.trim(), `${pkg.name} v${pkg.version}`);

  const helpRes = spawnSync(realRuntime.node_exe, [binPath, '--help'], {
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
  assert.equal(helpRes.status, 0, helpRes.stderr);
  assert.ok(helpRes.stdout.includes('maca setup'));
  assert.ok(helpRes.stdout.includes('MACA_HOME'));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'maca-v22-bin-'));
  try {
    const outDir = path.join(tmp, 'codex-host');
    const hostRes = spawnSync(realRuntime.node_exe, [binPath, 'host', 'codex', '--out', outDir], {
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      env: { ...process.env, MACA_HOME: path.join(tmp, 'home') },
    });
    assert.equal(hostRes.status, 0, hostRes.stderr || hostRes.stdout);
    assert.ok(fs.existsSync(path.join(outDir, 'codex-mcp.toml')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V22.3: npm pack excludes local secrets/state and packed tarball executes bin/maca.mjs standalone', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'maca-v22-pack-'));
  const extractDir = path.join(tmp, 'extracted');
  const macaHome = path.join(tmp, 'maca-home');
  fs.mkdirSync(extractDir, { recursive: true });

  try {
    const packRes = runNpm(['pack', '--json', '--pack-destination', tmp], { cwd: ORCH_ROOT });
    assert.equal(packRes.status, 0, `npm pack failed: ${packRes.stderr || packRes.stdout}`);

    const packInfo = JSON.parse(packRes.stdout.trim());
    assert.ok(Array.isArray(packInfo) && packInfo.length === 1);
    const entry = packInfo[0];
    const packedPaths = entry.files.map((f) => f.path);

    // Must include essential runtime & CLI files
    assert.ok(packedPaths.includes('bin/maca.mjs'), 'Missing bin/maca.mjs in tarball');
    assert.ok(packedPaths.includes('src/mcp-adapter.mjs'), 'Missing src/mcp-adapter.mjs in tarball');
    assert.ok(packedPaths.includes('src/runtime-detect.mjs'), 'Missing src/runtime-detect.mjs in tarball');
    assert.ok(packedPaths.includes('scripts/setup.mjs'), 'Missing scripts/setup.mjs in tarball');
    assert.ok(packedPaths.includes('examples/contract-mismatch-demo/run-demo.mjs'), 'Missing demo in tarball');

    // Must NEVER leak local secrets, state, scratch, or tests
    for (const forbidden of [
      'config/runtime.json',
      'config/projects.json',
      'config/secrets.env',
      'PILOT_REPORT.md',
    ]) {
      assert.equal(packedPaths.includes(forbidden), false, `Forbidden file leaked into tarball: ${forbidden}`);
    }
    assert.equal(
      packedPaths.some((p) => p.startsWith('state/') || p.startsWith('scratch/') || p.startsWith('tests/')),
      false,
      'Tarball must not include state/, scratch/, or tests/'
    );

    // Extract tarball outside the repo and run bin/maca.mjs --version & demo standalone
    const tgzPath = path.join(tmp, entry.filename);
    assert.ok(fs.existsSync(tgzPath), `Expected packed tarball at ${tgzPath}`);
    const tarRes = spawnSync('tar', ['-xzf', tgzPath, '-C', extractDir], {
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
    });
    assert.equal(tarRes.status, 0, `tar extract failed: ${tarRes.stderr}`);

    const installedBin = path.join(extractDir, 'package', 'bin', 'maca.mjs');
    assert.ok(fs.existsSync(installedBin));

    const verRes = spawnSync(realRuntime.node_exe, [installedBin, '--version'], {
      cwd: tmp,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      env: { ...process.env, MACA_HOME: macaHome },
    });
    assert.equal(verRes.status, 0, verRes.stderr);
    assert.ok(verRes.stdout.includes('maca-orchestrator v'));

    const demoRes = spawnSync(realRuntime.node_exe, [installedBin, 'demo'], {
      cwd: tmp,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      env: { ...process.env, MACA_HOME: macaHome, MACA_TEST_SYNTHETIC_RUNTIME: '1' },
    });
    assert.equal(demoRes.status, 0, `Standalone tarball demo failed: ${demoRes.stderr || demoRes.stdout}`);
    const demoJson = JSON.parse(demoRes.stdout.trim());
    assert.equal(demoJson.ok, true);
    assert.equal(demoJson.steps.integration_caught_mismatch, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
