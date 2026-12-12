import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as checkMod from '../cli/check.mjs';
import { formatCheckReport, runCheck } from '../cli/check.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-check-'));
  spawnSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  spawnSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

test('cli/check exposes minimal 2-export seam and runs review-scope + stop-gate end-to-end', async () => {
  assert.deepEqual(Object.keys(checkMod).sort(), ['formatCheckReport', 'runCheck']);

  const dir = makeTempRepo();
  try {
    fs.writeFileSync(
      path.join(dir, '.sdd-forge.json'),
      JSON.stringify({ gate: [[process.execPath, '-e', 'process.exit(0)']] }),
      'utf8'
    );
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'app.js'), 'export const a = 1;\n', 'utf8');

    const passRes = await runCheck(dir);
    assert.equal(passRes.ok, true);
    assert.equal(passRes.scope.changedFiles.includes('src/app.js'), true);
    assert.equal(passRes.gate.decision, 'allow');

    const text = formatCheckReport(passRes);
    assert.match(text, /\[SDD Forge Check\] PASS/);
    assert.match(text, /复杂度评分/);
    assert.match(text, /物理门禁：PASS/);

    // Failing gate returns ok=false and human-readable FAIL report.
    fs.writeFileSync(
      path.join(dir, '.sdd-forge.json'),
      JSON.stringify({ gate: [[process.execPath, '-e', 'console.error("lint boom"); process.exit(1)']] }),
      'utf8'
    );
    const failRes = await runCheck(dir);
    assert.equal(failRes.ok, false);
    assert.equal(failRes.gate.decision, 'continue');
    assert.equal(failRes.gate.status, 'failed');
    assert.match(failRes.gate.detail, /lint boom/);
    const failText = formatCheckReport(failRes);
    assert.match(failText, /\[SDD Forge Check\] FAIL/);
    assert.match(failText, /物理门禁：FAIL/);
    assert.match(failText, /失败详情：.*lint boom/s);

    // --skip-gate bypasses failing gate and succeeds.
    const skippedRes = await runCheck(dir, { skipGate: true });
    assert.equal(skippedRes.ok, true);
    assert.equal(skippedRes.gate.reason, 'skipped');
    assert.match(formatCheckReport(skippedRes), /已跳过（--skip-gate）/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sdd-forge check CLI returns exit 0 on pass, exit 1 on gate failure, and valid JSON with --json', () => {
  const dir = makeTempRepo();
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'auth.js'), 'export const token = 1;\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, '.sdd-forge.json'),
      JSON.stringify({ gate: [[process.execPath, '-e', 'process.exit(0)']] }),
      'utf8'
    );

    const cli = path.join(REPO_ROOT, 'cli', 'index.mjs');
    const passCli = spawnSync(process.execPath, [cli, 'check', '--cwd', dir], { encoding: 'utf8' });
    assert.equal(passCli.status, 0);
    assert.match(passCli.stdout, /\[SDD Forge Check\] PASS/);
    assert.match(passCli.stdout, /高危命中：src\/auth\.js \[auth\]/);

    const jsonCli = spawnSync(process.execPath, [cli, 'check', '--cwd', dir, '--json'], {
      encoding: 'utf8',
    });
    assert.equal(jsonCli.status, 0);
    const parsed = JSON.parse(jsonCli.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.scope.highRiskHits.length, 1);

    // Failing gate must exit 1 for CI enforcement.
    fs.writeFileSync(
      path.join(dir, '.sdd-forge.json'),
      JSON.stringify({ gate: [[process.execPath, '-e', 'process.exit(1)']] }),
      'utf8'
    );
    const failCli = spawnSync(process.execPath, [cli, 'check', '--cwd', dir], { encoding: 'utf8' });
    assert.equal(failCli.status, 1);
    assert.match(failCli.stdout, /\[SDD Forge Check\] FAIL/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sdd-forge check --ci runs gate on clean working tree and fails closed on runner error', async () => {
  const dir = makeTempRepo();
  try {
    fs.writeFileSync(
      path.join(dir, '.sdd-forge.json'),
      JSON.stringify({ gate: [['node', '-e', 'process.exit(0)']] }),
      'utf8'
    );
    spawnSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    spawnSync('git', ['commit', '-m', 'add gate'], { cwd: dir, stdio: 'ignore' });

    // Default mode skips gate when working tree is clean.
    const defaultClean = await runCheck(dir, {
      commandRunner: async () => {
        throw new Error('should not run on clean tree without --ci');
      },
    });
    assert.equal(defaultClean.ok, true);
    assert.equal(defaultClean.gate.status, 'no-code-changes');
    assert.equal(defaultClean.gate.reason, 'no-code-changes');
    assert.match(formatCheckReport(defaultClean), /物理门禁：跳过（无有效源码改动）/);

    // CI mode runs gate even when working tree is clean.
    const ciPass = await runCheck(dir, {
      ci: true,
      commandRunner: async () => ({ status: 0, stdout: 'ok', stderr: '', error: null }),
    });
    assert.equal(ciPass.ok, true);
    assert.equal(ciPass.gate.reason, 'passed');

    // CI mode fails closed on runner-error (unlike fail-open Agent Stop hook).
    const ciRunnerErr = await runCheck(dir, {
      ci: true,
      commandRunner: async () => ({ status: 1, stdout: '', stderr: '', error: new Error('ENOENT') }),
    });
    assert.equal(ciRunnerErr.ok, false);
    assert.equal(ciRunnerErr.gate.decision, 'continue');
    assert.equal(ciRunnerErr.gate.status, 'runner-error');
    assert.match(ciRunnerErr.gate.detail, /ENOENT/);
    assert.match(formatCheckReport(ciRunnerErr), /失败详情：.*ENOENT/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sdd-forge check reports unconfigured gate clearly and fails closed in --ci mode', async () => {
  const dir = makeTempRepo();
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'app.js'), 'export const x = 1;\n', 'utf8');

    const localRes = await runCheck(dir);
    assert.equal(localRes.ok, true);
    assert.equal(localRes.gate.status, 'unconfigured');
    assert.match(
      formatCheckReport(localRes),
      /物理门禁：未配置（可运行 sdd-forge init 自动探测并生成 \.sdd-forge\.json）/
    );

    const ciRes = await runCheck(dir, { ci: true });
    assert.equal(ciRes.ok, false);
    assert.equal(ciRes.gate.status, 'unconfigured');
    const ciText = formatCheckReport(ciRes);
    assert.match(ciText, /\[SDD Forge Check\] FAIL/);
    assert.match(ciText, /物理门禁：未配置/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sdd-forge check --verify runs .sdd-forge.json#verify commands and reports unconfigured cleanly', async () => {
  const dir = makeTempRepo();
  try {
    fs.writeFileSync(
      path.join(dir, '.sdd-forge.json'),
      JSON.stringify({
        gate: [[process.execPath, '-e', 'process.exit(0)']],
        verify: [[process.execPath, '-e', 'process.exit(0)']],
      }),
      'utf8'
    );
    const passVerify = await runCheck(dir, { verify: true });
    assert.equal(passVerify.ok, true);
    assert.equal(passVerify.verify.status, 'passed');
    assert.match(formatCheckReport(passVerify), /实证验证：PASS/);

    fs.writeFileSync(
      path.join(dir, '.sdd-forge.json'),
      JSON.stringify({
        gate: [[process.execPath, '-e', 'process.exit(0)']],
        verify: [[process.execPath, '-e', 'console.error("e2e failed"); process.exit(1)']],
      }),
      'utf8'
    );
    const failVerify = await runCheck(dir, { verify: true });
    assert.equal(failVerify.ok, false);
    assert.equal(failVerify.verify.decision, 'continue');
    assert.match(formatCheckReport(failVerify), /实证验证：FAIL/);

    const cli = path.join(REPO_ROOT, 'cli', 'index.mjs');
    const cliFail = spawnSync(process.execPath, [cli, 'check', '--cwd', dir, '--verify'], {
      encoding: 'utf8',
    });
    assert.equal(cliFail.status, 1);
    assert.match(cliFail.stdout, /实证验证：FAIL/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
