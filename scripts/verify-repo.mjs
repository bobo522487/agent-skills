#!/usr/bin/env node
// Deterministic repository self-verification script (syntax, JSON manifests, and skill/agent frontmatter).
// Shared by .sdd-forge.json stop-gate and GitHub Actions CI via `sdd-forge check --ci`.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getFrontmatterField } from '../core/lib/frontmatter.mjs';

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

for (const jsonRel of [
  'package.json',
  '.sdd-forge.json',
  'adapters/antigravity/.antigravity-plugin/plugin.json',
  'adapters/antigravity/hooks.json',
]) {
  JSON.parse(fs.readFileSync(path.join(REPO_ROOT, jsonRel), 'utf8'));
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

for (const skillRel of ['shared/skills/review-router/SKILL.md', 'shared/skills/sdd/SKILL.md']) {
  const content = fs.readFileSync(path.join(REPO_ROOT, skillRel), 'utf8');
  if (!getFrontmatterField(content, 'name') || !getFrontmatterField(content, 'description')) {
    throw new Error(`${skillRel} missing name or description in frontmatter`);
  }
}

process.stdout.write('verify-repo: syntax, JSON manifests, and frontmatter checks passed.\n');
