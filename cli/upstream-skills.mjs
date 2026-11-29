// Zero-dependency upstream skill installer & strict frontmatter patcher.
// Replaces fragile `sed` regex edits with structured frontmatter transformation + post-write assertion.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { hasFrontmatterKey, removeFrontmatterKey } from '../core/lib/frontmatter.mjs';

export const UPSTREAM_REPO = 'mattpocock/skills';

export const CORE_SKILLS = [
  'setup-matt-pocock-skills',
  'grill-with-docs',
  'to-spec',
  'to-tickets',
  'implement',
  'tdd',
  'diagnosing-bugs',
  'retro',
  'domain-modeling',
  'codebase-design',
  'improve-codebase-architecture',
  'writing-for-agents',
];

export const AUTO_INVOKE_SKILLS = [
  'grill-with-docs',
  'to-spec',
  'to-tickets',
  'implement',
  'retro',
  'improve-codebase-architecture',
];

export function patchSkillFile(filePath, { dryRun = false } = {}) {
  const raw = fs.readFileSync(filePath, 'utf8');
  if (!hasFrontmatterKey(raw, 'disable-model-invocation')) {
    return { filePath, status: 'already-clean' };
  }
  const { content: next, changed } = removeFrontmatterKey(raw, 'disable-model-invocation');
  if (!changed || hasFrontmatterKey(next, 'disable-model-invocation')) {
    throw new Error(`Frontmatter patch assertion failed for ${filePath}: disable-model-invocation still present`);
  }
  if (!dryRun) {
    fs.writeFileSync(filePath, next, 'utf8');
    const verify = fs.readFileSync(filePath, 'utf8');
    if (hasFrontmatterKey(verify, 'disable-model-invocation')) {
      throw new Error(`Post-write verification failed for ${filePath}`);
    }
  }
  return { filePath, status: dryRun ? 'would-patch' : 'patched' };
}

export function patchAndVerifySkills(skillNames, getCandidatesFn, { dryRun = false } = {}) {
  const results = [];
  for (const skill of skillNames) {
    const candidates = getCandidatesFn(skill);
    const existing = candidates.filter((f) => fs.existsSync(f));
    if (existing.length === 0) {
      throw new Error(`Skill "${skill}" not found in any expected host skill directory: ${candidates.join(', ')}`);
    }
    for (const file of existing) {
      results.push({ skill, ...patchSkillFile(file, { dryRun }) });
    }
  }
  return results;
}

export function installUpstreamSkills({ targetAgent = 'antigravity', withDeepModules = false, dryRun = false } = {}) {
  const expected = [...CORE_SKILLS];
  if (withDeepModules) expected.push('setup-ts-deep-modules');
  const flags = expected.map((s) => `--skill=${s}`);

  if (dryRun) {
    return { expected, dryRun: true };
  }

  const res = spawnSync(
    'npx',
    ['-y', 'skills@latest', 'add', UPSTREAM_REPO, ...flags, '-g', '-a', targetAgent, '-y'],
    { stdio: 'inherit', shell: process.platform === 'win32' }
  );
  if (res.error || res.status !== 0) {
    throw new Error(`Failed to install upstream skills (${UPSTREAM_REPO}) for agent "${targetAgent}"`);
  }
  return { expected, dryRun: false };
}
