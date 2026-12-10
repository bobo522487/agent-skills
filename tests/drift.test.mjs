// Anti-drift contract tests (fulfilling ADR-0006 verification debt):
// Verifies doc-referenced scripts, routing thresholds, skill counts, LICENSE, and manifest versions.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  AUTO_INVOKE_SKILLS,
  CORE_DOCS,
  CORE_SKILLS,
  EXTRA_SKILLS,
  PLANNING_SKILLS,
  ROUTE_THRESHOLDS,
  TEMPLATE_DOCS,
  UPSTREAM_REF,
} from '../core/contract.mjs';
import * as fsAtomic from '../core/lib/fs-atomic.mjs';
import * as reviewScope from '../core/review-scope.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function listMarkdownFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listMarkdownFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      out.push(full);
    }
  }
  return out;
}

test('every .mjs path referenced in shared/rules and shared/skills exists in repo', () => {
  const docs = [
    ...listMarkdownFiles(path.join(REPO_ROOT, 'shared', 'rules')),
    ...listMarkdownFiles(path.join(REPO_ROOT, 'shared', 'skills')),
  ];
  const refRe = /(?:^|[\s`('"])(\.?\/?[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)+\.mjs)\b/g;

  for (const file of docs) {
    const text = fs.readFileSync(file, 'utf8');
    let match;
    while ((match = refRe.exec(text)) !== null) {
      const rel = match[1].replace(/^\.\//, '');
      const abs = path.join(REPO_ROOT, rel);
      assert.equal(
        fs.existsSync(abs),
        true,
        `${path.relative(REPO_ROOT, file)} references missing script "${rel}"`
      );
    }
  }
});

test('package.json version matches Antigravity plugin.json, excludes docs from npm files, and LICENSE exists', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const plugin = JSON.parse(
    fs.readFileSync(
      path.join(REPO_ROOT, 'adapters', 'antigravity', '.antigravity-plugin', 'plugin.json'),
      'utf8'
    )
  );
  assert.equal(pkg.version, plugin.version, 'package.json and plugin.json versions must stay in sync');
  assert.equal(pkg.files.includes('docs'), false, 'package.json files must not pack local docs/');
  assert.match(pkg.description, /Gemini/i, 'package.json description should mention Gemini host');
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'LICENSE')), true, 'LICENSE file must exist');
});

test('routing thresholds in AGENTS.md and review-router SKILL.md match core/review-scope.mjs', () => {
  const { singleAxisMax, highRiskMin } = ROUTE_THRESHOLDS;
  const dualRange = `${singleAxisMax + 1}–${highRiskMin - 1}`;

  for (const rel of ['shared/rules/AGENTS.md', 'shared/skills/review-router/SKILL.md', 'adapters/gemini/SKILL.md']) {
    const text = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.ok(text.includes(`≤${singleAxisMax}`), `${rel} must reference ≤${singleAxisMax}`);
    assert.ok(text.includes(dualRange), `${rel} must reference ${dualRange}`);
    assert.ok(text.includes(`≥${highRiskMin}`), `${rel} must reference ≥${highRiskMin}`);
  }
});

test('README auto-invoke skill count matches core/contract.mjs', () => {
  const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
  assert.ok(
    readme.includes(`${AUTO_INVOKE_SKILLS.length} 个日常`),
    `README.md should match AUTO_INVOKE_SKILLS.length (${AUTO_INVOKE_SKILLS.length})`
  );
});

test('core/contract.mjs is the single source of truth and core/lib/fs-atomic.mjs owns host-neutral resolveHostHome', () => {
  assert.equal(reviewScope.ROUTE_THRESHOLDS, ROUTE_THRESHOLDS);
  assert.deepEqual(CORE_DOCS, [...TEMPLATE_DOCS.map((name) => `docs/${name}`), 'GLOSSARY.md']);
  assert.match(UPSTREAM_REF, /^[0-9a-f]{40}$/, 'UPSTREAM_REF must be pinned to a full 40-char commit SHA');
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'core', 'lib', 'host-paths.mjs')), false);
  assert.equal(typeof fsAtomic.resolveHostHome, 'function');

  const allCatalogSkills = [...CORE_SKILLS, ...PLANNING_SKILLS, ...EXTRA_SKILLS];
  assert.equal(
    new Set(allCatalogSkills).size,
    allCatalogSkills.length,
    'CORE_SKILLS, PLANNING_SKILLS, and EXTRA_SKILLS must be pairwise disjoint'
  );
  for (const skill of AUTO_INVOKE_SKILLS) {
    assert.ok(
      allCatalogSkills.includes(skill),
      `AUTO_INVOKE_SKILLS entry "${skill}" must belong to the upstream skill catalog`
    );
  }
});

test('always-resident shared/rules/AGENTS.md stays within context budget (<=60 lines, <=8KiB)', () => {
  const file = path.join(REPO_ROOT, 'shared', 'rules', 'AGENTS.md');
  const buf = fs.readFileSync(file);
  const lines = buf.toString('utf8').split(/\r?\n/).length;
  assert.ok(lines <= 60, `AGENTS.md has ${lines} lines (budget: <=60)`);
  assert.ok(buf.byteLength <= 8192, `AGENTS.md is ${buf.byteLength} bytes (budget: <=8192)`);
});

test('shared/skills/sdd/SKILL.md exists with valid sdd frontmatter and AGENTS.md references /sdd within budget', () => {
  const sddSkillPath = path.join(REPO_ROOT, 'shared', 'skills', 'sdd', 'SKILL.md');
  assert.equal(fs.existsSync(sddSkillPath), true, 'shared/skills/sdd/SKILL.md must exist');
  const sddSkill = fs.readFileSync(sddSkillPath, 'utf8');
  assert.match(sddSkill, /^---[\s\S]*\bname:\s*sdd\b[\s\S]*---/);

  const agents = fs.readFileSync(path.join(REPO_ROOT, 'shared', 'rules', 'AGENTS.md'), 'utf8');
  assert.ok(agents.includes('/sdd'), 'AGENTS.md should document /sdd unified entry');
});

test('repo dogfoods its own .sdd-forge.json gate via scripts/verify-repo.mjs and package.json#verify', () => {
  const gateConfigPath = path.join(REPO_ROOT, '.sdd-forge.json');
  assert.equal(fs.existsSync(gateConfigPath), true, 'root .sdd-forge.json must exist for dogfooding');
  const gateConfig = JSON.parse(fs.readFileSync(gateConfigPath, 'utf8'));
  assert.equal(Array.isArray(gateConfig.gate) && gateConfig.gate.length >= 2, true);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'scripts', 'verify-repo.mjs')), true);

  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts?.verify, 'node ./cli/index.mjs check --ci');
});

test('all shared/templates Markdown files stay concise (<=60 lines) and avoid angle-bracket placeholders', () => {
  const templatesDir = path.join(REPO_ROOT, 'shared', 'templates');
  for (const name of fs.readdirSync(templatesDir).filter((f) => f.endsWith('.md'))) {
    const content = fs.readFileSync(path.join(templatesDir, name), 'utf8');
    const lines = content.split(/\r?\n/).length;
    assert.ok(lines <= 60, `shared/templates/${name} has ${lines} lines (budget: <=60)`);
    assert.equal(
      /<(?:如|例如|前端|职责|明确|一句话)/.test(content),
      false,
      `shared/templates/${name} should use uniform REPLACE_ME placeholders instead of <...> placeholders`
    );
  }
});
