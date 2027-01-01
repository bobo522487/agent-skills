// Shared deep factory for Agent-Skills-compatible hosts (Gemini, Claude Code, Cursor, Codex):
// host detection, deterministic sdd-forge skill bundle assembly (.mjs -> .js ESM conversion),
// native on-demand skill distribution, tiered upstream skill lifecycle, uninstall, and self-healing doctor diagnostics.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NATIVE_ON_DEMAND_SKILLS, TEMPLATE_DOCS } from '../../core/contract.mjs';
import { atomicReplaceDir, copyDir, resolveHostHome, safeRemove } from '../../core/lib/fs-atomic.mjs';
import { auditNativeOnDemandSkills } from '../../core/prose-audit.mjs';
import { auditUpstreamSkills, installUpstreamSkills } from '../upstream-skills.mjs';
import {
  auditClaudeHooks,
  installClaudeHooks,
  resolveHooksSettingsPath,
  uninstallClaudeHooks,
} from './claude-hooks.mjs';
import { hasCommandOnPath } from './env-probe.mjs';

const SKILL_NAME = 'sdd';
const LEGACY_SKILL_NAME = 'sdd-forge';
const CORE_SCRIPT_FILES = Object.freeze([
  'change-packet.mjs',
  'contract.mjs',
  'doc-contract.mjs',
  'hook-cli.mjs',
  'prose-audit.mjs',
  'review-scope.mjs',
  'stop-gate.mjs',
]);

const REFERENCE_MAPPINGS = Object.freeze([
  ['shared/skills/review-router/SKILL.md', 'references/review-router.md'],
  ['shared/agents/standards-reviewer.md', 'references/standards-reviewer.md'],
  ['shared/agents/spec-reviewer.md', 'references/spec-reviewer.md'],
]);

const RELATIVE_MJS_IMPORT_RE = /(from\s+['"]\.{1,2}\/[^'"]+)\.mjs(['"])/g;
const DYNAMIC_MJS_IMPORT_RE = /(import\(\s*['"]\.{1,2}\/[^'"]+)\.mjs(['"]\s*\))/g;

function rewriteMjsToJs(source) {
  return source
    .replace(RELATIVE_MJS_IMPORT_RE, '$1.js$2')
    .replace(DYNAMIC_MJS_IMPORT_RE, '$1.js$2');
}

function copyMjsFileAsJs(srcFile, destFile) {
  const raw = fs.readFileSync(srcFile, 'utf8');
  fs.mkdirSync(path.dirname(destFile), { recursive: true });
  fs.writeFileSync(destFile, rewriteMjsToJs(raw), 'utf8');
}

function collectMjsFiles(dir, rootDir = dir) {
  if (!fs.existsSync(dir)) return [];
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...collectMjsFiles(full, rootDir));
    } else if (entry.isFile() && entry.name.endsWith('.mjs')) {
      found.push(path.relative(rootDir, full).replace(/\\/g, '/'));
    }
  }
  return found.sort();
}

function installNativeOnDemandSkills(repoRoot, skillsRoot, { renameSync = fs.renameSync, rmSync = fs.rmSync } = {}) {
  const installed = [];
  for (const skill of NATIVE_ON_DEMAND_SKILLS) {
    const srcDir = path.join(repoRoot, 'shared', 'skills', skill);
    if (!fs.existsSync(path.join(srcDir, 'SKILL.md'))) continue;
    const destDir = path.join(skillsRoot, skill);
    atomicReplaceDir(
      destDir,
      (tmpDir) => {
        copyDir(srcDir, tmpDir);
      },
      { renameSync, rmSync }
    );
    installed.push(skill);
  }
  return installed;
}

function assembleSkillBundle(repoRoot, destDir) {
  fs.mkdirSync(destDir, { recursive: true });

  // 1. Single unified user-facing entry SKILL.md (/sdd)
  const routerSkillRaw = fs.readFileSync(
    path.join(repoRoot, 'shared', 'skills', 'sdd', 'SKILL.md'),
    'utf8'
  );
  fs.writeFileSync(
    path.join(destDir, 'SKILL.md'),
    routerSkillRaw.replace(/\.\/core\/review-scope\.mjs/g, 'scripts/review-scope.js'),
    'utf8'
  );

  // 2. Deterministic core scripts converted to .js + ESM package.json
  // (works identically across Node >= 20 hosts and satisfies strict MIME upload checks).
  const scriptsDir = path.join(destDir, 'scripts');
  fs.mkdirSync(scriptsDir, { recursive: true });
  fs.writeFileSync(
    path.join(scriptsDir, 'package.json'),
    `${JSON.stringify({ type: 'module' }, null, 2)}\n`,
    'utf8'
  );

  for (const file of CORE_SCRIPT_FILES) {
    const outName = file.replace(/\.mjs$/, '.js');
    copyMjsFileAsJs(path.join(repoRoot, 'core', file), path.join(scriptsDir, outName));
  }

  const coreLibDir = path.join(repoRoot, 'core', 'lib');
  for (const entry of fs.readdirSync(coreLibDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.mjs')) continue;
    const outName = entry.name.replace(/\.mjs$/, '.js');
    copyMjsFileAsJs(path.join(coreLibDir, entry.name), path.join(scriptsDir, 'lib', outName));
  }

  // 3. Review router & read-only reviewer references
  for (const [srcRel, destRel] of REFERENCE_MAPPINGS) {
    const destPath = path.join(destDir, destRel);
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.copyFileSync(path.join(repoRoot, srcRel), destPath);
  }

  // 4. Static engineering doc templates
  copyDir(path.join(repoRoot, 'shared', 'templates'), path.join(destDir, 'assets', 'templates'));

  return destDir;
}

export function createSkillHostAdapter({
  name,
  cliBin,
  envSkillsDir,
  envHomeDir,
  candidateRelConfigDirs,
  candidateRelSkillsDirs,
  defaultRelConfigDir,
  defaultRelSkillsDir,
  disallowMjs = false,
  preserveCodexMetadata = false,
  supportsClaudeHooks = false,
  transformSkillDir,
}) {
  const configDirs = Array.isArray(candidateRelConfigDirs) && candidateRelConfigDirs.length > 0
    ? candidateRelConfigDirs
    : Array.isArray(defaultRelConfigDir)
      ? [defaultRelConfigDir]
      : [];
  const skillsDirs = Array.isArray(candidateRelSkillsDirs) && candidateRelSkillsDirs.length > 0
    ? candidateRelSkillsDirs
    : [defaultRelSkillsDir];

  function resolveSkillsRoot(env = process.env) {
    if (envSkillsDir && env?.[envSkillsDir]) return env[envSkillsDir];
    if (envHomeDir && env?.[envHomeDir]) return path.join(env[envHomeDir], 'skills');
    const home = resolveHostHome(env) || os.homedir();
    if (skillsDirs.length > 1) {
      for (const relSkills of skillsDirs) {
        const candidate = path.join(home, ...relSkills);
        if (fs.existsSync(candidate)) return candidate;
      }
      for (let i = 0; i < configDirs.length; i += 1) {
        if (fs.existsSync(path.join(home, ...configDirs[i]))) {
          return path.join(home, ...(skillsDirs[i] || defaultRelSkillsDir));
        }
      }
    }
    return path.join(home, ...defaultRelSkillsDir);
  }

  function resolveConfigDir(env = process.env) {
    if (envHomeDir && env?.[envHomeDir]) return env[envHomeDir];
    if (envSkillsDir && env?.[envSkillsDir]) return path.dirname(env[envSkillsDir]);
    const home = resolveHostHome(env) || os.homedir();
    if (configDirs.length > 1) {
      for (const relConfig of configDirs) {
        const candidate = path.join(home, ...relConfig);
        if (fs.existsSync(candidate)) return candidate;
      }
    }
    if (Array.isArray(defaultRelConfigDir) && defaultRelConfigDir.length > 0) {
      return path.join(home, ...defaultRelConfigDir);
    }
    return path.dirname(resolveSkillsRoot(env));
  }

  function resolveSkillDir(env = process.env) {
    return path.join(resolveSkillsRoot(env), SKILL_NAME);
  }

  function detect(env = process.env, { platform = process.platform } = {}) {
    if ((envSkillsDir && env?.[envSkillsDir]) || (envHomeDir && env?.[envHomeDir])) {
      return { host: name, detected: true, reason: 'env-configured' };
    }
    const home = resolveHostHome(env);
    if (home && skillsDirs.some((rel) => fs.existsSync(path.join(home, ...rel)))) {
      return { host: name, detected: true, reason: 'skills-dir' };
    }
    if (home && configDirs.some((rel) => fs.existsSync(path.join(home, ...rel)))) {
      return { host: name, detected: true, reason: 'config-dir' };
    }
    if (cliBin && hasCommandOnPath(cliBin, env, platform)) {
      return { host: name, detected: true, reason: 'cli-on-path' };
    }
    return { host: name, detected: false, reason: null };
  }

  function install(
    repoRoot,
    {
      withPlanning = false,
      withExtras = false,
      withDeepModules = false,
      offline = false,
      strictUpstream = false,
      dryRun = false,
      env = process.env,
      spawn,
      upstreamSourceDir,
      upstreamRef,
      skipUpstream = false,
      renameSync = fs.renameSync,
      rmSync = fs.rmSync,
    } = {}
  ) {
    const skillsRoot = resolveSkillsRoot(env);
    const targetDir = resolveSkillDir(env);
    const hooksSettingsPath = supportsClaudeHooks
      ? resolveHooksSettingsPath(resolveConfigDir(env))
      : null;
    if (dryRun) {
      const upstreamSkills = skipUpstream
        ? []
        : installUpstreamSkills({
            transport: 'git',
            skillsRoot,
            withPlanning,
            withExtras,
            withDeepModules,
            dryRun: true,
          }).expected;
      return {
        host: name,
        targetDir,
        skillsRoot,
        nativeOnDemandSkills: [...NATIVE_ON_DEMAND_SKILLS],
        upstreamSkills,
        ...(hooksSettingsPath ? { hooksSettingsPath } : {}),
        dryRun: true,
      };
    }

    atomicReplaceDir(
      targetDir,
      (tmpDir) => {
        assembleSkillBundle(repoRoot, tmpDir);
      },
      { renameSync, rmSync }
    );

    safeRemove(path.join(skillsRoot, LEGACY_SKILL_NAME));

    const installedNativeSkills = installNativeOnDemandSkills(repoRoot, skillsRoot, {
      renameSync,
      rmSync,
    });

    const hooksRes = hooksSettingsPath
      ? installClaudeHooks({ settingsPath: hooksSettingsPath, skillDir: targetDir })
      : null;

    const upstreamRes = skipUpstream
      ? null
      : installUpstreamSkills({
          transport: 'git',
          skillsRoot,
          withPlanning,
          withExtras,
          withDeepModules,
          offline,
          fallbackOnError: !strictUpstream,
          upstreamSourceDir,
          upstreamRef,
          preserveCodexMetadata,
          ...(typeof transformSkillDir === 'function' ? { transformSkillDir } : {}),
          env,
          spawn,
          renameSync,
          rmSync,
        });

    return {
      host: name,
      targetDir,
      skillsRoot,
      installed: true,
      skillName: SKILL_NAME,
      nativeOnDemandSkills: installedNativeSkills,
      upstreamSkills: upstreamRes ? upstreamRes.installed : [],
      ...(hooksRes ? { hooks: hooksRes } : {}),
      ...(upstreamRes?.fallback === 'offline'
        ? {
            upstreamFallback: {
              from: upstreamRes.fallbackFrom,
              reason: upstreamRes.fallbackReason,
              ...(upstreamRes.skippedOptional ? { skippedOptional: upstreamRes.skippedOptional } : {}),
            },
          }
        : {}),
    };
  }

  function uninstall({ dryRun = false, env = process.env } = {}) {
    const skillsRoot = resolveSkillsRoot(env);
    const targetDir = resolveSkillDir(env);
    const legacyDir = path.join(skillsRoot, LEGACY_SKILL_NAME);
    const hooksSettingsPath = supportsClaudeHooks
      ? resolveHooksSettingsPath(resolveConfigDir(env))
      : null;
    const existed = fs.existsSync(targetDir) || fs.existsSync(legacyDir);
    if (dryRun) {
      return {
        host: name,
        targetDir,
        skillsRoot,
        ...(hooksSettingsPath ? { hooksSettingsPath } : {}),
        wasInstalled: existed,
        dryRun: true,
      };
    }
    safeRemove(targetDir);
    safeRemove(legacyDir);
    for (const skill of NATIVE_ON_DEMAND_SKILLS) {
      safeRemove(path.join(skillsRoot, skill));
    }
    const hooksRes = hooksSettingsPath
      ? uninstallClaudeHooks({ settingsPath: hooksSettingsPath })
      : null;
    return {
      host: name,
      targetDir,
      skillsRoot,
      wasInstalled: existed || Boolean(hooksRes?.changed),
      ...(hooksRes ? { hooks: hooksRes } : {}),
      uninstalled: true,
    };
  }

  function doctor(env = process.env, opts = {}) {
    const fix = Boolean(opts?.fix);
    const skillsRoot = resolveSkillsRoot(env);
    const targetDir = resolveSkillDir(env);
    const requiredFiles = [
      'SKILL.md',
      'scripts/package.json',
      ...CORE_SCRIPT_FILES.map((f) => `scripts/${f.replace(/\.mjs$/, '.js')}`),
      ...REFERENCE_MAPPINGS.map(([, destRel]) => destRel),
      ...TEMPLATE_DOCS.map((doc) => `assets/templates/${doc}`),
    ];

    let missingFiles = requiredFiles.filter((rel) => !fs.existsSync(path.join(targetDir, rel)));
    let disallowedMjsFiles = disallowMjs ? collectMjsFiles(targetDir) : [];
    const fixed = [];

    if (fix && opts?.repoRoot && (missingFiles.length > 0 || disallowedMjsFiles.length > 0)) {
      atomicReplaceDir(targetDir, (tmpDir) => {
        assembleSkillBundle(opts.repoRoot, tmpDir);
      });
      fixed.push({ target: SKILL_NAME, status: 'rebuilt' });
      missingFiles = requiredFiles.filter((rel) => !fs.existsSync(path.join(targetDir, rel)));
      disallowedMjsFiles = disallowMjs ? collectMjsFiles(targetDir) : [];
    }

    let nativeAudit = auditNativeOnDemandSkills(skillsRoot, NATIVE_ON_DEMAND_SKILLS, {
      required: true,
    });
    if (fix && opts?.repoRoot && !nativeAudit.healthy) {
      installNativeOnDemandSkills(opts.repoRoot, skillsRoot);
      fixed.push({ target: 'native-on-demand-skills', status: 'rebuilt' });
      nativeAudit = auditNativeOnDemandSkills(skillsRoot, NATIVE_ON_DEMAND_SKILLS, {
        required: true,
      });
    }

    const upstreamAudit = auditUpstreamSkills({
      env,
      fix,
      checkCodexMetadata: preserveCodexMetadata,
      getCandidates: (skill) => [path.join(skillsRoot, skill, 'SKILL.md')],
      ...(disallowMjs
        ? {
            validateSkill: ({ skill, skillDir }) =>
              collectMjsFiles(skillDir).length > 0 ? { skill, status: 'disallowed-mjs' } : null,
          }
        : {}),
    });
    if (fix && Array.isArray(upstreamAudit.fixed)) {
      fixed.push(...upstreamAudit.fixed);
    }

    const legacyDir = path.join(skillsRoot, LEGACY_SKILL_NAME);
    if (fix && fs.existsSync(legacyDir)) {
      safeRemove(legacyDir);
      fixed.push({ target: LEGACY_SKILL_NAME, status: 'removed-legacy' });
    }

    let hooksAudit = null;
    if (supportsClaudeHooks) {
      const settingsPath = resolveHooksSettingsPath(resolveConfigDir(env));
      hooksAudit = auditClaudeHooks({ settingsPath, skillDir: targetDir });
      if (fix && !hooksAudit.healthy) {
        const repairRes = installClaudeHooks({ settingsPath, skillDir: targetDir });
        if (repairRes.installed) {
          fixed.push({ target: 'claude-hooks', status: 'repaired' });
          hooksAudit = auditClaudeHooks({ settingsPath, skillDir: targetDir });
        }
      }
    }

    const skillInstalled = missingFiles.length === 0 && disallowedMjsFiles.length === 0;
    const nativeSkillsHealthy = nativeAudit.healthy;
    const upstreamSkillsInstalled = upstreamAudit.healthy;
    const hooksHealthy = hooksAudit ? hooksAudit.healthy : true;

    return {
      host: name,
      skillInstalled,
      nativeSkillsHealthy,
      upstreamSkillsInstalled,
      ...(hooksAudit ? { hooksHealthy } : {}),
      healthy: skillInstalled && nativeSkillsHealthy && upstreamSkillsInstalled && hooksHealthy,
      skillDir: targetDir,
      skillsRoot,
      missingFiles,
      disallowedMjsFiles,
      nativeSkillIssues: nativeAudit.issues,
      upstreamSkillIssues: upstreamAudit.issues,
      ...(hooksAudit ? { hooksSettingsPath: hooksAudit.settingsPath, hookIssues: hooksAudit.issues } : {}),
      ...(fix ? { fixed } : {}),
    };
  }

  return {
    name,
    detect,
    install,
    uninstall,
    doctor,
  };
}
