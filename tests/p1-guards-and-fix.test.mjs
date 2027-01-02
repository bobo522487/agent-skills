// Tests for P1 architecture hardening:
// 1) Dead legacy adapters/gemini/SKILL.md removal
// 2) Host instruction-file shadowing detection (CODEBUDDY.md / CLAUDE.md vs AGENTS.md)
// 3) sdd check --fix auto-fix before gate (.sdd-forge.json#fix + package.json lint:fix fallback)
// 4) Offline-first default install for core skills with zero network access

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { formatCheckReport, runCheck } from '../cli/check.mjs';
import { auditProseBudget } from '../core/prose-audit.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_ENTRY = path.join(REPO_ROOT, 'cli', 'index.mjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initTempGitRepo(dir) {
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Agents\n- Rule 1\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'app.js'), 'export const x = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
}

test('dead adapters/gemini/SKILL.md is removed', () => {
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'adapters', 'gemini', 'SKILL.md')), false);
});

test('auditProseBudget warns on CODEBUDDY.md / CLAUDE.md shadowing AGENTS.md unless referencing it', () => {
  const tmp = makeTempDir('sdd-shadow-guard-');
  try {
    fs.writeFileSync(path.join(tmp, 'AGENTS.md'), '# Agents\n- Keep clean\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'CODEBUDDY.md'), '# Custom CodeBuddy rules\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'CLAUDE.md'), '# Custom Claude rules\n', 'utf8');

    const res1 = auditProseBudget(tmp, { mode: 'workspace' });
    assert.equal(res1.ok, true, 'shadowing warning must be non-blocking');
    const shadowWarnings = res1.warnings.filter((w) => w.code === 'host-instruction-shadowing');
    assert.equal(shadowWarnings.length, 2);
    assert.deepEqual(
      shadowWarnings.map((w) => w.file).sort(),
      ['CLAUDE.md', 'CODEBUDDY.md']
    );

    // Referencing @AGENTS.md or managed block clears the warning
    fs.writeFileSync(path.join(tmp, 'CODEBUDDY.md'), '@AGENTS.md\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'CLAUDE.md'), '<!-- sdd-forge:start -->\n# synced\n', 'utf8');
    const res2 = auditProseBudget(tmp, { mode: 'workspace' });
    const remaining = res2.warnings.filter((w) => w.code === 'host-instruction-shadowing');
    assert.equal(remaining.length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('runCheck --fix executes .sdd-forge.json#fix before gate and heals failing check into PASS', async () => {
  const tmp = makeTempDir('sdd-check-fix-');
  try {
    initTempGitRepo(tmp);
    // Gate fails if app.js contains BAD_STYLE; fix script rewrites BAD_STYLE -> GOOD_STYLE
    fs.writeFileSync(path.join(tmp, 'app.js'), 'export const x = "BAD_STYLE";\n', 'utf8');
    fs.writeFileSync(
      path.join(tmp, '.sdd-forge.json'),
      JSON.stringify({
        fix: [
          [
            process.execPath,
            '-e',
            'const fs=require("node:fs"); fs.writeFileSync("app.js", fs.readFileSync("app.js","utf8").replace("BAD_STYLE","GOOD_STYLE"));',
          ],
        ],
        gate: [
          [
            process.execPath,
            '-e',
            'const fs=require("node:fs"); if (fs.readFileSync("app.js","utf8").includes("BAD_STYLE")) process.exit(1);',
          ],
        ],
      }),
      'utf8'
    );

    const beforeFix = await runCheck(tmp, { fix: false });
    assert.equal(beforeFix.ok, false);

    const afterFix = await runCheck(tmp, { fix: true });
    assert.equal(afterFix.ok, true);
    assert.equal(afterFix.fix?.ok, true);
    assert.equal(afterFix.fix?.status, 'applied');
    assert.match(formatCheckReport(afterFix), /自动修复：PASS/);
    assert.match(fs.readFileSync(path.join(tmp, 'app.js'), 'utf8'), /GOOD_STYLE/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('plain sdd install defaults to offline-first bundled core skills without network access', () => {
  const tmp = makeTempDir('sdd-offline-default-');
  try {
    const codebuddyHome = path.join(tmp, 'codebuddy-home');
    const run = spawnSync(process.execPath, [CLI_ENTRY, 'install', '--host', 'codebuddy', '--json'], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        CODEBUDDY_HOME: codebuddyHome,
        // Guarantee any accidental git network fetch would fail immediately
        GIT_TERMINAL_PROMPT: '0',
      },
      encoding: 'utf8',
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const parsed = JSON.parse(run.stdout);
    assert.equal(parsed.ok, true);
    const item = parsed.results[0];
    assert.equal(item.host, 'codebuddy');
    assert.equal(item.installed, true);
    assert.equal(item.upstreamFallback, undefined, 'offline-first should not trigger network fallback');
    assert.ok(item.upstreamSkills.length >= 5);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
