import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { HOST_ADAPTERS } from '../cli/hosts/index.mjs';
import { ensureInitHosts } from '../cli/init-hosts.mjs';
import { promptMultiSelect } from '../cli/prompt.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeFakeTty() {
  const input = new PassThrough();
  input.isRaw = false;
  input.setRawMode = (flag) => {
    input.isRaw = Boolean(flag);
  };
  let written = '';
  const output = {
    write(chunk) {
      written += String(chunk);
    },
    getText() {
      return written;
    },
  };
  return { input, output };
}

test('promptMultiSelect supports navigation, Space toggle, a select-all, Enter confirm, and Esc cancel', async () => {
  // 1. Move down, toggle off second item, confirm with Enter
  const t1 = makeFakeTty();
  const p1 = promptMultiSelect({
    title: 'Select hosts',
    items: [
      { value: 'claude', label: 'claude', hint: '未安装', checked: true },
      { value: 'codex', label: 'codex', hint: '未安装', checked: true },
      { value: 'cursor', label: 'cursor', hint: '已安装', checked: false },
    ],
    input: t1.input,
    output: t1.output,
  });
  t1.input.write('\x1b[B'); // down to codex
  t1.input.write(' '); // uncheck codex
  t1.input.write('\r'); // enter
  const r1 = await p1;
  assert.deepEqual(r1, { cancelled: false, selected: ['claude'] });
  assert.equal(t1.input.isRaw, false);

  // 2. Press 'a' to select all, then Enter
  const t2 = makeFakeTty();
  const p2 = promptMultiSelect({
    title: 'Select hosts',
    items: [
      { value: 'claude', label: 'claude', checked: true },
      { value: 'codex', label: 'codex', checked: false },
    ],
    input: t2.input,
    output: t2.output,
  });
  t2.input.write('a');
  t2.input.write('\r');
  const r2 = await p2;
  assert.deepEqual(r2, { cancelled: false, selected: ['claude', 'codex'] });

  // 3. Press Esc to cancel
  const t3 = makeFakeTty();
  const p3 = promptMultiSelect({
    title: 'Select hosts',
    items: [{ value: 'claude', label: 'claude', checked: true }],
    input: t3.input,
    output: t3.output,
  });
  t3.input.write('\x1b');
  const r3 = await p3;
  assert.deepEqual(r3, { cancelled: true, selected: [] });
});

test('ensureInitHosts skips when no hosts or --no-install, prompts interactively when pending, and skips prompt once healthy', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-init-hosts-'));
  try {
    const emptyEnv = { PATH: '', HOME: path.join(tmp, 'empty-home'), USERPROFILE: path.join(tmp, 'empty-home') };
    const noHost = await ensureInitHosts({ repoRoot: REPO_ROOT, env: emptyEnv, offline: true, isInteractive: true });
    assert.equal(noHost.mode, 'skipped');
    assert.equal(noHost.reason, 'no-hosts-detected');

    const claudeCfg = path.join(tmp, 'claude-home');
    const codexCfg = path.join(tmp, 'codex-home');
    fs.mkdirSync(claudeCfg, { recursive: true });
    fs.mkdirSync(codexCfg, { recursive: true });
    const env = {
      PATH: '',
      HOME: path.join(tmp, 'empty-home'),
      USERPROFILE: path.join(tmp, 'empty-home'),
      CLAUDE_CONFIG_DIR: claudeCfg,
      CODEX_HOME: codexCfg,
    };

    // --no-install skips everything
    const skippedFlag = await ensureInitHosts({
      repoRoot: REPO_ROOT,
      env,
      noInstall: true,
      isInteractive: true,
    });
    assert.equal(skippedFlag.mode, 'skipped');
    assert.equal(skippedFlag.reason, 'no-install');

    // --dry-run reports pending hosts without prompting or writing
    let promptCalls = 0;
    const dry = await ensureInitHosts({
      repoRoot: REPO_ROOT,
      env,
      offline: true,
      dryRun: true,
      isInteractive: true,
      promptSelect: async () => {
        promptCalls += 1;
        return { cancelled: false, selected: [] };
      },
    });
    assert.equal(dry.mode, 'dry-run');
    assert.deepEqual(dry.pending.sort(), ['claude', 'codex']);
    assert.equal(promptCalls, 0);
    assert.equal(fs.existsSync(path.join(claudeCfg, 'skills', 'sdd')), false);

    // Interactive TTY: cancel skips install cleanly
    const cancelled = await ensureInitHosts({
      repoRoot: REPO_ROOT,
      env,
      offline: true,
      isInteractive: true,
      promptSelect: async ({ items }) => {
        assert.equal(items.length, 2);
        assert.equal(items.every((i) => i.checked && i.hint === '未安装'), true);
        return { cancelled: true, selected: [] };
      },
    });
    assert.equal(cancelled.mode, 'skipped');
    assert.equal(cancelled.reason, 'cancelled');

    // Interactive TTY: user selects only codex -> installs codex, skips claude
    const prompted = await ensureInitHosts({
      repoRoot: REPO_ROOT,
      env,
      offline: true,
      isInteractive: true,
      promptSelect: async () => ({ cancelled: false, selected: ['codex'] }),
    });
    assert.equal(prompted.mode, 'prompted');
    assert.deepEqual(prompted.installed, ['codex']);
    assert.deepEqual(prompted.skipped, ['claude']);
    assert.equal(HOST_ADAPTERS.codex.doctor(env).healthy, true);
    assert.equal(HOST_ADAPTERS.claude.doctor(env).healthy, false);

    // Non-TTY (or --yes): silently auto-installs remaining pending host (claude) without prompting
    const auto = await ensureInitHosts({
      repoRoot: REPO_ROOT,
      env,
      offline: true,
      isInteractive: false,
      promptSelect: async () => {
        throw new Error('Should not prompt in non-TTY mode');
      },
    });
    assert.equal(auto.mode, 'auto');
    assert.deepEqual(auto.ready, ['codex']);
    assert.deepEqual(auto.installed, ['claude']);
    assert.equal(HOST_ADAPTERS.claude.doctor(env).healthy, true);

    // Subsequent run when all detected hosts are healthy -> already-ready, zero prompts
    const ready = await ensureInitHosts({
      repoRoot: REPO_ROOT,
      env,
      offline: true,
      isInteractive: true,
      promptSelect: async () => {
        throw new Error('Should not prompt when all hosts are already ready');
      },
    });
    assert.equal(ready.mode, 'already-ready');
    assert.deepEqual(ready.ready.sort(), ['claude', 'codex']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('sdd init CLI auto-installs pending host in non-TTY mode and reports already-ready on second run', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-init-cli-e2e-'));
  try {
    const repoDir = path.join(tmp, 'repo');
    const codexCfg = path.join(tmp, 'codex-home');
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(codexCfg, { recursive: true });
    spawnSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });

    const env = {
      PATH: process.env.PATH,
      HOME: path.join(tmp, 'isolated-home'),
      USERPROFILE: path.join(tmp, 'isolated-home'),
      CODEX_HOME: codexCfg,
    };

    const run1 = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'cli', 'index.mjs'), 'init', '--cwd', repoDir, '--offline', '--json'],
      { encoding: 'utf8', env }
    );
    assert.equal(run1.status, 0, run1.stderr);
    const out1 = JSON.parse(run1.stdout);
    assert.equal(out1.hosts.mode, 'auto');
    assert.deepEqual(out1.hosts.installed, ['codex']);

    const run2 = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'cli', 'index.mjs'), 'init', '--cwd', repoDir, '--offline', '--json'],
      { encoding: 'utf8', env }
    );
    assert.equal(run2.status, 0, run2.stderr);
    const out2 = JSON.parse(run2.stdout);
    assert.equal(out2.hosts.mode, 'already-ready');
    assert.deepEqual(out2.hosts.ready, ['codex']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ensureInitHosts unchecks antigravity when agy CLI is absent on PATH and skips it in non-TTY mode', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-init-agy-nocli-'));
  try {
    const fakeHome = path.join(tmp, 'home');
    fs.mkdirSync(path.join(fakeHome, '.gemini', 'config', 'plugins'), { recursive: true });
    const env = { PATH: '', HOME: fakeHome, USERPROFILE: fakeHome };

    let promptedItems = null;
    const interactiveRes = await ensureInitHosts({
      repoRoot: REPO_ROOT,
      env,
      isInteractive: true,
      promptSelect: async ({ items }) => {
        promptedItems = items;
        return { selected: [], cancelled: false };
      },
    });
    assert.equal(interactiveRes.mode, 'skipped');
    const agyItem = promptedItems.find((i) => i.value === 'antigravity');
    assert.ok(agyItem);
    assert.equal(agyItem.checked, false);
    assert.match(agyItem.hint, /未找到 agy 命令/);

    const nonTtyRes = await ensureInitHosts({
      repoRoot: REPO_ROOT,
      env,
      isInteractive: false,
    });
    assert.deepEqual(nonTtyRes.installed, []);
    assert.equal(nonTtyRes.failures, undefined);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
