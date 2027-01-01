// End-to-end tests for Claude-compatible native SessionStart/Stop hooks
// (Claude Code, CodeBuddy CLI, WorkBuddy): non-destructive settings.json merge,
// doctor --fix repair, clean uninstall, and real subprocess exit-2 stop blocking + fuse.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  auditClaudeHooks,
  buildHookCommand,
  installClaudeHooks,
  uninstallClaudeHooks,
} from '../cli/hosts/claude-hooks.mjs';
import { HOST_ADAPTERS } from '../cli/hosts/index.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initTempGitRepo(dir) {
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'docs', 'architecture.md'), '# Arch\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Agents\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'src.js'), 'export const a = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
}

test('installClaudeHooks merges non-destructively, is idempotent, audits, and uninstalls cleanly', () => {
  const tmp = makeTempDir('sdd-claude-hooks-');
  try {
    const settingsPath = path.join(tmp, 'settings.json');
    const skillDir = path.join(tmp, 'skills', 'sdd');

    // Pre-existing user settings + custom hooks
    const userSettings = {
      model: 'claude-sonnet',
      hooks: {
        PreToolUse: [
          { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo user-pretool' }] },
        ],
        Stop: [
          { matcher: '', hooks: [{ type: 'command', command: 'echo user-stop-notify' }] },
        ],
      },
    };
    fs.writeFileSync(settingsPath, JSON.stringify(userSettings, null, 2), 'utf8');

    const res1 = installClaudeHooks({ settingsPath, skillDir });
    assert.equal(res1.installed, true);
    assert.deepEqual(res1.events, ['SessionStart', 'Stop']);

    // Idempotent second install must not duplicate managed entries
    const res2 = installClaudeHooks({ settingsPath, skillDir });
    assert.equal(res2.installed, true);

    const saved = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.equal(saved.model, 'claude-sonnet');
    assert.equal(saved.hooks.PreToolUse.length, 1);
    assert.equal(saved.hooks.SessionStart.length, 1);
    assert.equal(saved.hooks.Stop.length, 2); // 1 user hook + 1 SDD Forge hook
    assert.equal(saved.hooks.Stop[0].hooks[0].command, 'echo user-stop-notify');
    assert.equal(saved.hooks.Stop[1].hooks[0].command, buildHookCommand(skillDir, 'stop'));

    const auditOk = auditClaudeHooks({ settingsPath, skillDir });
    assert.equal(auditOk.healthy, true);
    assert.deepEqual(auditOk.issues, []);

    // Uninstall removes ONLY SDD Forge entries, preserving user hooks & settings
    const unRes = uninstallClaudeHooks({ settingsPath });
    assert.equal(unRes.uninstalled, true);
    assert.equal(unRes.changed, true);

    const afterUninstall = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.equal(afterUninstall.model, 'claude-sonnet');
    assert.equal(afterUninstall.hooks.PreToolUse.length, 1);
    assert.equal(afterUninstall.hooks.SessionStart, undefined);
    assert.equal(afterUninstall.hooks.Stop.length, 1);
    assert.equal(afterUninstall.hooks.Stop[0].hooks[0].command, 'echo user-stop-notify');

    // Invalid JSON must fail safely without clobbering file
    fs.writeFileSync(settingsPath, '{ broken json', 'utf8');
    const badRes = installClaudeHooks({ settingsPath, skillDir });
    assert.equal(badRes.installed, false);
    assert.match(badRes.error, /parse error/i);
    assert.equal(fs.readFileSync(settingsPath, 'utf8'), '{ broken json');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('bundled scripts/hook-cli.js executes SessionStart stdout injection and Stop exit-2 blocking with 2-round fuse', () => {
  const tmp = makeTempDir('sdd-hook-cli-e2e-');
  const codebuddyHome = path.join(tmp, 'codebuddy-home');
  const workspace = path.join(tmp, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });

  try {
    const env = { ...process.env, CODEBUDDY_HOME: codebuddyHome };
    const installRes = HOST_ADAPTERS.codebuddy.install(REPO_ROOT, {
      env,
      skipUpstream: true,
    });
    assert.equal(installRes.installed, true);
    assert.equal(installRes.hooks?.installed, true);

    const hookScript = path.join(installRes.targetDir, 'scripts', 'hook-cli.js');
    assert.equal(fs.existsSync(hookScript), true);

    initTempGitRepo(workspace);
    fs.writeFileSync(
      path.join(workspace, '.sdd-forge.json'),
      JSON.stringify({
        gate: [[process.execPath, '-e', 'console.error("BOOM_LINT_ERROR"); process.exit(1);']],
      }),
      'utf8'
    );
    // Create an effective code change so stop-gate runs
    fs.writeFileSync(path.join(workspace, 'src.js'), 'export const a = 2;\n', 'utf8');

    // 1. SessionStart injects workspace notice on stdout with exit 0
    const startRun = spawnSync(process.execPath, [hookScript, 'session-start'], {
      input: JSON.stringify({ session_id: 'cb-sess-1', cwd: workspace }),
      encoding: 'utf8',
    });
    assert.equal(startRun.status, 0);
    assert.match(startRun.stdout, /\[SDD Forge\] 工作区资产/);
    assert.match(startRun.stdout, /review-scope\.js/);

    // 2. Stop 1st failure -> exit 2 with stderr reason (1/2)
    const stop1 = spawnSync(process.execPath, [hookScript, 'stop'], {
      input: JSON.stringify({ session_id: 'cb-sess-1', cwd: workspace, stop_hook_active: false }),
      encoding: 'utf8',
    });
    assert.equal(stop1.status, 2);
    assert.match(stop1.stderr, /BOOM_LINT_ERROR/);
    assert.match(stop1.stderr, /第 1\/2 次拦截/);

    // 3. Stop 2nd failure (hook-retry) -> exit 2 with stderr reason (2/2)
    const stop2 = spawnSync(process.execPath, [hookScript, 'stop'], {
      input: JSON.stringify({ session_id: 'cb-sess-1', cwd: workspace, stop_hook_active: true }),
      encoding: 'utf8',
    });
    assert.equal(stop2.status, 2);
    assert.match(stop2.stderr, /第 2\/2 次拦截/);

    // 4. Stop 3rd attempt (fuse tripped) -> exit 0 allow so agent is not trapped
    const stop3 = spawnSync(process.execPath, [hookScript, 'stop'], {
      input: JSON.stringify({ session_id: 'cb-sess-1', cwd: workspace, stop_hook_active: true }),
      encoding: 'utf8',
    });
    assert.equal(stop3.status, 0);
    assert.equal(stop3.stderr, '');

    // 5. Passing gate -> exit 0
    fs.writeFileSync(
      path.join(workspace, '.sdd-forge.json'),
      JSON.stringify({
        gate: [[process.execPath, '-e', 'process.exit(0);']],
      }),
      'utf8'
    );
    const stopPass = spawnSync(process.execPath, [hookScript, 'stop'], {
      input: JSON.stringify({ session_id: 'cb-sess-2', cwd: workspace, stop_hook_active: false }),
      encoding: 'utf8',
    });
    assert.equal(stopPass.status, 0);

    // 6. Malformed stdin fails open (exit 0)
    const badStdin = spawnSync(process.execPath, [hookScript, 'stop'], {
      input: 'not-json',
      encoding: 'utf8',
    });
    assert.equal(badStdin.status, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('claude, codebuddy, and workbuddy adapters install, doctor --fix, and uninstall native hooks', () => {
  const hosts = [
    { name: 'claude', envKey: 'CLAUDE_CONFIG_DIR' },
    { name: 'codebuddy', envKey: 'CODEBUDDY_HOME' },
    { name: 'workbuddy', envKey: 'WORKBUDDY_HOME' },
  ];

  for (const { name, envKey } of hosts) {
    const tmp = makeTempDir(`sdd-host-hooks-${name}-`);
    try {
      const env = { ...process.env, [envKey]: tmp };
      const adapter = HOST_ADAPTERS[name];

      const installed = adapter.install(REPO_ROOT, { env, offline: true });
      assert.equal(installed.hooks?.installed, true, `${name} should install native hooks`);

      const settingsPath = path.join(tmp, 'settings.json');
      assert.equal(fs.existsSync(settingsPath), true, `${name} should create settings.json`);

      const healthyDoc = adapter.doctor(env, { repoRoot: REPO_ROOT });
      assert.equal(healthyDoc.hooksHealthy, true, `${name} doctor hooksHealthy`);
      assert.equal(healthyDoc.healthy, true, `${name} doctor healthy`);

      // Simulate user deleting settings.json -> doctor flags unhealthy, doctor --fix restores
      fs.rmSync(settingsPath);
      const brokenDoc = adapter.doctor(env, { repoRoot: REPO_ROOT });
      assert.equal(brokenDoc.hooksHealthy, false, `${name} detects missing settings.json`);
      assert.equal(brokenDoc.healthy, false);

      const fixedDoc = adapter.doctor(env, { repoRoot: REPO_ROOT, fix: true });
      assert.equal(fixedDoc.hooksHealthy, true, `${name} doctor --fix restores hooks`);
      assert.equal(fixedDoc.healthy, true);
      assert.equal(
        fixedDoc.fixed.some((item) => item.target === 'claude-hooks' && item.status === 'repaired'),
        true
      );

      // Uninstall cleans up hooks
      const un = adapter.uninstall({ env });
      assert.equal(un.hooks?.uninstalled, true);
      assert.equal(un.hooks?.changed, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});
