import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadTestRuntime } from './helpers/test-runtime.mjs';
import { assertInsideRoot, normalizeRelPath } from '../src/path-guard.mjs';
import { assertAllowedCommandBin, assertAllowedPromptFile, resolveProject } from '../src/registry.mjs';
import { runGit, validateTaskId } from '../src/workspace-manager.mjs';

const runtime = loadTestRuntime();

function makeTmpGitRepo(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.writeFileSync(path.join(dir, 'README.md'), 'ok\n', 'utf8');
  assert.equal(runGit(runtime.git_exe, dir, ['init', '-q']).status, 0);
  assert.equal(runGit(runtime.git_exe, dir, ['config', 'user.name', 'Test']).status, 0);
  assert.equal(runGit(runtime.git_exe, dir, ['config', 'user.email', 'test@local']).status, 0);
  assert.equal(runGit(runtime.git_exe, dir, ['add', '-A']).status, 0);
  assert.equal(runGit(runtime.git_exe, dir, ['commit', '-q', '-m', 'init']).status, 0);
  return dir;
}

test('M1: rejects unknown project, disallowed mode, integrate on review-only, and git subdir root', () => {
  const root = makeTmpGitRepo('m1-proj-');
  const subdir = path.join(root, 'sub');
  fs.mkdirSync(subdir);
  try {
    const projectsConfig = {
      projects: [
        {
          project_id: 'review-only',
          root_path: root,
          allowed_modes: ['review'],
          sandbox_mode: 'read-only',
          allowed_command_bins: [runtime.node_exe],
          allowed_prompt_roots: [root],
        },
        {
          project_id: 'bad-subdir',
          root_path: subdir,
          allowed_modes: ['review'],
        },
      ],
    };
    assert.throws(() => resolveProject('missing-proj', 'review', projectsConfig, null, runtime), /Unknown project_id/);
    assert.throws(() => resolveProject('review-only', 'implement', projectsConfig, null, runtime), /not allowed/);
    assert.throws(() => resolveProject('review-only', 'integrate', projectsConfig, null, runtime), /not allowed/);
    assert.throws(() => resolveProject('bad-subdir', 'review', projectsConfig, null, runtime), /toplevel/);

    const ok = resolveProject(
      'review-only',
      'review',
      projectsConfig,
      { modify: ['src\\中文 文件.mjs'], create: [], delete: [] },
      runtime
    );
    assert.equal(ok.normalized_changes.modify[0], 'src/中文 文件.mjs');
    assert.equal(ok.sandbox_mode, 'read-only');

    const disallowedBin = process.platform === 'win32' ? 'C:\\Windows\\System32\\cmd.exe' : '/bin/sh';
    const outsidePrompt = process.platform === 'win32' ? 'C:\\Windows\\System32\\drivers\\etc\\hosts' : '/etc/hosts';
    assert.throws(() => assertAllowedCommandBin(disallowedBin, ok.allowed_command_bins), /allowed_command_bins/);
    assert.throws(() => assertAllowedPromptFile(outsidePrompt, ok.allowed_prompt_roots), /escapes allowed_prompt_roots/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('M1: rejects traversal, ADS colons, illegal chars, superscript COM/LPT, .git, and dot task IDs', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm1-path-'));
  try {
    for (const badId of ['', '.', '..', '../x', '.hidden', 'a.', 'a/b']) {
      assert.throws(() => validateTaskId(badId), `Expected validateTaskId rejection for ${JSON.stringify(badId)}`);
    }
    assert.equal(validateTaskId('T-2026.11-01_a'), 'T-2026.11-01_a');

    for (const bad of [
      '',
      '../outside.txt',
      'a/../../outside.txt',
      'C:\\Windows\\System32\\cmd.exe',
      '/etc/passwd',
      '\\\\server\\share\\file.txt',
      '.git/hooks/pre-commit',
      'sub/.GIT/config',
      'CON',
      'src/NUL.txt',
      'COM\u00b9',
      'LPT\u00b2.txt',
      'file.txt:ads_stream',
      'bad\0name.txt',
      'trailing-space ',
    ]) {
      assert.throws(() => assertInsideRoot(root, bad), `Expected rejection for ${JSON.stringify(bad)}`);
    }
    assert.equal(normalizeRelPath('./src\\nested\\hello world.mjs'), 'src/nested/hello world.mjs');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('M1: rejects directory symlink or NTFS junction escaping root or ancestor', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm1-root-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'm1-outside-'));
  try {
    const junctionPath = path.join(root, 'escape-link');
    fs.symlinkSync(outside, junctionPath, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => assertInsideRoot(root, 'escape-link/secret.txt'), /Symlink or junction/);
    assert.throws(() => assertInsideRoot(root, 'escape-link'), /Symlink or junction/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});
