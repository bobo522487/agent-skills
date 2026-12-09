// Deep upstream skill lifecycle module: host skill path resolution, multi-transport installation
// (npx skills for Antigravity, two-phase pinned git fetch for Gemini), transactional frontmatter
// patching with rollback, and unified CORE_SKILLS health diagnostics.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AUTO_INVOKE_SKILLS,
  CORE_SKILLS,
  UPSTREAM_REF,
  UPSTREAM_REPO,
} from '../core/contract.mjs';
import { hasFrontmatterKey, removeFrontmatterKey } from '../core/lib/frontmatter.mjs';
import { atomicReplaceDir, safeRemove } from '../core/lib/fs-atomic.mjs';
import { resolveHostHome } from '../core/lib/host-paths.mjs';
import { createCommandRunner, runCommand } from '../core/lib/process-runner.mjs';

export { AUTO_INVOKE_SKILLS, CORE_SKILLS, UPSTREAM_REF, UPSTREAM_REPO, resolveHostHome };

const UPSTREAM_INSTALL_TIMEOUT_MS = 120_000;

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

function findUpstreamSkillDir(upstreamRepoDir, skillName) {
  const skillsBase = path.join(upstreamRepoDir, 'skills');
  if (!fs.existsSync(skillsBase)) return null;

  const direct = path.join(skillsBase, skillName);
  if (fs.existsSync(path.join(direct, 'SKILL.md'))) return direct;

  for (const entry of fs.readdirSync(skillsBase, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const nested = path.join(skillsBase, entry.name, skillName);
    if (fs.existsSync(path.join(nested, 'SKILL.md'))) return nested;
  }
  return null;
}

function copyUpstreamSkillDir(srcDir, destDir, { stripDisableAutoInvoke = false } = {}) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === 'agents') continue; // skip OpenAI Codex metadata
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyUpstreamSkillDir(srcPath, destPath, { stripDisableAutoInvoke });
    } else if (entry.isFile()) {
      if (entry.name === 'SKILL.md' && stripDisableAutoInvoke) {
        const raw = fs.readFileSync(srcPath, 'utf8');
        const next = removeFrontmatterKey(raw, 'disable-model-invocation').content;
        if (hasFrontmatterKey(next, 'disable-model-invocation')) {
          throw new Error(`Frontmatter patch assertion failed for ${srcPath}: disable-model-invocation still present`);
        }
        fs.writeFileSync(destPath, next, 'utf8');
      } else {
        fs.copyFileSync(srcPath, destPath);
      }
    }
  }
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

/** Install upstream skills via npx skills CLI with explicit timeout and env propagation. */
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

/**
 * Two-phase pinned git-fetch upstream skill installer (pre-validates all required skills before mutating
 * any destination directory, strips disable-model-invocation on auto-invoke skills, and supports
 * an optional host-specific transformSkillDir hook).
 */
export function installUpstreamSkillsFromGit(
  skillsRoot,
  {
    skillNames = CORE_SKILLS,
    autoInvokeSkills = AUTO_INVOKE_SKILLS,
    upstreamSourceDir,
    upstreamRef = UPSTREAM_REF,
    transformSkillDir,
    env = process.env,
    spawn,
    timeoutMs = UPSTREAM_INSTALL_TIMEOUT_MS,
    renameSync = fs.renameSync,
    rmSync = fs.rmSync,
  } = {}
) {
  let cloneTmpDir = null;
  let sourceRepoDir = upstreamSourceDir;

  if (!sourceRepoDir) {
    cloneTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-forge-upstream-skills-'));
    const run = createCommandRunner({ spawn });
    const repoUrl = `https://github.com/${UPSTREAM_REPO}.git`;
    const ref =
      typeof upstreamRef === 'string' && upstreamRef.trim() ? upstreamRef.trim() : UPSTREAM_REF;
    const gitSteps = [
      ['init', '-q', cloneTmpDir],
      ['-C', cloneTmpDir, 'remote', 'add', 'origin', repoUrl],
      ['-C', cloneTmpDir, 'fetch', '--depth', '1', 'origin', ref],
      ['-C', cloneTmpDir, 'checkout', '--quiet', 'FETCH_HEAD'],
    ];
    for (const args of gitSteps) {
      const r = run('git', args, { env, timeoutMs });
      if (!r.ok) {
        safeRemove(cloneTmpDir);
        throw new Error(
          `Failed to fetch upstream skills from ${UPSTREAM_REPO}@${ref} (${r.summary})`
        );
      }
    }
    sourceRepoDir = cloneTmpDir;
  }

  const autoInvokeSet = new Set(autoInvokeSkills);
  const installed = [];

  try {
    // Phase 1: pre-validate every required upstream skill exists before mutating destination dirs.
    const planned = [];
    const missing = [];
    for (const skill of skillNames) {
      const srcDir = findUpstreamSkillDir(sourceRepoDir, skill);
      if (!srcDir) {
        missing.push(skill);
      } else {
        planned.push({ skill, srcDir });
      }
    }
    if (missing.length > 0) {
      throw new Error(
        `Upstream skill(s) not found in ${sourceRepoDir}: ${missing.join(', ')}`
      );
    }

    // Phase 2: atomically install each validated skill directory.
    for (const { skill, srcDir } of planned) {
      const destDir = path.join(skillsRoot, skill);
      const stripDisableAutoInvoke = autoInvokeSet.has(skill);

      atomicReplaceDir(
        destDir,
        (tmpDir) => {
          copyUpstreamSkillDir(srcDir, tmpDir, { stripDisableAutoInvoke });
          if (typeof transformSkillDir === 'function') {
            transformSkillDir({
              skill,
              srcDir,
              tmpDir,
              sourceRepoDir,
              findUpstreamSkillDir: (name) => findUpstreamSkillDir(sourceRepoDir, name),
            });
          }
        },
        { renameSync, rmSync }
      );
      installed.push(skill);
    }
  } finally {
    if (cloneTmpDir) safeRemove(cloneTmpDir);
  }

  return installed;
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

/**
 * Audit installed upstream skills across CORE_SKILLS (existence + readability), check
 * disable-model-invocation stripping on AUTO_INVOKE_SKILLS, and run optional host-specific validation.
 */
export function auditUpstreamSkills({
  skillNames = CORE_SKILLS,
  autoInvokeSkills = AUTO_INVOKE_SKILLS,
  env = process.env,
  getCandidates = (skill) => getSkillCandidateFiles(skill, env),
  validateSkill,
  fsImpl = fs,
} = {}) {
  const io = resolveFsHandle(fsImpl, { requireWrite: false });
  const autoInvokeSet = new Set(autoInvokeSkills);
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
        if (typeof validateSkill === 'function') {
          const customIssue = validateSkill({ skill, file, skillDir: path.dirname(file), raw });
          if (customIssue) {
            issues.push(customIssue);
            continue;
          }
        }
        if (autoInvokeSet.has(skill) && hasFrontmatterKey(raw, 'disable-model-invocation')) {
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
