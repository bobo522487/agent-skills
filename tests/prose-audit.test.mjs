import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { formatCheckReport } from '../cli/check.mjs';
import { NATIVE_ON_DEMAND_SKILLS, PROSE_BUDGET, WORKSPACE_PROSE_BUDGET } from '../core/contract.mjs';
import * as proseAuditMod from '../core/prose-audit.mjs';
import { auditNativeOnDemandSkills, auditProseBudget } from '../core/prose-audit.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTempDir(prefix = 'sdd-prose-audit-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('core/prose-audit exposes minimal 2-export seam and passes cleanly on this repository', () => {
  assert.deepEqual(Object.keys(proseAuditMod).sort(), [
    'auditNativeOnDemandSkills',
    'auditProseBudget',
  ]);

  const res = auditProseBudget(REPO_ROOT, { mode: 'repo' });
  assert.equal(res.ok, true, JSON.stringify(res.violations, null, 2));
  assert.deepEqual(res.violations, []);
  assert.ok(res.metrics['shared/rules/AGENTS.md'].lines <= PROSE_BUDGET.agentsMaxLines);
  assert.ok(res.metrics['shared/rules/AGENTS.md'].bytes <= PROSE_BUDGET.agentsMaxBytes);
  assert.ok(res.metrics['shared/rules/AGENTS.md'].rules <= PROSE_BUDGET.maxStandingRules);
  assert.ok(res.metrics['GLOSSARY.md'].lines <= PROSE_BUDGET.glossaryMaxLines);
  assert.ok(res.metrics['GLOSSARY.md'].bytes <= PROSE_BUDGET.glossaryMaxBytes);
});

test('auditProseBudget flags line, byte, standing-rule, and broken-pointer violations with relaxed workspace defaults', () => {
  const dir = makeTempDir();
  try {
    // 1. Workspace mode allows <= 150 lines in AGENTS.md and turns large GLOSSARY.md into warnings only
    const okWorkspaceAgents = Array.from({ length: 60 }, (_, i) => `- Rule ${i + 1}`).join('\n');
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), `# Rules\n${okWorkspaceAgents}\n`, 'utf8');
    fs.writeFileSync(path.join(dir, 'GLOSSARY.md'), `# Glossary\n${'字'.repeat(6000)}\n`, 'utf8');

    const okWs = auditProseBudget(dir, { mode: 'workspace' });
    assert.equal(okWs.ok, true);
    assert.equal(okWs.warnings.some((w) => w.code === 'glossary-max-bytes'), true);

    // 2. Over workspace AGENTS.md budget (>150 lines & >100 rules) + broken pointer -> fails
    const tooManyRules = Array.from({ length: WORKSPACE_PROSE_BUDGET.agentsMaxLines + 2 }, (_, i) => `- Rule ${i + 1}`).join('\n');
    fs.writeFileSync(
      path.join(dir, 'AGENTS.md'),
      `# Rules\nSee \`core/does-not-exist.mjs\`.\n${tooManyRules}\n`,
      'utf8'
    );
    const failWs = auditProseBudget(dir, { mode: 'workspace' });
    assert.equal(failWs.ok, false);
    const codes = new Set(failWs.violations.map((v) => v.code));
    assert.equal(codes.has('agents-max-lines'), true);
    assert.equal(codes.has('max-standing-rules'), true);
    assert.equal(codes.has('broken-pointer'), true);
    assert.equal(codes.has('glossary-max-bytes'), false);

    // 3. .sdd-forge.json proseBudget: false disables workspace prose budget cleanly
    fs.writeFileSync(path.join(dir, '.sdd-forge.json'), JSON.stringify({ proseBudget: false }), 'utf8');
    const disabledWs = auditProseBudget(dir, { mode: 'workspace' });
    assert.equal(disabledWs.ok, true);
    assert.equal(disabledWs.skipped, true);

    // 4. formatCheckReport prints beginner-friendly fix hints on failure
    const reportText = formatCheckReport({
      ok: false,
      scope: { fileCount: 1, addedLines: 5, deletedLines: 0, complexity: 1, route: 'single-axis', highRiskHits: [] },
      gate: { decision: 'continue', runner: 'pnpm', detail: 'lint failed' },
      prose: failWs,
      spec: { activeCount: 1, ok: false, violations: [{ message: 'spec.md has REPLACE_ME' }], warnings: [] },
    });
    assert.match(reportText, /修复指引：/);
    assert.match(reportText, /运行 sdd check 并修复所有报错直到 PASS/);
    assert.match(reportText, /proseBudget/);
    assert.match(reportText, /spec\.md/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('auditProseBudget and auditNativeOnDemandSkills fail when native on-demand skill is missing or leaks auto-invoke', () => {
  const dir = makeTempDir('sdd-prose-native-');
  try {
    fs.mkdirSync(path.join(dir, 'shared', 'rules'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'shared', 'rules', 'AGENTS.md'), '# Rules\n- Keep small\n', 'utf8');

    // Create 4 valid native skills, leak disable-model-invocation on 1, omit another if we only create N-1
    for (let i = 0; i < NATIVE_ON_DEMAND_SKILLS.length; i += 1) {
      const skill = NATIVE_ON_DEMAND_SKILLS[i];
      if (i === 0) continue; // missing
      const skillDir = path.join(dir, 'shared', 'skills', skill);
      fs.mkdirSync(skillDir, { recursive: true });
      const frontmatter =
        i === 1
          ? `---\nname: ${skill}\ndescription: leaked\n---\n`
          : `---\nname: ${skill}\ndescription: ok\ndisable-model-invocation: true\n---\n`;
      fs.writeFileSync(path.join(skillDir, 'SKILL.md'), frontmatter, 'utf8');
    }

    const nativeAudit = auditNativeOnDemandSkills(path.join(dir, 'shared', 'skills'));
    assert.equal(nativeAudit.healthy, false);
    assert.equal(nativeAudit.issues.length, 2);
    assert.equal(nativeAudit.issues[0].skill, NATIVE_ON_DEMAND_SKILLS[0]);
    assert.equal(nativeAudit.issues[0].status, 'missing');
    assert.equal(nativeAudit.issues[1].skill, NATIVE_ON_DEMAND_SKILLS[1]);
    assert.equal(nativeAudit.issues[1].status, 'missing-disable-model-invocation');

    const repoAudit = auditProseBudget(dir, { mode: 'repo' });
    assert.equal(repoAudit.ok, false);
    assert.equal(
      repoAudit.violations.filter((v) => v.code === 'native-skill-guard').length,
      2
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
