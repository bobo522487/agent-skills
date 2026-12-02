// Deep upstream skill lifecycle module: host skill path resolution, command-runner installation,
// transactional frontmatter patching with rollback, and health diagnostics.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hasFrontmatterKey, removeFrontmatterKey } from '../core/lib/frontmatter.mjs';
import { runCommand } from './lib/command-runner.mjs';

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

const UPSTREAM_INSTALL_TIMEOUT_MS = 120_000;

/** Resolve host home directory while keeping isolated non-process env objects from leaking os.homedir(). */
export function resolveHostHome(env = process.env) {
  if (!env || typeof env !== 'object') return '';
  const explicitHome =
    process.platform === 'win32' ? env.USERPROFILE || env.HOME : env.HOME || env.USERPROFILE;
  if (explicitHome) return explicitHome;
  if (env !== process.env) return '';
  try {
    return os.homedir();
  } catch {
    return '';
  }
}

function resolveFsHandle(fsImpl = fs, { requireWrite = false } = {}) {
  if (!fsImpl || typeof fsImpl !== 'object') {
    throw new TypeError('fsImpl must be an object providing filesystem sync methods');
  }
  if (typeof fsImpl.existsSync !== 'function' || typeof fsImpl.readFileSync !== 'function') {
    throw new TypeError('Custom fsImpl must implement existsSync and readFileSync');
  }
  if (requireWrite && typeof fsImpl.writeFileSync !== 'function') {
    throw new TypeError('Custom fsImpl must implement writeFileSync');
  }
  return {
    existsSync: (...args) => fsImpl.existsSync(...args),
    readFileSync: (...args) => fsImpl.readFileSync(...args),
    writeFileSync: requireWrite ? (...args) => fsImpl.writeFileSync(...args) : undefined,
  };
}

function planSkillPatch(filePath, readFileSync) {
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

/** Resolve candidate SKILL.md paths across supported host skill directories without leaking host HOME under isolated env. */
export function getSkillCandidateFiles(skillName, env = process.env) {
  if (typeof skillName !== 'string' || !skillName.trim()) return [];
  const home = resolveHostHome(env);
  return [
    ...new Set(
      [
        env?.GEMINI_HOME ? path.join(env.GEMINI_HOME, 'config', 'skills', skillName, 'SKILL.md') : '',
        home ? path.join(home, '.agents', 'skills', skillName, 'SKILL.md') : '',
        home ? path.join(home, '.gemini', 'config', 'skills', skillName, 'SKILL.md') : '',
      ].filter(Boolean)
    ),
  ];
}

/** Install upstream skills via the unified command runner with explicit timeout and env propagation. */
export function installUpstreamSkills({
  targetAgent = 'antigravity',
  withDeepModules = false,
  dryRun = false,
  env = process.env,
  timeoutMs = UPSTREAM_INSTALL_TIMEOUT_MS,
  runner = runCommand,
} = {}) {
  const expected = [...CORE_SKILLS];
  if (withDeepModules) expected.push('setup-ts-deep-modules');
  const flags = expected.map((skill) => `--skill=${skill}`);

  if (dryRun) {
    return { expected, dryRun: true };
  }

  const effectiveTimeoutMs =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : UPSTREAM_INSTALL_TIMEOUT_MS;

  const res = runner(
    'npx',
    ['-y', 'skills@latest', 'add', UPSTREAM_REPO, ...flags, '-g', '-a', targetAgent, '-y'],
    { env, stdio: 'inherit', timeoutMs: effectiveTimeoutMs }
  );
  if (!res?.ok) {
    throw new Error(
      `Failed to install upstream skills (${UPSTREAM_REPO}) for agent "${targetAgent}"${res?.summary ? `: ${res.summary}` : ''}`
    );
  }
  return { expected, dryRun: false };
}

/** Transactionally strip disable-model-invocation, verify writes, and roll back via the same fs handle on failure. */
export function patchAndVerifySkills({
  skillNames = AUTO_INVOKE_SKILLS,
  env = process.env,
  getCandidates = (skill) => getSkillCandidateFiles(skill, env),
  dryRun = false,
  fsImpl = fs,
} = {}) {
  const io = resolveFsHandle(fsImpl, { requireWrite: !dryRun });

  // Phase 1: resolve, read, and pre-verify every unique target in memory before touching disk.
  const plans = [];
  const seenFiles = new Set();
  for (const skill of skillNames) {
    const candidates = getCandidates(skill);
    const existing = candidates.filter((file) => io.existsSync(file));
    if (existing.length === 0) {
      throw new Error(
        `Skill "${skill}" not found in any expected host skill directory: ${candidates.join(', ')}`
      );
    }
    for (const file of existing) {
      if (seenFiles.has(file)) continue;
      seenFiles.add(file);
      plans.push({ skill, ...planSkillPatch(file, io.readFileSync) });
    }
  }

  if (dryRun) {
    return plans.map((plan) => ({
      skill: plan.skill,
      filePath: plan.filePath,
      status: plan.needsWrite ? 'would-patch' : 'already-clean',
    }));
  }

  // Phase 2: write + verify; roll back all previously written files via the same fs handle if any step fails.
  const written = [];
  const results = [];
  try {
    for (const plan of plans) {
      if (!plan.needsWrite) {
        results.push({ skill: plan.skill, filePath: plan.filePath, status: 'already-clean' });
        continue;
      }
      io.writeFileSync(plan.filePath, plan.next, 'utf8');
      written.push(plan);
      const verify = io.readFileSync(plan.filePath, 'utf8');
      if (hasFrontmatterKey(verify, 'disable-model-invocation')) {
        throw new Error(`Post-write verification failed for ${plan.filePath}`);
      }
      results.push({ skill: plan.skill, filePath: plan.filePath, status: 'patched' });
    }
  } catch (err) {
    const rollbackErrors = [];
    for (const item of [...written].reverse()) {
      try {
        io.writeFileSync(item.filePath, item.original, 'utf8');
      } catch (rollbackErr) {
        rollbackErrors.push(`${item.filePath}: ${rollbackErr?.message || 'write failed'}`);
      }
    }
    if (rollbackErrors.length > 0) {
      throw new Error(`${err.message} (rollback failed for ${rollbackErrors.join('; ')})`);
    }
    throw err;
  }

  return results;
}

/** Audit installed auto-invoke skills for missing, unpatched, or unreadable SKILL.md files. */
export function auditUpstreamSkills({
  skillNames = AUTO_INVOKE_SKILLS,
  env = process.env,
  getCandidates = (skill) => getSkillCandidateFiles(skill, env),
  fsImpl = fs,
} = {}) {
  const io = resolveFsHandle(fsImpl, { requireWrite: false });
  const issues = [];
  const seenFiles = new Set();

  for (const skill of skillNames) {
    const candidates = getCandidates(skill);
    const existing = candidates.filter((file) => io.existsSync(file));
    if (existing.length === 0) {
      issues.push({ skill, status: 'missing' });
      continue;
    }
    for (const file of existing) {
      if (seenFiles.has(file)) continue;
      seenFiles.add(file);
      try {
        const raw = io.readFileSync(file, 'utf8');
        if (hasFrontmatterKey(raw, 'disable-model-invocation')) {
          issues.push({ skill, status: 'unpatched', file });
        }
      } catch (err) {
        issues.push({
          skill,
          status: 'unreadable',
          file,
          error: err?.message || 'read failed',
        });
      }
    }
  }

  return {
    healthy: issues.length === 0,
    issues,
  };
}
