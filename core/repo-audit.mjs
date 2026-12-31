// Zero-token Entropy Garbage Collection (GC) repository audit:
// combines standing prose budget, active spec readiness, stale .scratch packets,
// living engineering docs pointer integrity, and ADR numbering health. Zero external dependencies.

import fs from 'node:fs';
import path from 'node:path';
import { auditProseBudget } from './prose-audit.mjs';
import { auditActiveSpecs } from './spec-audit.mjs';

const DEFAULT_STALE_DAYS = 14;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const RESERVED_SCRATCH_DIRS = new Set(['archive', 'issues']);
const BACKTICK_RE = /`([^`\r\n]+)`/g;
const REPO_POINTER_PREFIX_RE =
  /^(?:apps|packages|src|lib|core|cli|adapters|shared|scripts|tests|docs|locale|\.github)\//;
const ADR_NUMBER_RE = /^(?:ADR-)?(\d{3,4})-/i;

// Scan living engineering docs only (ADRs are historical snapshots and checked for numbering instead).
function collectLivingDocFiles(repoRoot) {
  const files = [];
  const fixedDocs = [
    'docs/constitution.md',
    'docs/architecture.md',
    'docs/coding-standards.md',
  ];
  for (const rel of fixedDocs) {
    const abs = path.join(repoRoot, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      files.push(rel);
    }
  }

  const specsDir = path.join(repoRoot, 'docs', 'specs');
  if (fs.existsSync(specsDir)) {
    try {
      if (fs.statSync(specsDir).isDirectory()) {
        for (const entry of fs.readdirSync(specsDir, { withFileTypes: true })) {
          if (entry.isFile() && entry.name.endsWith('.md')) {
            files.push(`docs/specs/${entry.name}`);
          }
        }
      }
    } catch {
      // ignore unreadable dirs
    }
  }
  return files.sort();
}

function extractDocPointers(raw) {
  const pointers = new Set();
  BACKTICK_RE.lastIndex = 0;
  let match;
  while ((match = BACKTICK_RE.exec(raw)) !== null) {
    const token = match[1].trim();
    if (!token) continue;
    if (/[\s*<>{}$|:#]/.test(token) || token.includes('...') || token.includes('://')) continue;
    if (token.startsWith('/') || token.startsWith('-') || token.startsWith('.scratch')) continue;
    const normalized = token.replace(/^\.\//, '').replace(/\/+$/, '');
    if (!normalized || !normalized.includes('/')) continue;
    if (REPO_POINTER_PREFIX_RE.test(`${normalized}/`)) {
      pointers.add(normalized);
    }
  }
  return [...pointers];
}

function scanDocPointers(repoRoot) {
  const brokenPointers = [];
  const docFiles = collectLivingDocFiles(repoRoot);
  for (const rel of docFiles) {
    const raw = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    for (const target of extractDocPointers(raw)) {
      if (!fs.existsSync(path.join(repoRoot, target))) {
        brokenPointers.push({
          code: 'broken-doc-pointer',
          file: rel,
          target,
          message: `${rel} references missing path "${target}"`,
        });
      }
    }
  }
  return { scannedDocs: docFiles.length, brokenPointers };
}

function scanStaleChanges(repoRoot, staleDays, nowMs) {
  const scratchDir = path.join(repoRoot, '.scratch');
  if (!fs.existsSync(scratchDir)) return [];
  let entries;
  try {
    if (!fs.statSync(scratchDir).isDirectory()) return [];
    entries = fs.readdirSync(scratchDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const thresholdMs = staleDays * MS_PER_DAY;
  const stale = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || RESERVED_SCRATCH_DIRS.has(entry.name)) continue;
    const changeDir = path.join(scratchDir, entry.name);
    const candidates = [path.join(changeDir, 'spec.md'), path.join(changeDir, 'tasks.md')];
    let latestMtime = 0;
    for (const candidate of candidates) {
      try {
        const stat = fs.statSync(candidate);
        if (stat.isFile() && stat.mtimeMs > latestMtime) {
          latestMtime = stat.mtimeMs;
        }
      } catch {
        // absent is fine
      }
    }
    if (latestMtime === 0) continue;
    const ageMs = nowMs - latestMtime;
    if (ageMs >= thresholdMs) {
      const ageDays = Math.floor(ageMs / MS_PER_DAY);
      stale.push({
        code: 'stale-change-packet',
        change: entry.name,
        ageDays,
        staleDays,
        message: `.scratch/${entry.name}/ has been inactive for ${ageDays} day(s) (limit: ${staleDays})`,
      });
    }
  }
  return stale.sort((a, b) => a.change.localeCompare(b.change));
}

function scanAdrNumbering(repoRoot) {
  const adrDir = path.join(repoRoot, 'docs', 'adr');
  if (!fs.existsSync(adrDir)) return { count: 0, issues: [] };
  let entries;
  try {
    if (!fs.statSync(adrDir).isDirectory()) return { count: 0, issues: [] };
    entries = fs.readdirSync(adrDir, { withFileTypes: true });
  } catch {
    return { count: 0, issues: [] };
  }

  const byNumber = new Map();
  let count = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const match = ADR_NUMBER_RE.exec(entry.name);
    if (!match) continue;
    count += 1;
    const num = Number.parseInt(match[1], 10);
    const list = byNumber.get(num) || [];
    list.push(`docs/adr/${entry.name}`);
    byNumber.set(num, list);
  }

  const issues = [];
  for (const [num, files] of byNumber.entries()) {
    if (files.length > 1) {
      issues.push({
        code: 'duplicate-adr-number',
        number: num,
        files: files.sort(),
        message: `Duplicate ADR number ${num}: ${files.sort().join(', ')}`,
      });
    }
  }
  return { count, issues };
}

/**
 * Run a deterministic, zero-token repository health & entropy GC audit.
 */
export function auditRepository(
  repoRoot,
  { staleDays = DEFAULT_STALE_DAYS, now = new Date() } = {}
) {
  const effectiveStaleDays =
    Number.isFinite(staleDays) && staleDays > 0 ? Math.floor(staleDays) : DEFAULT_STALE_DAYS;
  const nowMs = now instanceof Date ? now.getTime() : Number(now) || Date.now();

  const prose = auditProseBudget(repoRoot);
  const spec = auditActiveSpecs(repoRoot);
  const { scannedDocs, brokenPointers } = scanDocPointers(repoRoot);
  const staleChanges = scanStaleChanges(repoRoot, effectiveStaleDays, nowMs);
  const adr = scanAdrNumbering(repoRoot);

  const violations = [
    ...prose.violations,
    ...spec.violations,
    ...brokenPointers,
    ...adr.issues,
  ];
  const warnings = [...spec.warnings, ...staleChanges];

  return {
    ok: violations.length === 0,
    repoRoot,
    scannedDocs,
    adrCount: adr.count,
    activeSpecs: spec.activeCount,
    staleDays: effectiveStaleDays,
    prose,
    spec,
    brokenPointers,
    staleChanges,
    adrIssues: adr.issues,
    violations,
    warnings,
  };
}

export function formatAuditReport(result) {
  const lines = [];
  lines.push(`[SDD Forge Audit] ${result.ok ? 'PASS' : 'FAIL'}`);
  lines.push(
    `  扫描范围：${result.scannedDocs} 份活体文档，${result.adrCount} 份 ADR，${result.activeSpecs} 个活跃变更包`
  );
  lines.push(`  文档预算：${result.prose.ok ? 'PASS' : `FAIL（${result.prose.violations.length} 项）`}`);
  lines.push(`  规格传感：${result.spec.ok ? 'PASS' : `FAIL（${result.spec.violations.length} 项）`}`);
  lines.push(
    `  文档断链：${result.brokenPointers.length === 0 ? 'PASS' : `FAIL（${result.brokenPointers.length} 处）`}`
  );
  lines.push(
    `  ADR 编号：${result.adrIssues.length === 0 ? 'PASS' : `FAIL（${result.adrIssues.length} 处冲突）`}`
  );
  lines.push(
    `  僵尸变更包（≥${result.staleDays}天）：${
      result.staleChanges.length === 0 ? '无' : `${result.staleChanges.length} 个（警告）`
    }`
  );

  if (result.violations.length > 0) {
    lines.push('  违规详情：');
    for (const v of result.violations) {
      lines.push(`    - ${v.message}`);
    }
  }
  if (result.warnings.length > 0) {
    lines.push('  熵增警告：');
    for (const w of result.warnings) {
      lines.push(`    - ${w.message}`);
    }
  }

  return `${lines.join('\n')}\n`;
}
