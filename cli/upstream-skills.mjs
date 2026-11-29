// Zero-dependency upstream skill installer & transactional frontmatter patcher.
// Replaces fragile `sed` regex edits with structured frontmatter transformation + rollback.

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

function planSkillPatch(filePath, readFileSync = fs.readFileSync) {
  const original = readFileSync(filePath, 'utf8');
  if (!hasFrontmatterKey(original, 'disable-model-invocation')) {
    return { filePath, original, next: original, needsWrite: false };
  }
  const { content: next, changed } = removeFrontmatterKey(original, 'disable-model-invocation');
  if (!changed || hasFrontmatterKey(next, 'disable-model-invocation')) {
    throw new Error(`Frontmatter patch assertion failed for ${filePath}: disable-model-invocation still present`);
  }
  return { filePath, original, next, needsWrite: true };
}

export function patchSkillFile(
  filePath,
  { dryRun = false, readFileSync = fs.readFileSync, writeFileSync = fs.writeFileSync } = {}
) {
  const plan = planSkillPatch(filePath, readFileSync);
  if (!plan.needsWrite) {
    return { filePath, status: 'already-clean' };
  }
  if (!dryRun) {
    writeFileSync(filePath, plan.next, 'utf8');
    const verify = readFileSync(filePath, 'utf8');
    if (hasFrontmatterKey(verify, 'disable-model-invocation')) {
      writeFileSync(filePath, plan.original, 'utf8');
      throw new Error(`Post-write verification failed for ${filePath}`);
    }
  }
  return { filePath, status: dryRun ? 'would-patch' : 'patched' };
}

export function patchAndVerifySkills(
  skillNames,
  getCandidatesFn,
  { dryRun = false, readFileSync = fs.readFileSync, writeFileSync = fs.writeFileSync } = {}
) {
  // Phase 1: resolve, read, and pre-verify every target in memory before touching disk.
  const plans = [];
  for (const skill of skillNames) {
    const candidates = getCandidatesFn(skill);
    const existing = candidates.filter((f) => fs.existsSync(f));
    if (existing.length === 0) {
      throw new Error(`Skill "${skill}" not found in any expected host skill directory: ${candidates.join(', ')}`);
    }
    for (const file of existing) {
      plans.push({ skill, ...planSkillPatch(file, readFileSync) });
    }
  }

  if (dryRun) {
    return plans.map((p) => ({
      skill: p.skill,
      filePath: p.filePath,
      status: p.needsWrite ? 'would-patch' : 'already-clean',
    }));
  }

  // Phase 2: write + verify; roll back all previously written files if any step fails.
  const written = [];
  const results = [];
  try {
    for (const plan of plans) {
      if (!plan.needsWrite) {
        results.push({ skill: plan.skill, filePath: plan.filePath, status: 'already-clean' });
        continue;
      }
      writeFileSync(plan.filePath, plan.next, 'utf8');
      written.push(plan);
      const verify = readFileSync(plan.filePath, 'utf8');
      if (hasFrontmatterKey(verify, 'disable-model-invocation')) {
        throw new Error(`Post-write verification failed for ${plan.filePath}`);
      }
      results.push({ skill: plan.skill, filePath: plan.filePath, status: 'patched' });
    }
  } catch (err) {
    for (const item of written.reverse()) {
      try {
        fs.writeFileSync(item.filePath, item.original, 'utf8');
      } catch {
        // best-effort rollback
      }
    }
    throw err;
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
