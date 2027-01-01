// Deterministic L1/L2 Change Packet lifecycle (.scratch/<name>/ -> .scratch/archive/<date>-<name>/):
// creates minimal EARS+GWT feature/bugfix specs & resumable tasks (with .sdd-forge/templates/ override),
// reports active status, and archives fail-closed with Spec-Anchored target_spec verification.

import fs from 'node:fs';
import path from 'node:path';
import { RESERVED_SCRATCH_DIRS, stripWrappingQuotes } from './lib/doc-pointers.mjs';
import { getFrontmatterField } from './lib/frontmatter.mjs';
import { readWorkingTreeSnapshot, requireRepoRoot } from './lib/git-status.mjs';

const VALID_CHANGE_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;

const RECONCILE_CHECKLIST = Object.freeze([
  '检查 GLOSSARY.md：本次是否新增或修订了核心领域术语？',
  '检查 docs/architecture.md：本次是否改变了模块职责、依赖边界或系统能力？',
  '检查 docs/adr/：本次是否产生了难以逆转的架构取舍需要记录？',
]);

function assertValidChangeName(name) {
  if (typeof name !== 'string' || !VALID_CHANGE_NAME_RE.test(name) || RESERVED_SCRATCH_DIRS.has(name)) {
    throw new Error(
      `Invalid change name "${String(name)}". Use kebab-case (a-z, 0-9, "-") and avoid reserved names (archive, issues).`
    );
  }
}

function loadCustomTemplate(repoRoot, filename, name) {
  const customPath = path.join(repoRoot, '.sdd-forge', 'templates', filename);
  try {
    if (fs.statSync(customPath).isFile()) {
      return fs.readFileSync(customPath, 'utf8').replaceAll('{{name}}', name);
    }
  } catch {
    // fallback to built-in template
  }
  return null;
}

function buildFeatureSpec(name, { skipSpecs = false } = {}) {
  if (skipSpecs) {
    return (
      '---\n' +
      'spec_target: ""\n' +
      'skip_specs: true\n' +
      '---\n\n' +
      `# Change Spec: ${name}\n\n` +
      '## 1. 背景、目标与范围（Why & Scope）\n' +
      '- 目标（纯重构 / 工具链 / 无外部行为变更）：REPLACE_ME\n' +
      '- 范围内（In-Scope）：REPLACE_ME\n' +
      '- 明确非目标（Out-of-Scope）：REPLACE_ME\n\n' +
      '## 2. 不可变行为与回归验证（Must Not Change）\n' +
      '- 必须保持不变的现有行为与契约：REPLACE_ME\n' +
      '- 验收验证命令：`REPLACE_ME`\n'
    );
  }
  return (
    '---\n' +
    'spec_target: ""\n' +
    'skip_specs: false\n' +
    '---\n\n' +
    `# Change Spec: ${name}\n\n` +
    '## 1. 背景、目标与范围（Why & Scope）\n' +
    '- 目标（仅留在本变更包，归档时不混入活体主规格）：REPLACE_ME\n' +
    '- 范围内（In-Scope）：REPLACE_ME\n' +
    '- 明确非目标（Out-of-Scope）：REPLACE_ME\n\n' +
    '## 2. 行为增量规格（Delta Spec: ADDED / MODIFIED / REMOVED）\n' +
    '### ADDED\n' +
    '- **FR-001**：WHEN REPLACE_ME, THE SYSTEM SHALL REPLACE_ME\n' +
    '  - GIVEN REPLACE_ME\n' +
    '  - WHEN REPLACE_ME\n' +
    '  - THEN REPLACE_ME\n\n' +
    '### MODIFIED\n' +
    '- 无\n\n' +
    '### REMOVED\n' +
    '- 无\n\n' +
    '## 3. 异常四态、高危路径与验证命令\n' +
    '- 异常四态（Loading / Empty / Error / Normal 或失败降级）：REPLACE_ME\n' +
    '- 高危路径或契约影响：无 / REPLACE_ME\n' +
    '- 验收验证命令：`REPLACE_ME`\n'
  );
}

function buildBugfixSpec(name) {
  return (
    `# Bugfix Spec: ${name}\n\n` +
    '## 1. 当前行为与最小复现（Actual & Repro）\n' +
    '- 现象与触发条件：REPLACE_ME\n' +
    '- 最小复现命令：`REPLACE_ME`\n\n' +
    '## 2. 期望行为（Expected）\n' +
    '- 修复后应满足的可观测结果：REPLACE_ME\n\n' +
    '## 3. 不可变行为（Must Not Regress）\n' +
    '- 必须保持不变的现有契约与边界：REPLACE_ME\n\n' +
    '## 4. 根因假设与回归验证\n' +
    '- 根因定位：REPLACE_ME\n' +
    '- 回归测试命令：`REPLACE_ME`\n'
  );
}

function buildTasksTemplate(name, { skipSpecs = false } = {}) {
  if (skipSpecs) {
    return (
      `# Tasks: ${name}\n\n` +
      '- [ ] 确认现有回归测试基线全绿\n' +
      '- [ ] 完成无行为变更重构并保持现有契约不变\n' +
      '- [ ] 运行全量门禁校验与只读审查（Verify）\n'
    );
  }
  return (
    `# Tasks: ${name}\n\n` +
    '> 标记说明：可并行任务可加 `[P]`，需求追踪可标注 `[FR-001]`。\n\n' +
    '- [ ] [FR-001] 编写复现或验收测试（Red）\n' +
    '- [ ] [FR-001] 完成最小实现并跑通聚焦测试（Green）\n' +
    '- [ ] 运行全量门禁校验与只读审查（Verify）\n' +
    '- [ ] 核对并同步 L0 文档（GLOSSARY.md / docs/architecture.md / docs/adr/）\n'
  );
}

function parseTaskCheckboxes(tasksFile) {
  if (!fs.existsSync(tasksFile)) {
    return { total: 0, done: 0, pending: 0, pendingTasks: [] };
  }
  const lines = fs.readFileSync(tasksFile, 'utf8').split(/\r?\n/);
  let done = 0;
  const pendingTasks = [];
  for (const line of lines) {
    const doneMatch = /^\s*-\s*\[[xX]\]\s+(.+)$/.exec(line);
    if (doneMatch) {
      done += 1;
      continue;
    }
    const pendingMatch = /^\s*-\s*\[\s\]\s+(.+)$/.exec(line);
    if (pendingMatch) {
      pendingTasks.push(pendingMatch[1].trim());
    }
  }
  return {
    total: done + pendingTasks.length,
    done,
    pending: pendingTasks.length,
    pendingTasks,
  };
}

function countMdFiles(dir) {
  try {
    return fs.readdirSync(dir).filter((name) => {
      if (!name.endsWith('.md')) return false;
      try {
        return fs.statSync(path.join(dir, name)).isFile();
      } catch {
        return false;
      }
    }).length;
  } catch {
    return 0;
  }
}

export function inspectScratchAssets(ws) {
  const scratchDir = path.join(ws, '.scratch');
  let entries;
  try {
    if (!fs.statSync(scratchDir).isDirectory()) return { specs: 0, tickets: 0, hasHandoff: false };
    entries = fs.readdirSync(scratchDir, { withFileTypes: true });
  } catch {
    return { specs: 0, tickets: 0, hasHandoff: false };
  }

  let specs = 0;
  let tickets = 0;
  let hasHandoff = false;
  try {
    hasHandoff = fs.statSync(path.join(scratchDir, 'handoff.md')).isFile();
  } catch {
    // absent is fine
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === 'archive') continue;
    const sub = path.join(scratchDir, entry.name);
    if (entry.name === 'issues') {
      tickets += countMdFiles(sub);
      continue;
    }
    try {
      if (fs.statSync(path.join(sub, 'spec.md')).isFile()) specs += 1;
    } catch {
      // absent is fine
    }
    tickets += countMdFiles(path.join(sub, 'issues'));
  }

  return { specs, tickets, hasHandoff };
}

export async function createChangePacket(cwd, name, { bugfix = false, skipSpecs = false } = {}) {
  assertValidChangeName(name);
  const repoRoot = await requireRepoRoot(cwd, 'change');
  const dir = path.join(repoRoot, '.scratch', name);
  if (fs.existsSync(dir)) {
    throw new Error(`Change packet "${name}" already exists at ${dir}`);
  }

  const specFile = path.join(dir, 'spec.md');
  const tasksFile = path.join(dir, 'tasks.md');
  const specContent =
    loadCustomTemplate(repoRoot, bugfix ? 'bugfix-spec.md' : 'feature-spec.md', name) ||
    (bugfix ? buildBugfixSpec(name) : buildFeatureSpec(name, { skipSpecs }));
  const tasksContent =
    loadCustomTemplate(repoRoot, 'tasks.md', name) || buildTasksTemplate(name, { skipSpecs });

  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(specFile, specContent, 'utf8');
  fs.writeFileSync(tasksFile, tasksContent, 'utf8');

  return {
    ok: true,
    repoRoot,
    name,
    kind: bugfix ? 'bugfix' : 'feature',
    ...(skipSpecs ? { skipSpecs: true } : {}),
    dir,
    specFile,
    tasksFile,
  };
}

export async function listChangePackets(cwd) {
  const repoRoot = await requireRepoRoot(cwd, 'change');
  const scratchDir = path.join(repoRoot, '.scratch');
  const changes = [];

  if (fs.existsSync(scratchDir) && fs.statSync(scratchDir).isDirectory()) {
    const entries = fs.readdirSync(scratchDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || RESERVED_SCRATCH_DIRS.has(entry.name)) continue;
      const dir = path.join(scratchDir, entry.name);
      const specFile = path.join(dir, 'spec.md');
      const tasksFile = path.join(dir, 'tasks.md');
      const hasSpec = fs.existsSync(specFile) && fs.statSync(specFile).isFile();
      const hasTasks = fs.existsSync(tasksFile) && fs.statSync(tasksFile).isFile();
      if (!hasSpec && !hasTasks) continue;

      const parsed = parseTaskCheckboxes(tasksFile);
      changes.push({
        name: entry.name,
        dir,
        hasSpec,
        hasTasks,
        tasks: {
          total: parsed.total,
          done: parsed.done,
          pending: parsed.pending,
        },
      });
    }
    changes.sort((a, b) => a.name.localeCompare(b.name));
  }

  return { ok: true, repoRoot, changes };
}

function isSkipSpecsDeclared(raw) {
  return /^true$/i.test(stripWrappingQuotes(getFrontmatterField(raw, 'skip_specs')));
}

async function verifyTargetSpecAnchored(repoRoot, specFile) {
  if (!fs.existsSync(specFile)) return { ok: true, targetSpec: null, skippedSpecs: false };
  const raw = fs.readFileSync(specFile, 'utf8');
  const targetSpec = stripWrappingQuotes(getFrontmatterField(raw, 'spec_target')).replace(/\\/g, '/');
  const hasRealTarget = Boolean(targetSpec && targetSpec !== 'REPLACE_ME');
  const skipSpecs = isSkipSpecsDeclared(raw);

  if (skipSpecs) {
    const hasRequirements = /\bFR-\d+\b/.test(raw);
    if (hasRealTarget || hasRequirements) {
      return {
        ok: false,
        reason: 'skip-specs-conflict',
        targetSpec: hasRealTarget ? targetSpec : null,
        message:
          'skip_specs: true conflicts with declared spec_target or FR-xxx requirements. Remove skip_specs: true if behavior changed.',
      };
    }
    return { ok: true, targetSpec: null, skippedSpecs: true };
  }

  if (!hasRealTarget) {
    return { ok: true, targetSpec: null, skippedSpecs: false };
  }

  const targetAbs = path.join(repoRoot, targetSpec);
  if (!fs.existsSync(targetAbs)) {
    return {
      ok: false,
      reason: 'missing-target-spec',
      targetSpec,
      message: `Declared spec_target "${targetSpec}" does not exist. Create/update it or pass --allow-stale-spec.`,
    };
  }

  const snapshot = await readWorkingTreeSnapshot(repoRoot, { timeoutMs: 3000 });
  const touched =
    snapshot.ok &&
    snapshot.entries.some((e) => e.file === targetSpec || e.origFile === targetSpec);
  if (!touched) {
    return {
      ok: false,
      reason: 'stale-target-spec',
      targetSpec,
      message: `Declared spec_target "${targetSpec}" has no pending edits in working tree. Sync the living spec before archiving or pass --allow-stale-spec.`,
    };
  }
  return { ok: true, targetSpec };
}

export async function archiveChangePacket(
  cwd,
  name,
  { force = false, allowStaleSpec = false, now = new Date() } = {}
) {
  assertValidChangeName(name);
  const repoRoot = await requireRepoRoot(cwd, 'change');
  const srcDir = path.join(repoRoot, '.scratch', name);
  if (!fs.existsSync(srcDir) || !fs.statSync(srcDir).isDirectory()) {
    throw new Error(`Change packet "${name}" not found at ${srcDir}`);
  }

  const tasksFile = path.join(srcDir, 'tasks.md');
  const parsed = parseTaskCheckboxes(tasksFile);
  if (!force && parsed.pending > 0) {
    return {
      ok: false,
      repoRoot,
      name,
      reason: 'pending-tasks',
      pendingTasks: parsed.pendingTasks,
      message: `Change packet "${name}" still has ${parsed.pending} unchecked task(s). Complete them or pass --force.`,
    };
  }

  const specFile = path.join(srcDir, 'spec.md');
  let targetSpec = null;
  let skippedSpecs = false;
  if (!force && !allowStaleSpec) {
    const anchor = await verifyTargetSpecAnchored(repoRoot, specFile);
    if (!anchor.ok) {
      return {
        ok: false,
        repoRoot,
        name,
        reason: anchor.reason,
        targetSpec: anchor.targetSpec,
        message: anchor.message,
      };
    }
    targetSpec = anchor.targetSpec;
    skippedSpecs = Boolean(anchor.skippedSpecs);
  }

  const archiveRoot = path.join(repoRoot, '.scratch', 'archive');
  fs.mkdirSync(archiveRoot, { recursive: true });
  const datePrefix = now.toISOString().slice(0, 10);
  let targetDir = path.join(archiveRoot, `${datePrefix}-${name}`);
  let suffix = 2;
  while (fs.existsSync(targetDir)) {
    targetDir = path.join(archiveRoot, `${datePrefix}-${name}-${suffix}`);
    suffix += 1;
  }

  fs.renameSync(srcDir, targetDir);
  return {
    ok: true,
    repoRoot,
    name,
    archivedDir: targetDir,
    ...(targetSpec ? { targetSpec } : {}),
    ...(skippedSpecs ? { skippedSpecs: true } : {}),
    forced: Boolean(force && parsed.pending > 0),
    reconcileChecklist: [...RECONCILE_CHECKLIST],
  };
}
