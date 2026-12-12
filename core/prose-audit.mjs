// Deterministic ADR-0006 prose budget, native on-demand skill guard, and doc-pointer anti-drift audit.
// Pure ESM, zero external dependencies.

import fs from 'node:fs';
import path from 'node:path';
import { NATIVE_ON_DEMAND_SKILLS, PROSE_BUDGET } from './contract.mjs';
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
const BACKTICK_RE = /`([^`\r\n]+)`/g;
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

function extractRepoPointers(raw, { skipDistributedTemplates = false } = {}) {
  const pointers = new Set();
  BACKTICK_RE.lastIndex = 0;
  let match;
  while ((match = BACKTICK_RE.exec(raw)) !== null) {
    const token = match[1].trim();
    if (!token) continue;
    if (/[\s*<>{}$|:#]/.test(token) || token.includes('...') || token.includes('://')) continue;
    if (token.startsWith('/') || token.startsWith('-') || token.startsWith('.scratch')) continue;

    const normalized = token.replace(/^\.\//, '').replace(/\/+$/, '');
    if (!normalized) continue;
    if (skipDistributedTemplates && DISTRIBUTED_TEMPLATE_POINTERS.has(normalized)) continue;

    const isRepoPath = REPO_PREFIX_RE.test(`${normalized}/`) && normalized.includes('/');
    if (isRepoPath || KNOWN_ROOT_FILES.has(normalized)) {
      pointers.add(normalized);
    }
  }
  return [...pointers];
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
export function auditProseBudget(repoRoot, { mode, budget = PROSE_BUDGET } = {}) {
  const effectiveMode =
    mode ||
    (fs.existsSync(path.join(repoRoot, 'shared', 'rules', 'AGENTS.md')) ? 'repo' : 'workspace');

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

    if (lines > budget.agentsMaxLines) {
      violations.push({
        code: 'agents-max-lines',
        file: rel,
        actual: lines,
        limit: budget.agentsMaxLines,
        message: `${rel} has ${lines} lines (budget: <= ${budget.agentsMaxLines})`,
      });
    }
    if (bytes > budget.agentsMaxBytes) {
      violations.push({
        code: 'agents-max-bytes',
        file: rel,
        actual: bytes,
        limit: budget.agentsMaxBytes,
        message: `${rel} is ${bytes} bytes (budget: <= ${budget.agentsMaxBytes})`,
      });
    }
    if (rules > budget.maxStandingRules) {
      violations.push({
        code: 'max-standing-rules',
        file: rel,
        actual: rules,
        limit: budget.maxStandingRules,
        message: `${rel} has ${rules} standing rule items (budget: <= ${budget.maxStandingRules})`,
      });
    }
    return raw;
  };

  const checkPointers = (rel, raw, opts) => {
    for (const target of extractRepoPointers(raw, opts)) {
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
  }

  const glossaryRel = 'GLOSSARY.md';
  const glossaryAbs = path.join(repoRoot, glossaryRel);
  if (fs.existsSync(glossaryAbs)) {
    const raw = fs.readFileSync(glossaryAbs, 'utf8');
    const lines = countLines(raw);
    const bytes = Buffer.byteLength(raw, 'utf8');
    metrics[glossaryRel] = { lines, bytes };

    if (lines > budget.glossaryMaxLines) {
      violations.push({
        code: 'glossary-max-lines',
        file: glossaryRel,
        actual: lines,
        limit: budget.glossaryMaxLines,
        message: `${glossaryRel} has ${lines} lines (budget: <= ${budget.glossaryMaxLines})`,
      });
    }
    if (bytes > budget.glossaryMaxBytes) {
      violations.push({
        code: 'glossary-max-bytes',
        file: glossaryRel,
        actual: bytes,
        limit: budget.glossaryMaxBytes,
        message: `${glossaryRel} is ${bytes} bytes (budget: <= ${budget.glossaryMaxBytes})`,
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
