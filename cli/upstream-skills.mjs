// Deep upstream skill lifecycle module: tiered skill resolution, host skill path resolution,
// unified multi-transport installation (npx, pinned git fetch, local/offline directory),
// single frontmatter guard primitive with transactional rollback, and unified health diagnostics.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AUTO_INVOKE_SKILLS,
  CORE_SKILLS,
  EXTRA_SKILLS,
  PLANNING_SKILLS,
  UPSTREAM_REF,
  UPSTREAM_REPO,
} from '../core/contract.mjs';
import { hasFrontmatterKey, removeFrontmatterKey } from '../core/lib/frontmatter.mjs';
import { atomicReplaceDir, resolveHostHome, safeRemove } from '../core/lib/fs-atomic.mjs';
import { createCommandRunner } from '../core/lib/process-runner.mjs';

const UPSTREAM_INSTALL_TIMEOUT_MS = 120_000;
const OPTIONAL_SKILLS = Object.freeze([...PLANNING_SKILLS, ...EXTRA_SKILLS]);
const VALID_TRANSPORTS = new Set(['npx', 'git', 'local']);
const DEFAULT_FALLBACK_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fallback-skills');

/** Resolve ordered, deduplicated upstream skill list from install tier flags. */
function resolveRequestedSkills({
  withPlanning = false,
  withExtras = false,
  withDeepModules = false,
} = {}) {
  const requested = [...CORE_SKILLS];
  if (withPlanning) requested.push(...PLANNING_SKILLS);
  if (withExtras) requested.push(...EXTRA_SKILLS);
  if (withDeepModules) requested.push('setup-ts-deep-modules');
  return [...new Set(requested)];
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

/** Single frontmatter guard primitive shared by copy-time stripping, post-npx patching, and doctor --fix. */
function stripAutoInvokeGuard(raw, sourceLabel) {
  if (!hasFrontmatterKey(raw, 'disable-model-invocation')) {
    return { content: raw, changed: false };
  }
  const { content: next, changed } = removeFrontmatterKey(raw, 'disable-model-invocation');
  if (!changed || hasFrontmatterKey(next, 'disable-model-invocation')) {
    throw new Error(
      `Frontmatter patch assertion failed for ${sourceLabel}: disable-model-invocation still present`
    );
  }
  return { content: next, changed: true };
}

const CODEX_IMPLICIT_FALSE_RE = /^([ \t]*allow_implicit_invocation\s*:\s*)false([ \t]*(?:#.*)?)$/m;

function hasCodexImplicitDisabled(raw) {
  return typeof raw === 'string' && CODEX_IMPLICIT_FALSE_RE.test(raw);
}

function enableCodexImplicitInvocation(raw, sourceLabel) {
  if (!hasCodexImplicitDisabled(raw)) {
    return { content: raw, changed: false };
  }
  const next = raw.replace(CODEX_IMPLICIT_FALSE_RE, '$1true$2');
  if (hasCodexImplicitDisabled(next)) {
    throw new Error(
      `Codex metadata patch assertion failed for ${sourceLabel}: allow_implicit_invocation still false`
    );
  }
  return { content: next, changed: true };
}

function planSkillPatch(filePath, readFileSync) {
  const original = readFileSync(filePath, 'utf8');
  const { content: next, changed } = stripAutoInvokeGuard(original, filePath);
  return { filePath, original, next, needsWrite: changed };
}

function findUpstreamSkillDir(upstreamRepoDir, skillName) {
  const flat = path.join(upstreamRepoDir, skillName);
  if (fs.existsSync(path.join(flat, 'SKILL.md'))) return flat;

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

function copyUpstreamSkillDir(
  srcDir,
  destDir,
  { stripDisableAutoInvoke = false, preserveCodexMetadata = false } = {}
) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === 'agents' && !preserveCodexMetadata) continue;
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyUpstreamSkillDir(srcPath, destPath, { stripDisableAutoInvoke, preserveCodexMetadata });
    } else if (entry.isFile()) {
      if (entry.name === 'SKILL.md' && stripDisableAutoInvoke) {
        const raw = fs.readFileSync(srcPath, 'utf8');
        const { content: next } = stripAutoInvokeGuard(raw, srcPath);
        fs.writeFileSync(destPath, next, 'utf8');
      } else if (entry.name === 'openai.yaml' && preserveCodexMetadata && stripDisableAutoInvoke) {
        const raw = fs.readFileSync(srcPath, 'utf8');
        const { content: next } = enableCodexImplicitInvocation(raw, srcPath);
        fs.writeFileSync(destPath, next, 'utf8');
      } else {
        fs.copyFileSync(srcPath, destPath);
      }
    }
  }
}

/** Resolve candidate SKILL.md paths across supported host skill directories without leaking host HOME under isolated env. */
function getSkillCandidateFiles(skillName, env = process.env) {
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

function resolveDefaultSkillsRoot(env = process.env) {
  if (env?.GEMINI_HOME) {
    return path.join(env.GEMINI_HOME, 'config', 'skills');
  }
  return path.join(resolveHostHome(env) || os.homedir(), '.gemini', 'config', 'skills');
}

function resolveTransport({ transport, offline, upstreamSourceDir, skillsRoot, targetAgent }) {
  if (transport != null && !VALID_TRANSPORTS.has(transport)) {
    throw new TypeError(`Unsupported upstream skills transport: ${String(transport)}`);
  }
  if (offline || upstreamSourceDir) return 'local';
  if (transport) return transport;
  if (skillsRoot && !targetAgent) return 'git';
  return 'npx';
}

function fetchUpstreamRepoToTemp({ upstreamRef, env, spawn, timeoutMs }) {
  const cloneTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-forge-upstream-skills-'));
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
  return cloneTmpDir;
}

/**
 * Two-phase atomic skill installer from a local or freshly-cloned repo directory:
 * pre-validates all required skills before mutating any destination directory,
 * strips disable-model-invocation on auto-invoke skills, and runs optional transformSkillDir.
 */
function installFromSourceDir({
  skillsRoot,
  skillNames,
  sourceRepoDir,
  autoInvokeSkills = AUTO_INVOKE_SKILLS,
  preserveCodexMetadata = false,
  transformSkillDir,
  renameSync = fs.renameSync,
  rmSync = fs.rmSync,
}) {
  const autoInvokeSet = new Set(autoInvokeSkills);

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
    throw new Error(`Upstream skill(s) not found in ${sourceRepoDir}: ${missing.join(', ')}`);
  }

  // Phase 2: atomically install each validated skill directory.
  const installed = [];
  for (const { skill, srcDir } of planned) {
    const destDir = path.join(skillsRoot, skill);
    const stripDisableAutoInvoke = autoInvokeSet.has(skill);

    atomicReplaceDir(
      destDir,
      (tmpDir) => {
        copyUpstreamSkillDir(srcDir, tmpDir, { stripDisableAutoInvoke, preserveCodexMetadata });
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
  return installed;
}

/**
 * Unified upstream skill installer across all supported transports:
 * - 'local': offline bundled fallback or caller-supplied upstreamSourceDir
 * - 'git': two-phase pinned git-fetch from UPSTREAM_REPO@UPSTREAM_REF
 * - 'npx': npx skills@latest CLI + transactional frontmatter patching
 */
function installWithOfflineFallback({
  expected,
  fallbackSourceDir,
  skillsRoot,
  autoInvokeSkills,
  preserveCodexMetadata = false,
  transformSkillDir,
  renameSync,
  rmSync,
  fallbackFrom,
  fallbackReason,
}) {
  if (!fallbackSourceDir || !fs.existsSync(fallbackSourceDir)) return null;
  const available = expected.filter((skill) => Boolean(findUpstreamSkillDir(fallbackSourceDir, skill)));
  if (available.length === 0) return null;
  const skippedOptional = expected.filter((skill) => !available.includes(skill));
  const installed = installFromSourceDir({
    skillsRoot,
    skillNames: available,
    sourceRepoDir: fallbackSourceDir,
    autoInvokeSkills,
    preserveCodexMetadata,
    transformSkillDir,
    renameSync,
    rmSync,
  });
  return {
    expected,
    installed,
    patched: installed.map((skill) => ({ skill, status: 'offline-fallback-installed' })),
    transport: 'local',
    fallback: 'offline',
    fallbackFrom,
    fallbackReason,
    ...(skippedOptional.length > 0 ? { skippedOptional } : {}),
    dryRun: false,
    offline: true,
  };
}

export function installUpstreamSkills({
  transport,
  targetAgent,
  skillsRoot,
  skillNames,
  withPlanning = false,
  withExtras = false,
  withDeepModules = false,
  dryRun = false,
  offline = false,
  fallbackOnError = false,
  autoInvokeSkills = AUTO_INVOKE_SKILLS,
  preserveCodexMetadata = false,
  upstreamSourceDir,
  fallbackSourceDir = DEFAULT_FALLBACK_DIR,
  upstreamRef = UPSTREAM_REF,
  transformSkillDir,
  env = process.env,
  timeoutMs = UPSTREAM_INSTALL_TIMEOUT_MS,
  runner = createCommandRunner(),
  spawn,
  getCandidates,
  fsImpl = fs,
  renameSync = fs.renameSync,
  rmSync = fs.rmSync,
} = {}) {
  const expected = Array.isArray(skillNames)
    ? [...skillNames]
    : resolveRequestedSkills({ withPlanning, withExtras, withDeepModules });
  const effectiveTransport = resolveTransport({
    transport,
    offline,
    upstreamSourceDir,
    skillsRoot,
    targetAgent,
  });
  const isOffline = Boolean(offline || effectiveTransport === 'local');

  if (dryRun) {
    return {
      expected,
      installed: [],
      patched: [],
      transport: effectiveTransport,
      dryRun: true,
      offline: isOffline,
    };
  }

  const effectiveTimeoutMs =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : UPSTREAM_INSTALL_TIMEOUT_MS;

  if (effectiveTransport === 'local' || effectiveTransport === 'git') {
    const targetRoot = skillsRoot || resolveDefaultSkillsRoot(env);
    let cloneTmpDir = null;
    let sourceRepoDir;
    if (effectiveTransport === 'local') {
      sourceRepoDir = upstreamSourceDir || fallbackSourceDir;
    } else {
      try {
        cloneTmpDir = fetchUpstreamRepoToTemp({
          upstreamRef,
          env,
          spawn,
          timeoutMs: effectiveTimeoutMs,
        });
        sourceRepoDir = cloneTmpDir;
      } catch (err) {
        if (fallbackOnError) {
          const fallbackRes = installWithOfflineFallback({
            expected,
            fallbackSourceDir,
            skillsRoot: targetRoot,
            autoInvokeSkills,
            preserveCodexMetadata,
            transformSkillDir,
            renameSync,
            rmSync,
            fallbackFrom: 'git',
            fallbackReason: err?.message || 'Upstream git fetch failed',
          });
          if (fallbackRes) return fallbackRes;
        }
        throw err;
      }
    }

    try {
      const installed = installFromSourceDir({
        skillsRoot: targetRoot,
        skillNames: expected,
        sourceRepoDir,
        autoInvokeSkills,
        preserveCodexMetadata,
        transformSkillDir,
        renameSync,
        rmSync,
      });
      return {
        expected,
        installed,
        patched:
          effectiveTransport === 'local'
            ? installed.map((skill) => ({ skill, status: 'offline-installed' }))
            : [],
        transport: effectiveTransport,
        dryRun: false,
        offline: isOffline,
      };
    } finally {
      if (cloneTmpDir) safeRemove(cloneTmpDir);
    }
  }

  const effectiveAgent = targetAgent || 'antigravity';
  const flags = expected.map((skill) => `--skill=${skill}`);
  const res = runner(
    'npx',
    ['-y', 'skills@latest', 'add', UPSTREAM_REPO, ...flags, '-g', '-a', effectiveAgent, '-y'],
    { env, stdio: 'inherit', timeoutMs: effectiveTimeoutMs }
  );
  if (!res?.ok) {
    const errMsg = `Failed to install upstream skills (${UPSTREAM_REPO}) for agent "${effectiveAgent}"${res?.summary ? `: ${res.summary}` : ''}`;
    if (fallbackOnError) {
      const targetRoot = skillsRoot || resolveDefaultSkillsRoot(env);
      const fallbackRes = installWithOfflineFallback({
        expected,
        fallbackSourceDir,
        skillsRoot: targetRoot,
        autoInvokeSkills,
        preserveCodexMetadata,
        transformSkillDir,
        renameSync,
        rmSync,
        fallbackFrom: 'npx',
        fallbackReason: errMsg,
      });
      if (fallbackRes) return fallbackRes;
    }
    throw new Error(errMsg);
  }

  const autoInvokeToPatch = expected.filter((skill) => autoInvokeSkills.includes(skill));
  const patched = patchAndVerifySkills({
    skillNames: autoInvokeToPatch,
    env,
    ...(typeof getCandidates === 'function' ? { getCandidates } : {}),
    dryRun: false,
    fsImpl,
  });

  return {
    expected,
    installed: [...expected],
    patched,
    transport: 'npx',
    dryRun: false,
    offline: false,
  };
}

/** Transactionally strip disable-model-invocation, verify writes, and roll back via the same fs handle on failure. */
function patchAndVerifySkills({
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
 * Audit installed upstream skills:
 * - Required `skillNames` (default `CORE_SKILLS`) must exist, be readable, and pass validation/auto-invoke checks.
 * - Optional `optionalSkillNames` (default `PLANNING_SKILLS + EXTRA_SKILLS`) are checked when present on disk,
 *   and silently skipped when absent.
 */
export function auditUpstreamSkills({
  skillNames = CORE_SKILLS,
  optionalSkillNames = OPTIONAL_SKILLS,
  autoInvokeSkills = AUTO_INVOKE_SKILLS,
  checkCodexMetadata = false,
  env = process.env,
  getCandidates = (skill) => getSkillCandidateFiles(skill, env),
  validateSkill,
  fix = false,
  fsImpl = fs,
} = {}) {
  const io = resolveFsHandle(fsImpl, { requireWrite: false });
  const autoInvokeSet = new Set(autoInvokeSkills);
  const issues = [];
  const seenFiles = new Set();

  const inspectSkill = (skill, { required }) => {
    const candidates = getCandidates(skill);
    const existing = candidates.filter((file) => io.existsSync(file));
    if (existing.length === 0) {
      if (required) issues.push({ skill, status: 'missing' });
      return;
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
        if (checkCodexMetadata && autoInvokeSet.has(skill)) {
          const yamlPath = path.join(path.dirname(file), 'agents', 'openai.yaml');
          if (io.existsSync(yamlPath)) {
            const yamlRaw = io.readFileSync(yamlPath, 'utf8');
            if (hasCodexImplicitDisabled(yamlRaw)) {
              issues.push({ skill, status: 'unpatched-codex', file: yamlPath });
            }
          }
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
  };

  const requiredSet = new Set(skillNames);
  for (const skill of skillNames) {
    inspectSkill(skill, { required: true });
  }
  for (const skill of optionalSkillNames) {
    if (requiredSet.has(skill)) continue;
    inspectSkill(skill, { required: false });
  }

  if (!fix) {
    return {
      healthy: issues.length === 0,
      issues,
    };
  }

  const unpatchedBySkill = new Map();
  for (const issue of issues) {
    if (issue.status !== 'unpatched' || !issue.file) continue;
    const files = unpatchedBySkill.get(issue.skill) || [];
    files.push(issue.file);
    unpatchedBySkill.set(issue.skill, files);
  }

  let fixed = [];
  if (unpatchedBySkill.size > 0) {
    fixed = patchAndVerifySkills({
      skillNames: [...unpatchedBySkill.keys()],
      env,
      getCandidates: (skill) => unpatchedBySkill.get(skill) || [],
      dryRun: false,
      fsImpl,
    });
  }

  const codexIssues = issues.filter((issue) => issue.status === 'unpatched-codex' && issue.file);
  if (codexIssues.length > 0) {
    const writeIo = resolveFsHandle(fsImpl, { requireWrite: true });
    for (const issue of codexIssues) {
      const raw = writeIo.readFileSync(issue.file, 'utf8');
      const { content: next, changed } = enableCodexImplicitInvocation(raw, issue.file);
      if (changed) {
        writeIo.writeFileSync(issue.file, next, 'utf8');
        const verify = writeIo.readFileSync(issue.file, 'utf8');
        if (hasCodexImplicitDisabled(verify)) {
          throw new Error(`Post-write verification failed for ${issue.file}`);
        }
        fixed.push({ skill: issue.skill, filePath: issue.file, status: 'patched-codex' });
      }
    }
  }

  const patchedFiles = new Set(
    fixed
      .filter((r) => r.status === 'patched' || r.status === 'patched-codex')
      .map((r) => r.filePath)
  );
  const remainingIssues = issues.filter(
    (issue) =>
      !(
        (issue.status === 'unpatched' || issue.status === 'unpatched-codex') &&
        issue.file &&
        patchedFiles.has(issue.file)
      )
  );

  return {
    healthy: remainingIssues.length === 0,
    issues: remainingIssues,
    fixed,
  };
}
