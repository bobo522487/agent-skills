// Anti-drift contract tests (fulfilling ADR-0006 verification debt):
// Verifies doc-referenced scripts, routing thresholds, skill counts, LICENSE, and manifest versions.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { AUTO_INVOKE_SKILLS } from '../cli/upstream-skills.mjs';
import { ROUTE_THRESHOLDS } from '../core/review-scope.mjs';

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

test('package.json version matches Antigravity plugin.json version and LICENSE exists', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const plugin = JSON.parse(
    fs.readFileSync(
      path.join(REPO_ROOT, 'adapters', 'antigravity', '.antigravity-plugin', 'plugin.json'),
      'utf8'
    )
  );
  assert.equal(pkg.version, plugin.version, 'package.json and plugin.json versions must stay in sync');
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'LICENSE')), true, 'LICENSE file must exist');
});

test('routing thresholds in AGENTS.md and review-router SKILL.md match core/review-scope.mjs', () => {
  const { singleAxisMax, highRiskMin } = ROUTE_THRESHOLDS;
  const dualRange = `${singleAxisMax + 1}–${highRiskMin - 1}`;

  for (const rel of ['shared/rules/AGENTS.md', 'shared/skills/review-router/SKILL.md']) {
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
