// Deterministic Spec-to-Sensor audit for active .scratch/<name>/ change packets:
// enforces readiness gates (no REPLACE_ME placeholders, Out-of-Scope, FR-xxx IDs, verify command)
// and tracks FR-xxx traceability against tasks.md. Zero external dependencies.

import fs from 'node:fs';
import path from 'node:path';
import { RESERVED_SCRATCH_DIRS, stripWrappingQuotes } from './lib/doc-pointers.mjs';
import { getFrontmatterField } from './lib/frontmatter.mjs';

const PLACEHOLDER_RE = /\bREPLACE_ME\b/;
const FR_ID_RE = /\bFR-\d+\b/g;
const OUT_OF_SCOPE_RE = /(?:Out-of-Scope|非目标)/i;
const VERIFY_LINE_RE = /(?:验收验证命令|回归测试命令|最小复现命令|verify\s*command)[^\n`]*`([^`\r\n]+)`/i;

function extractUniqueMatches(text, regex) {
  const found = new Set();
  const re = new RegExp(regex.source, regex.flags);
  let match;
  while ((match = re.exec(text)) !== null) {
    found.add(match[0]);
  }
  return [...found].sort();
}

function extractVerifyCommand(raw) {
  const fmVerify = stripWrappingQuotes(getFrontmatterField(raw, 'verify'));
  if (fmVerify) return fmVerify;
  const match = VERIFY_LINE_RE.exec(raw);
  return match ? match[1].trim() : '';
}

function auditSingleSpec(repoRoot, name, specAbs, tasksAbs) {
  const raw = fs.readFileSync(specAbs, 'utf8');
  const specRel = path.relative(repoRoot, specAbs).replace(/\\/g, '/');
  const isBugfix = /^\s*(?:---[\s\S]*?---\s*)?#\s*Bugfix Spec:/m.test(raw);
  const violations = [];
  const warnings = [];

  if (PLACEHOLDER_RE.test(raw)) {
    violations.push({
      code: 'placeholder-remaining',
      change: name,
      file: specRel,
      message: `${specRel} still contains unresolved REPLACE_ME placeholder(s)`,
    });
  }

  const frIds = extractUniqueMatches(raw, FR_ID_RE);
  const specTarget = stripWrappingQuotes(getFrontmatterField(raw, 'spec_target'));
  const skipSpecs = /^true$/i.test(stripWrappingQuotes(getFrontmatterField(raw, 'skip_specs')));

  if (skipSpecs && (specTarget || frIds.length > 0)) {
    violations.push({
      code: 'skip-specs-conflict',
      change: name,
      file: specRel,
      message: `${specRel} declares skip_specs: true but also specifies spec_target or FR-xxx requirements`,
    });
  }

  if (!isBugfix) {
    if (!OUT_OF_SCOPE_RE.test(raw)) {
      violations.push({
        code: 'missing-out-of-scope',
        change: name,
        file: specRel,
        message: `${specRel} must declare an explicit Out-of-Scope / 非目标 section`,
      });
    }
    if (!skipSpecs && frIds.length === 0) {
      violations.push({
        code: 'missing-requirements',
        change: name,
        file: specRel,
        message: `${specRel} must define at least one traceable requirement ID (e.g. FR-001) or declare skip_specs: true`,
      });
    }
  }

  const verifyCommand = extractVerifyCommand(raw);
  if (!verifyCommand || PLACEHOLDER_RE.test(verifyCommand)) {
    violations.push({
      code: 'missing-verify-command',
      change: name,
      file: specRel,
      message: `${specRel} must declare an executable verification/repro command`,
    });
  }

  const untrackedFrs = [];
  if (frIds.length > 0 && fs.existsSync(tasksAbs)) {
    const tasksRaw = fs.readFileSync(tasksAbs, 'utf8');
    for (const id of frIds) {
      if (!tasksRaw.includes(id)) {
        untrackedFrs.push(id);
      }
    }
    if (untrackedFrs.length > 0) {
      warnings.push({
        code: 'untracked-fr-in-tasks',
        change: name,
        file: path.relative(repoRoot, tasksAbs).replace(/\\/g, '/'),
        frIds: untrackedFrs,
        message: `${name}/tasks.md is missing traceability links for: ${untrackedFrs.join(', ')}`,
      });
    }
  }

  return {
    name,
    kind: isBugfix ? 'bugfix' : 'feature',
    file: specRel,
    specTarget: specTarget || null,
    skipSpecs,
    frIds,
    verifyCommand: verifyCommand && !PLACEHOLDER_RE.test(verifyCommand) ? verifyCommand : null,
    untrackedFrs,
    violations,
    warnings,
  };
}

/**
 * Audit all active change packet specs under .scratch/<name>/spec.md.
 */
export function auditActiveSpecs(repoRoot) {
  const scratchDir = path.join(repoRoot, '.scratch');
  if (!fs.existsSync(scratchDir)) {
    return { ok: true, activeCount: 0, specs: [], violations: [], warnings: [] };
  }

  let entries;
  try {
    if (!fs.statSync(scratchDir).isDirectory()) {
      return { ok: true, activeCount: 0, specs: [], violations: [], warnings: [] };
    }
    entries = fs.readdirSync(scratchDir, { withFileTypes: true });
  } catch {
    return { ok: true, activeCount: 0, specs: [], violations: [], warnings: [] };
  }

  const specs = [];
  const violations = [];
  const warnings = [];

  for (const entry of entries) {
    if (!entry.isDirectory() || RESERVED_SCRATCH_DIRS.has(entry.name)) continue;
    const changeDir = path.join(scratchDir, entry.name);
    const specAbs = path.join(changeDir, 'spec.md');
    if (!fs.existsSync(specAbs)) continue;
    try {
      if (!fs.statSync(specAbs).isFile()) continue;
    } catch {
      continue;
    }
    const tasksAbs = path.join(changeDir, 'tasks.md');
    const report = auditSingleSpec(repoRoot, entry.name, specAbs, tasksAbs);
    specs.push(report);
    violations.push(...report.violations);
    warnings.push(...report.warnings);
  }

  specs.sort((a, b) => a.name.localeCompare(b.name));
  return {
    ok: violations.length === 0,
    activeCount: specs.length,
    specs,
    violations,
    warnings,
  };
}
