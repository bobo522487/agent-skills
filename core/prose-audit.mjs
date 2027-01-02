// Deterministic ADR-0006 prose budget, native on-demand skill guard, and doc-pointer anti-drift audit.
// Pure ESM, zero external dependencies.

import fs from 'node:fs';
import path from 'node:path';
import { NATIVE_ON_DEMAND_SKILLS, PROSE_BUDGET, WORKSPACE_PROSE_BUDGET } from './contract.mjs';
import { extractRepoPointers } from './lib/doc-pointers.mjs';
import { getFrontmatterField } from './lib/frontmatter.mjs';

const REPO_PREFIX_RE = /^(?:core|cli|adapters|shared|scripts|tests|docs|locale)\//;
const KNOWN_ROOT_FILES = new Set([
  'GLOSSARY.md',
  'package.json',
  '.sdd-forge.json',
  'README.md',
  'cordis.patch.yml',
  'LICENSE',
]);
const DISTRIBUTED_TEMPLATE_POINTERS = new Set([
  'docs/constitution.md',
  'docs/architecture.md',
  'docs/coding-standards.md',
  'docs/adr',
  'GLOSSARY.md',
  'AGENTS.md',
  'CLAUDE.md',
]);
const RULE_LINE_RE = /^\s*(?:[-*]|\d+\.)\s+/;

function countLines(raw) {
  if (!raw) return 0;
  return raw.replace(/\r?\n$/, '').split(/\r?\n/).length;
}

function countStandingRules(raw) {
  let count = 0;
  for (const line of raw.split(/\r?\n/)) {
    if (RULE_LINE_RE.test(line)) count += 1;
  }
  return count;
}

/**
 * Verify that installed/repo native on-demand skills exist (when required) and preserve
 * `disable-model-invocation: true` so they never leak into standing context.
 */
export function auditNativeOnDemandSkills(
  skillsRoot,
  skillNames = NATIVE_ON_DEMAND_SKILLS,
  { required = true } = {}
) {
  const issues = [];
  for (const skill of skillNames) {
    const file = path.join(skillsRoot, skill, 'SKILL.md');
    if (!fs.existsSync(file)) {
      if (required) {
        issues.push({
          skill,
          status: 'missing',
          file,
          message: `Native on-demand skill "${skill}" is missing (${file})`,
        });
      }
      continue;
    }
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const flag = getFrontmatterField(raw, 'disable-model-invocation');
      if (flag !== 'true') {
        issues.push({
          skill,
          status: 'missing-disable-model-invocation',
          file,
          message: `Native on-demand skill "${skill}" must declare disable-model-invocation: true`,
        });
      }
    } catch (err) {
      issues.push({
        skill,
        status: 'unreadable',
        file,
        error: err?.message || 'read failed',
        message: `Native on-demand skill "${skill}" could not be read: ${err?.message || 'read failed'}`,
      });
    }
  }
  return {
    healthy: issues.length === 0,
    issues,
  };
}

/**
 * Audit ADR-0006 standing prose budgets, native on-demand skill guards, and repo pointer integrity.
 */
function readWorkspaceProseConfig(repoRoot) {
  const cfgPath = path.join(repoRoot, '.sdd-forge.json');
  if (!fs.existsSync(cfgPath)) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    return parsed?.proseBudget;
  } catch {
    return undefined;
  }
}

export function auditProseBudget(repoRoot, { mode, budget } = {}) {
  const effectiveMode =
    mode ||
    (fs.existsSync(path.join(repoRoot, 'shared', 'rules', 'AGENTS.md')) ? 'repo' : 'workspace');

  const configBudget = effectiveMode === 'workspace' ? readWorkspaceProseConfig(repoRoot) : undefined;
  if (configBudget === false && !budget) {
    return {
      ok: true,
      mode: effectiveMode,
      skipped: true,
      violations: [],
      warnings: [],
      metrics: {},
    };
  }

  const baseBudget = effectiveMode === 'repo' ? PROSE_BUDGET : WORKSPACE_PROSE_BUDGET;
  const effectiveBudget = {
    ...baseBudget,
    ...(configBudget && typeof configBudget === 'object' ? configBudget : {}),
    ...(budget && typeof budget === 'object' ? budget : {}),
  };

  const violations = [];
  const warnings = [];
  const metrics = {};

  const checkAgentsFile = (rel) => {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) return null;
    const raw = fs.readFileSync(abs, 'utf8');
    const lines = countLines(raw);
    const bytes = Buffer.byteLength(raw, 'utf8');
    const rules = countStandingRules(raw);
    metrics[rel] = { lines, bytes, rules };

    if (lines > effectiveBudget.agentsMaxLines) {
      violations.push({
        code: 'agents-max-lines',
        file: rel,
        actual: lines,
        limit: effectiveBudget.agentsMaxLines,
        message: `${rel} has ${lines} lines (budget: <= ${effectiveBudget.agentsMaxLines})`,
      });
    }
    if (bytes > effectiveBudget.agentsMaxBytes) {
      violations.push({
        code: 'agents-max-bytes',
        file: rel,
        actual: bytes,
        limit: effectiveBudget.agentsMaxBytes,
        message: `${rel} is ${bytes} bytes (budget: <= ${effectiveBudget.agentsMaxBytes})`,
      });
    }
    if (rules > effectiveBudget.maxStandingRules) {
      violations.push({
        code: 'max-standing-rules',
        file: rel,
        actual: rules,
        limit: effectiveBudget.maxStandingRules,
        message: `${rel} has ${rules} standing rule items (budget: <= ${effectiveBudget.maxStandingRules})`,
      });
    }
    return raw;
  };

  const checkPointers = (rel, raw, { skipDistributedTemplates = false } = {}) => {
    const pointers = extractRepoPointers(raw, {
      prefixRe: REPO_PREFIX_RE,
      knownRootFiles: KNOWN_ROOT_FILES,
      skipSet: skipDistributedTemplates ? DISTRIBUTED_TEMPLATE_POINTERS : null,
    });
    for (const target of pointers) {
      const targetAbs = path.join(repoRoot, target);
      if (!fs.existsSync(targetAbs)) {
        violations.push({
          code: 'broken-pointer',
          file: rel,
          target,
          message: `${rel} references missing path "${target}"`,
        });
      }
    }
  };

  if (effectiveMode === 'repo') {
    const sharedAgents = checkAgentsFile('shared/rules/AGENTS.md');
    if (sharedAgents !== null) {
      checkPointers('shared/rules/AGENTS.md', sharedAgents, { skipDistributedTemplates: true });
    }
  }

  const rootAgents = checkAgentsFile('AGENTS.md');
  if (rootAgents !== null) {
    checkPointers('AGENTS.md', rootAgents, { skipDistributedTemplates: effectiveMode !== 'repo' });

    const shadowCandidates = [
      {
        file: 'CODEBUDDY.md',
        hostLabel: 'CodeBuddy CLI',
      },
      {
        file: 'CLAUDE.md',
        hostLabel: 'Claude Code',
      },
    ];
    for (const { file, hostLabel } of shadowCandidates) {
      const candidateAbs = path.join(repoRoot, file);
      if (!fs.existsSync(candidateAbs)) continue;
      const candidateRaw = fs.readFileSync(candidateAbs, 'utf8');
      const referencesAgents =
        candidateRaw.includes('AGENTS.md') || candidateRaw.includes('<!-- sdd-forge:start -->');
      if (!referencesAgents) {
        warnings.push({
          code: 'host-instruction-shadowing',
          file,
          host: hostLabel,
          message: `检测到 ${file} 与 AGENTS.md 并存且未引用 AGENTS.md：${hostLabel} 可能会遮蔽 AGENTS.md 规则（建议在 ${file} 中引用 @AGENTS.md 或删除冗余文件）`,
        });
      }
    }
  }

  const glossaryRel = 'GLOSSARY.md';
  const glossaryAbs = path.join(repoRoot, glossaryRel);
  if (fs.existsSync(glossaryAbs)) {
    const raw = fs.readFileSync(glossaryAbs, 'utf8');
    const lines = countLines(raw);
    const bytes = Buffer.byteLength(raw, 'utf8');
    metrics[glossaryRel] = { lines, bytes };

    const glossaryTarget = effectiveMode === 'repo' ? violations : warnings;
    if (lines > effectiveBudget.glossaryMaxLines) {
      glossaryTarget.push({
        code: 'glossary-max-lines',
        file: glossaryRel,
        actual: lines,
        limit: effectiveBudget.glossaryMaxLines,
        message: `${glossaryRel} has ${lines} lines (budget: <= ${effectiveBudget.glossaryMaxLines}${effectiveMode === 'workspace' ? '; 可按需拆分 GLOSSARY-MAP.md' : ''})`,
      });
    }
    if (bytes > effectiveBudget.glossaryMaxBytes) {
      glossaryTarget.push({
        code: 'glossary-max-bytes',
        file: glossaryRel,
        actual: bytes,
        limit: effectiveBudget.glossaryMaxBytes,
        message: `${glossaryRel} is ${bytes} bytes (budget: <= ${effectiveBudget.glossaryMaxBytes}${effectiveMode === 'workspace' ? '; 可按需拆分 GLOSSARY-MAP.md' : ''})`,
      });
    }
    checkPointers(glossaryRel, raw, { skipDistributedTemplates: effectiveMode !== 'repo' });
  }

  if (effectiveMode === 'repo') {
    const nativeAudit = auditNativeOnDemandSkills(
      path.join(repoRoot, 'shared', 'skills'),
      NATIVE_ON_DEMAND_SKILLS,
      { required: true }
    );
    for (const issue of nativeAudit.issues) {
      violations.push({
        code: 'native-skill-guard',
        skill: issue.skill,
        status: issue.status,
        file: path.relative(repoRoot, issue.file).replace(/\\/g, '/'),
        message: issue.message,
      });
    }
  }

  return {
    ok: violations.length === 0,
    mode: effectiveMode,
    violations,
    warnings,
    metrics,
  };
}
