// Anti-drift contract tests (fulfilling ADR-0006 verification debt):
// Verifies doc-referenced scripts, routing thresholds, skill counts, LICENSE, and manifest versions.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as upstreamSkills from '../cli/upstream-skills.mjs';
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
import * as docContract from '../core/doc-contract.mjs';
import * as hostPaths from '../core/lib/host-paths.mjs';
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

test('README auto-invoke skill count matches cli/upstream-skills.mjs', () => {
  const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
  assert.ok(
    readme.includes(`${AUTO_INVOKE_SKILLS.length} 个日常`),
    `README.md should match AUTO_INVOKE_SKILLS.length (${AUTO_INVOKE_SKILLS.length})`
  );
});

test('core/contract.mjs is the single source of truth and core/lib/host-paths.mjs stays host-neutral', () => {
  assert.equal(reviewScope.ROUTE_THRESHOLDS, ROUTE_THRESHOLDS);
  assert.equal(docContract.TEMPLATE_DOCS, TEMPLATE_DOCS);
  assert.equal(docContract.CORE_DOCS, CORE_DOCS);
  assert.equal(upstreamSkills.CORE_SKILLS, CORE_SKILLS);
  assert.equal(upstreamSkills.PLANNING_SKILLS, PLANNING_SKILLS);
  assert.equal(upstreamSkills.EXTRA_SKILLS, EXTRA_SKILLS);
  assert.equal(upstreamSkills.AUTO_INVOKE_SKILLS, AUTO_INVOKE_SKILLS);
  assert.equal(upstreamSkills.UPSTREAM_REF, UPSTREAM_REF);
  assert.match(UPSTREAM_REF, /^[0-9a-f]{40}$/, 'UPSTREAM_REF must be pinned to a full 40-char commit SHA');
  assert.deepEqual(Object.keys(hostPaths), ['resolveHostHome']);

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
