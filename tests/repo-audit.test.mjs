import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as repoAudit from '../core/repo-audit.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_ENTRY = path.join(REPO_ROOT, 'cli', 'index.mjs');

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

test('core/repo-audit exposes minimal 2-export seam and passes cleanly on this repository', () => {
  assert.deepEqual(Object.keys(repoAudit).sort(), ['auditRepository', 'formatAuditReport']);
  const res = repoAudit.auditRepository(REPO_ROOT);
  assert.equal(res.ok, true, `Expected clean repo audit, got: ${JSON.stringify(res.violations)}`);
  assert.ok(res.adrCount >= 7);
  const report = repoAudit.formatAuditReport(res);
  assert.match(report, /\[SDD Forge Audit\] PASS/);
});

test('auditRepository detects broken doc pointers, duplicate ADR numbers, and stale .scratch packets', () => {
  const repo = makeTempGitRepo('sdd-repo-audit-');
  try {
    fs.mkdirSync(path.join(repo, 'docs', 'adr'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'docs', 'architecture.md'),
      '# Architecture\nSee `src/does-not-exist.mjs` for details.\n',
      'utf8'
    );
    fs.writeFileSync(path.join(repo, 'docs', 'adr', '0001-first.md'), '# ADR 1\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'docs', 'adr', '0001-dup.md'), '# ADR 1 dup\n', 'utf8');

    // Create a valid but stale change packet (20 days old).
    const changeDir = path.join(repo, '.scratch', 'old-feature');
    fs.mkdirSync(changeDir, { recursive: true });
    const specFile = path.join(changeDir, 'spec.md');
    fs.writeFileSync(
      specFile,
      '# Change Spec: old-feature\n- Out-of-Scope: none\n- FR-001: test\n- 验收验证命令：`node -v`\n',
      'utf8'
    );
    const oldTime = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000);
    fs.utimesSync(specFile, oldTime, oldTime);

    const res = repoAudit.auditRepository(repo, { staleDays: 14 });
    assert.equal(res.ok, false);
    assert.equal(res.brokenPointers.length, 1);
    assert.equal(res.brokenPointers[0].target, 'src/does-not-exist.mjs');
    assert.equal(res.adrIssues.length, 1);
    assert.equal(res.adrIssues[0].number, 1);
    assert.equal(res.staleChanges.length, 1);
    assert.equal(res.staleChanges[0].change, 'old-feature');
    assert.ok(res.staleChanges[0].ageDays >= 19);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('sdd-forge audit CLI supports --json, --stale-days, and rejects invalid --stale-days with exit 2', () => {
  const jsonOut = execFileSync(process.execPath, [CLI_ENTRY, 'audit', '--cwd', REPO_ROOT, '--json'], {
    encoding: 'utf8',
  });
  const parsed = JSON.parse(jsonOut);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.staleDays, 14);

  let exitCode = 0;
  try {
    execFileSync(process.execPath, [CLI_ENTRY, 'audit', '--stale-days', '0'], { stdio: 'pipe' });
  } catch (err) {
    exitCode = err.status;
  }
  assert.equal(exitCode, 2);
});
