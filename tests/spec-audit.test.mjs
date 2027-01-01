import { CliUsageError, parseCliArgs } from '../cli/index.mjs';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { formatCheckReport, runCheck } from '../cli/check.mjs';
import { archiveChangePacket, createChangePacket } from '../core/change-packet.mjs';
import * as specAudit from '../core/spec-audit.mjs';

function makeTempGitRepo(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), '# test\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: dir });
  return dir;
}

test('core/spec-audit exposes minimal 1-export seam and passes when .scratch is absent', () => {
  assert.deepEqual(Object.keys(specAudit).sort(), ['auditActiveSpecs']);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-spec-empty-'));
  try {
    const res = specAudit.auditActiveSpecs(dir);
    assert.equal(res.ok, true);
    assert.equal(res.activeCount, 0);
    assert.deepEqual(res.violations, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('auditActiveSpecs blocks unresolved REPLACE_ME placeholders and passes complete EARS+GWT spec with FR warning', async () => {
  const repo = makeTempGitRepo('sdd-spec-audit-');
  try {
    const created = await createChangePacket(repo, 'auth-flow');

    // Fresh scaffold contains REPLACE_ME -> must fail readiness gate.
    const rawAudit = specAudit.auditActiveSpecs(repo);
    assert.equal(rawAudit.ok, false);
    assert.ok(rawAudit.violations.some((v) => v.code === 'placeholder-remaining'));
    assert.ok(rawAudit.violations.some((v) => v.code === 'missing-verify-command'));

    // Fill out a complete EARS + GWT spec with FR-001 and FR-002 (only FR-001 tracked in tasks.md).
    fs.writeFileSync(
      created.specFile,
      [
        '---',
        'spec_target: "docs/specs/auth.md"',
        '---',
        '# Change Spec: auth-flow',
        '## 1. 背景、目标与范围',
        '- 目标：支持登录态刷新',
        '- 明确非目标（Out-of-Scope）：不改动 OAuth 第三方绑定',
        '## 2. 需求',
        '- **FR-001**：WHEN token 即将过期, THE SYSTEM SHALL 自动静默刷新',
        '- **FR-002**：IF 刷新失败, THEN THE SYSTEM SHALL 清理会话并跳回登录页',
        '## 3. 验证',
        '- 验收验证命令：`node --test tests/auth.test.mjs`',
      ].join('\n'),
      'utf8'
    );

    const readyAudit = specAudit.auditActiveSpecs(repo);
    assert.equal(readyAudit.ok, true);
    assert.equal(readyAudit.activeCount, 1);
    assert.equal(readyAudit.specs[0].specTarget, 'docs/specs/auth.md');
    assert.equal(readyAudit.specs[0].verifyCommand, 'node --test tests/auth.test.mjs');
    assert.deepEqual(readyAudit.specs[0].frIds, ['FR-001', 'FR-002']);
    assert.equal(readyAudit.warnings.length, 1);
    assert.deepEqual(readyAudit.warnings[0].frIds, ['FR-002']);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('runCheck integrates auditActiveSpecs and fails when active change spec has REPLACE_ME', async () => {
  const repo = makeTempGitRepo('sdd-check-spec-');
  try {
    await createChangePacket(repo, 'unfinished-spec');
    const res = await runCheck(repo, { skipGate: true });
    assert.equal(res.ok, false);
    assert.equal(res.spec.ok, false);
    const report = formatCheckReport(res);
    assert.match(report, /规格传感：FAIL/);
    assert.match(report, /REPLACE_ME/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('feature change packet uses Delta Spec sections and --skip-specs enforces conflict guard across audit and archive', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-delta-skip-'));
  spawnSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
  try {
    // 1. Default feature spec includes Delta Spec sections (ADDED / MODIFIED / REMOVED)
    const feat = await createChangePacket(repo, 'delta-feat');
    const featRaw = fs.readFileSync(feat.specFile, 'utf8');
    assert.match(featRaw, /### ADDED/);
    assert.match(featRaw, /### MODIFIED/);
    assert.match(featRaw, /### REMOVED/);
    assert.match(featRaw, /skip_specs: false/);
    fs.rmSync(feat.dir, { recursive: true, force: true });

    // 2. Clean skip_specs: true packet passes audit without FR-xxx and archives with skippedSpecs: true
    const refactor = await createChangePacket(repo, 'pure-refactor', { skipSpecs: true });
    assert.equal(refactor.skipSpecs, true);
    fs.writeFileSync(
      refactor.specFile,
      [
        '---',
        'spec_target: ""',
        'skip_specs: true',
        '---',
        '# Change Spec: pure-refactor',
        '- 明确非目标（Out-of-Scope）：不改任何对外接口',
        '- 验收验证命令：`npm test`',
        '',
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(refactor.tasksFile, '# Tasks: pure-refactor\n- [x] 完成重构\n', 'utf8');

    const cleanAudit = specAudit.auditActiveSpecs(repo);
    assert.equal(cleanAudit.ok, true);
    assert.equal(cleanAudit.specs[0].skipSpecs, true);

    const archived = await archiveChangePacket(repo, 'pure-refactor');
    assert.equal(archived.ok, true);
    assert.equal(archived.skippedSpecs, true);

    // 3. Conflict: skip_specs: true + FR-001 or spec_target fails BOTH audit and archive
    const conflict = await createChangePacket(repo, 'drift-refactor', { skipSpecs: true });
    fs.writeFileSync(
      conflict.specFile,
      [
        '---',
        'spec_target: "docs/specs/auth.md"',
        'skip_specs: true',
        '---',
        '# Change Spec: drift-refactor',
        '- 明确非目标（Out-of-Scope）：无',
        '- **FR-001**：新增行为',
        '- 验收验证命令：`npm test`',
        '',
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(conflict.tasksFile, '# Tasks: drift-refactor\n- [x] done\n', 'utf8');

    const conflictAudit = specAudit.auditActiveSpecs(repo);
    assert.equal(conflictAudit.ok, false);
    assert.equal(conflictAudit.violations.some((v) => v.code === 'skip-specs-conflict'), true);

    const blockedArchive = await archiveChangePacket(repo, 'drift-refactor');
    assert.equal(blockedArchive.ok, false);
    assert.equal(blockedArchive.reason, 'skip-specs-conflict');

    // 4. CLI arg validation for --skip-specs
    const parsedOk = parseCliArgs(['change', 'new', 'clean-ref', '--skip-specs']);
    assert.equal(parsedOk.opts.skipSpecs, true);
    assert.throws(() => parseCliArgs(['change', 'status', '--skip-specs']), CliUsageError);
    assert.throws(() => parseCliArgs(['change', 'new', 'x', '--bugfix', '--skip-specs']), CliUsageError);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
