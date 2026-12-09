// Gemini Skills host adapter: deterministic sdd-forge skill bundle assembly (.mjs -> .js ESM conversion),
// upstream CORE_SKILLS installation (from mattpocock/skills), atomic install into GEMINI_SKILLS_DIR
// (default ~/.gemini/skills), and doctor diagnostics.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AUTO_INVOKE_SKILLS, CORE_SKILLS, TEMPLATE_DOCS, UPSTREAM_REPO } from '../../core/contract.mjs';
import { hasFrontmatterKey, removeFrontmatterKey } from '../../core/lib/frontmatter.mjs';
import { atomicReplaceDir, safeRemove } from '../../core/lib/fs-atomic.mjs';
import { resolveHostHome } from '../../core/lib/host-paths.mjs';
import { createCommandRunner } from '../lib/command-runner.mjs';
import { copyDir } from '../lib/staging.mjs';

const SKILL_NAME = 'sdd-forge';
const UPSTREAM_CLONE_TIMEOUT_MS = 120_000;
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

export function resolveGeminiSkillsRoot(env = process.env) {
  return env?.GEMINI_SKILLS_DIR || path.join(resolveHostHome(env) || os.homedir(), '.gemini', 'skills');
}

export function resolveGeminiSkillDir(env = process.env) {
  return path.join(resolveGeminiSkillsRoot(env), SKILL_NAME);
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

export function assembleGeminiSkillBundle(repoRoot, destDir) {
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
        fs.writeFileSync(destPath, removeFrontmatterKey(raw, 'disable-model-invocation').content, 'utf8');
      } else {
        fs.copyFileSync(srcPath, destPath);
      }
    }
  }
}

export function installGeminiUpstreamSkills(
  skillsRoot,
  { upstreamSourceDir, env = process.env, spawn, renameSync = fs.renameSync, rmSync = fs.rmSync } = {}
) {
  let cloneTmpDir = null;
  let sourceRepoDir = upstreamSourceDir;

  if (!sourceRepoDir) {
    cloneTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-forge-gemini-upstream-'));
    const run = createCommandRunner({ spawn });
    const repoUrl = `https://github.com/${UPSTREAM_REPO}.git`;
    const r = run('git', ['clone', '--depth', '1', repoUrl, cloneTmpDir], {
      env,
      timeoutMs: UPSTREAM_CLONE_TIMEOUT_MS,
    });
    if (!r.ok) {
      safeRemove(cloneTmpDir);
      throw new Error(`Failed to clone upstream skills from ${UPSTREAM_REPO} (${r.summary})`);
    }
    sourceRepoDir = cloneTmpDir;
  }

  const installed = [];
  try {
    const grillingDir = findUpstreamSkillDir(sourceRepoDir, 'grilling');
    const domainModelingDir = findUpstreamSkillDir(sourceRepoDir, 'domain-modeling');

    for (const skill of CORE_SKILLS) {
      const srcDir = findUpstreamSkillDir(sourceRepoDir, skill);
      if (!srcDir) {
        throw new Error(`Upstream skill "${skill}" not found in ${sourceRepoDir}`);
      }
      const destDir = path.join(skillsRoot, skill);
      const stripDisableAutoInvoke = AUTO_INVOKE_SKILLS.includes(skill);

      atomicReplaceDir(
        destDir,
        (tmpDir) => {
          copyUpstreamSkillDir(srcDir, tmpDir, { stripDisableAutoInvoke });
          if (skill === 'grill-with-docs' && grillingDir && domainModelingDir) {
            const refsDir = path.join(tmpDir, 'references');
            fs.mkdirSync(refsDir, { recursive: true });
            fs.copyFileSync(path.join(grillingDir, 'SKILL.md'), path.join(refsDir, 'grilling.md'));
            fs.copyFileSync(
              path.join(domainModelingDir, 'SKILL.md'),
              path.join(refsDir, 'domain-modeling.md')
            );
            fs.writeFileSync(path.join(tmpDir, 'SKILL.md'), GRILL_WITH_DOCS_SELF_CONTAINED_SKILL, 'utf8');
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

export function installGeminiHost(
  repoRoot,
  {
    dryRun = false,
    env = process.env,
    spawn,
    upstreamSourceDir,
    skipUpstream = false,
    renameSync = fs.renameSync,
    rmSync = fs.rmSync,
  } = {}
) {
  const skillsRoot = resolveGeminiSkillsRoot(env);
  const targetDir = resolveGeminiSkillDir(env);
  if (dryRun) {
    return {
      host: 'gemini',
      targetDir,
      skillsRoot,
      upstreamSkills: skipUpstream ? [] : [...CORE_SKILLS],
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
    : installGeminiUpstreamSkills(skillsRoot, {
        upstreamSourceDir,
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

export function doctorGeminiHost(env = process.env) {
  const skillsRoot = resolveGeminiSkillsRoot(env);
  const targetDir = resolveGeminiSkillDir(env);
  const requiredFiles = [
    'SKILL.md',
    'scripts/package.json',
    ...CORE_SCRIPT_FILES.map((f) => `scripts/${f.replace(/\.mjs$/, '.js')}`),
    ...REFERENCE_MAPPINGS.map(([, destRel]) => destRel),
    ...TEMPLATE_DOCS.map((doc) => `assets/templates/${doc}`),
  ];

  const missingFiles = requiredFiles.filter((rel) => !fs.existsSync(path.join(targetDir, rel)));
  const disallowedMjsFiles = collectMjsFiles(targetDir);

  const upstreamSkillIssues = [];
  for (const skill of CORE_SKILLS) {
    const skillDir = path.join(skillsRoot, skill);
    const skillFile = path.join(skillDir, 'SKILL.md');
    if (!fs.existsSync(skillFile)) {
      upstreamSkillIssues.push({ skill, status: 'missing' });
      continue;
    }
    if (collectMjsFiles(skillDir).length > 0) {
      upstreamSkillIssues.push({ skill, status: 'disallowed-mjs' });
      continue;
    }
    if (AUTO_INVOKE_SKILLS.includes(skill)) {
      const content = fs.readFileSync(skillFile, 'utf8');
      if (hasFrontmatterKey(content, 'disable-model-invocation')) {
        upstreamSkillIssues.push({ skill, status: 'unpatched' });
      }
    }
  }

  const skillInstalled = missingFiles.length === 0 && disallowedMjsFiles.length === 0;
  const upstreamSkillsInstalled = upstreamSkillIssues.length === 0;

  return {
    host: 'gemini',
    skillInstalled,
    upstreamSkillsInstalled,
    healthy: skillInstalled && upstreamSkillsInstalled,
    skillDir: targetDir,
    skillsRoot,
    missingFiles,
    disallowedMjsFiles,
    upstreamSkillIssues,
  };
}

export const geminiAdapter = {
  name: 'gemini',
  install: installGeminiHost,
  doctor: doctorGeminiHost,
};
