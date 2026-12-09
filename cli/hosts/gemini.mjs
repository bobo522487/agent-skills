// Gemini Skills host adapter: host detection, deterministic sdd-forge skill bundle assembly (.mjs -> .js ESM conversion),
// delegation of tiered upstream skill lifecycle to cli/upstream-skills.mjs, uninstall, and doctor diagnostics/fix.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TEMPLATE_DOCS } from '../../core/contract.mjs';
import { atomicReplaceDir, copyDir, resolveHostHome, safeRemove } from '../../core/lib/fs-atomic.mjs';
import { auditUpstreamSkills, installUpstreamSkillsFromGit } from '../upstream-skills.mjs';
import { hasCommandOnPath } from './env-probe.mjs';

const SKILL_NAME = 'sdd-forge';
const CORE_SCRIPT_FILES = Object.freeze([
  'contract.mjs',
  'doc-contract.mjs',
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

const GRILL_WITH_DOCS_SELF_CONTAINED_SKILL = `---
name: grill-with-docs
description: A relentless interview to sharpen a plan or design before coding, while lazily recording resolved terminology in GLOSSARY.md and architectural decisions in docs/adr/.
---
# Grill With Docs

Run an adversarial requirements and design interview before writing code, while keeping domain terminology and architectural decisions persisted in \`GLOSSARY.md\` and \`docs/adr/\`.

## Workflow

1. Read \`docs/architecture.md\` and \`GLOSSARY.md\` (if present) first; verify technical facts directly from the codebase rather than asking the user.
2. Load and follow both bundled references:
   - \`references/grilling.md\` for relentless, one-question-at-a-time interviewing on business boundaries, state transitions, failure states, and trade-offs.
   - \`references/domain-modeling.md\` for lazily recording crystallized terms in \`GLOSSARY.md\` and decisions in \`docs/adr/\`.
3. Do not write implementation code until the user explicitly confirms the resolved design.
`;

function resolveGeminiSkillsRoot(env = process.env) {
  return env?.GEMINI_SKILLS_DIR || path.join(resolveHostHome(env) || os.homedir(), '.gemini', 'skills');
}

function resolveGeminiSkillDir(env = process.env) {
  return path.join(resolveGeminiSkillsRoot(env), SKILL_NAME);
}

function detectGeminiHost(env = process.env, { platform = process.platform } = {}) {
  if (env?.GEMINI_SKILLS_DIR) {
    return { host: 'gemini', detected: true, reason: 'env-configured' };
  }
  const home = resolveHostHome(env);
  if (home && fs.existsSync(path.join(home, '.gemini', 'skills'))) {
    return { host: 'gemini', detected: true, reason: 'skills-dir' };
  }
  if (hasCommandOnPath('gemini', env, platform)) {
    return { host: 'gemini', detected: true, reason: 'cli-on-path' };
  }
  return { host: 'gemini', detected: false, reason: null };
}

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

/** Gemini-only post-copy transform: make grill-with-docs self-contained by bundling grilling + domain-modeling. */
function transformGeminiUpstreamSkill({ skill, tmpDir, findUpstreamSkillDir }) {
  if (skill !== 'grill-with-docs') return;
  const grillingDir = findUpstreamSkillDir('grilling');
  const domainModelingDir = findUpstreamSkillDir('domain-modeling');
  if (!grillingDir || !domainModelingDir) return;

  const refsDir = path.join(tmpDir, 'references');
  fs.mkdirSync(refsDir, { recursive: true });
  fs.copyFileSync(path.join(grillingDir, 'SKILL.md'), path.join(refsDir, 'grilling.md'));
  fs.copyFileSync(
    path.join(domainModelingDir, 'SKILL.md'),
    path.join(refsDir, 'domain-modeling.md')
  );
  fs.writeFileSync(path.join(tmpDir, 'SKILL.md'), GRILL_WITH_DOCS_SELF_CONTAINED_SKILL, 'utf8');
}

function assembleGeminiSkillBundle(repoRoot, destDir) {
  fs.mkdirSync(destDir, { recursive: true });

  // 1. Entry SKILL.md
  fs.copyFileSync(
    path.join(repoRoot, 'adapters', 'gemini', 'SKILL.md'),
    path.join(destDir, 'SKILL.md')
  );

  // 2. Deterministic core scripts converted to .js + ESM package.json
  // (Gemini Skills upload validation rejects .mjs MIME types).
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

function installGeminiHost(
  repoRoot,
  {
    withPlanning = false,
    withExtras = false,
    withDeepModules = false,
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
  const skillsRoot = resolveGeminiSkillsRoot(env);
  const targetDir = resolveGeminiSkillDir(env);
  if (dryRun) {
    const upstreamSkills = skipUpstream
      ? []
      : installUpstreamSkillsFromGit(skillsRoot, {
          withPlanning,
          withExtras,
          withDeepModules,
          dryRun: true,
        });
    return {
      host: 'gemini',
      targetDir,
      skillsRoot,
      upstreamSkills,
      dryRun: true,
    };
  }

  atomicReplaceDir(
    targetDir,
    (tmpDir) => {
      assembleGeminiSkillBundle(repoRoot, tmpDir);
    },
    { renameSync, rmSync }
  );

  const installedUpstreamSkills = skipUpstream
    ? []
    : installUpstreamSkillsFromGit(skillsRoot, {
        withPlanning,
        withExtras,
        withDeepModules,
        upstreamSourceDir,
        upstreamRef,
        transformSkillDir: transformGeminiUpstreamSkill,
        env,
        spawn,
        renameSync,
        rmSync,
      });

  return {
    host: 'gemini',
    targetDir,
    skillsRoot,
    installed: true,
    skillName: SKILL_NAME,
    upstreamSkills: installedUpstreamSkills,
  };
}

function uninstallGeminiHost({ dryRun = false, env = process.env } = {}) {
  const skillsRoot = resolveGeminiSkillsRoot(env);
  const targetDir = resolveGeminiSkillDir(env);
  const existed = fs.existsSync(targetDir);
  if (dryRun) {
    return {
      host: 'gemini',
      targetDir,
      skillsRoot,
      wasInstalled: existed,
      dryRun: true,
    };
  }
  safeRemove(targetDir);
  return {
    host: 'gemini',
    targetDir,
    skillsRoot,
    wasInstalled: existed,
    uninstalled: true,
  };
}

function doctorGeminiHost(env = process.env, opts = {}) {
  const fix = Boolean(opts?.fix);
  const skillsRoot = resolveGeminiSkillsRoot(env);
  const targetDir = resolveGeminiSkillDir(env);
  const requiredFiles = [
    'SKILL.md',
    'scripts/package.json',
    ...CORE_SCRIPT_FILES.map((f) => `scripts/${f.replace(/\.mjs$/, '.js')}`),
    ...REFERENCE_MAPPINGS.map(([, destRel]) => destRel),
    ...TEMPLATE_DOCS.map((doc) => `assets/templates/${doc}`),
  ];

  let missingFiles = requiredFiles.filter((rel) => !fs.existsSync(path.join(targetDir, rel)));
  let disallowedMjsFiles = collectMjsFiles(targetDir);
  const fixed = [];

  if (fix && opts?.repoRoot && (missingFiles.length > 0 || disallowedMjsFiles.length > 0)) {
    atomicReplaceDir(targetDir, (tmpDir) => {
      assembleGeminiSkillBundle(opts.repoRoot, tmpDir);
    });
    fixed.push({ target: SKILL_NAME, status: 'rebuilt' });
    missingFiles = requiredFiles.filter((rel) => !fs.existsSync(path.join(targetDir, rel)));
    disallowedMjsFiles = collectMjsFiles(targetDir);
  }

  const upstreamAudit = auditUpstreamSkills({
    env,
    fix,
    getCandidates: (skill) => [path.join(skillsRoot, skill, 'SKILL.md')],
    validateSkill: ({ skill, skillDir }) =>
      collectMjsFiles(skillDir).length > 0 ? { skill, status: 'disallowed-mjs' } : null,
  });
  if (fix && Array.isArray(upstreamAudit.fixed)) {
    fixed.push(...upstreamAudit.fixed);
  }

  const skillInstalled = missingFiles.length === 0 && disallowedMjsFiles.length === 0;
  const upstreamSkillsInstalled = upstreamAudit.healthy;

  return {
    host: 'gemini',
    skillInstalled,
    upstreamSkillsInstalled,
    healthy: skillInstalled && upstreamSkillsInstalled,
    skillDir: targetDir,
    skillsRoot,
    missingFiles,
    disallowedMjsFiles,
    upstreamSkillIssues: upstreamAudit.issues,
    ...(fix ? { fixed } : {}),
  };
}

export const geminiAdapter = {
  name: 'gemini',
  detect: detectGeminiHost,
  install: installGeminiHost,
  uninstall: uninstallGeminiHost,
  doctor: doctorGeminiHost,
};
