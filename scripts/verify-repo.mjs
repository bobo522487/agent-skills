#!/usr/bin/env node
// Deterministic repository self-verification script (syntax, JSON manifests, skill/agent frontmatter, and ADR-0006 prose audit).
// Shared by .sdd-forge.json stop-gate and GitHub Actions CI via `sdd-forge check --ci`.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NATIVE_ON_DEMAND_SKILLS } from '../core/contract.mjs';
import { getFrontmatterField } from '../core/lib/frontmatter.mjs';
import { auditProseBudget } from '../core/prose-audit.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function walkMjs(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkMjs(full));
    } else if (entry.isFile() && entry.name.endsWith('.mjs')) {
      out.push(full);
    }
  }
  return out;
}

for (const dir of ['core', 'adapters', 'cli', 'scripts', 'tests']) {
  const absDir = path.join(REPO_ROOT, dir);
  if (!fs.existsSync(absDir)) continue;
  for (const file of walkMjs(absDir)) {
    const r = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' });
    if (r.status !== 0) {
      process.exit(r.status || 1);
    }
  }
}

const parsedManifests = {};
for (const jsonRel of [
  'package.json',
  '.sdd-forge.json',
  'adapters/antigravity/.antigravity-plugin/plugin.json',
  'adapters/antigravity/hooks.json',
]) {
  parsedManifests[jsonRel] = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, jsonRel), 'utf8'));
}
if (
  parsedManifests['package.json'].version !==
  parsedManifests['adapters/antigravity/.antigravity-plugin/plugin.json'].version
) {
  throw new Error(
    `Version mismatch: package.json=${parsedManifests['package.json'].version}, plugin.json=${parsedManifests['adapters/antigravity/.antigravity-plugin/plugin.json'].version}`
  );
}

for (const reviewerRel of [
  'shared/agents/standards-reviewer.md',
  'shared/agents/spec-reviewer.md',
]) {
  const content = fs.readFileSync(path.join(REPO_ROOT, reviewerRel), 'utf8');
  if (getFrontmatterField(content, 'commandExecutionPolicy') !== 'off') {
    throw new Error(`${reviewerRel} must set commandExecutionPolicy: off`);
  }
}

const nativeSkillFiles = [
  'shared/skills/review-router/SKILL.md',
  'shared/skills/sdd/SKILL.md',
  ...NATIVE_ON_DEMAND_SKILLS.map((skill) => `shared/skills/${skill}/SKILL.md`),
];
for (const skillRel of nativeSkillFiles) {
  const content = fs.readFileSync(path.join(REPO_ROOT, skillRel), 'utf8');
  if (!getFrontmatterField(content, 'name') || !getFrontmatterField(content, 'description')) {
    throw new Error(`${skillRel} missing name or description in frontmatter`);
  }
}

const proseAudit = auditProseBudget(REPO_ROOT, { mode: 'repo' });
if (!proseAudit.ok) {
  const details = proseAudit.violations.map((v) => `  - ${v.message}`).join('\n');
  throw new Error(`prose-audit failed:\n${details}`);
}

process.stdout.write('verify-repo: syntax, JSON manifests, frontmatter, and prose-audit checks passed.\n');
