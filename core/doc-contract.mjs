// Single source of truth for the Static Engineering Doc Contract:
// owns template names, workspace inspection, injection formatting, and idempotent scaffolding.

import fs from 'node:fs';
import path from 'node:path';
import { CORE_DOCS, TEMPLATE_DOCS } from './contract.mjs';
import { resolveRepoRoot } from './lib/git-status.mjs';

function countScratchAssets(ws) {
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

  const countMdFiles = (dir) => {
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
  };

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

function inspectWorkspace(ws) {
  if (!ws) return { docs: [], scratchSpecs: 0, scratchTickets: 0, summaryItems: [] };

  const docs = [];
  for (const rel of CORE_DOCS) {
    try {
      if (fs.statSync(path.join(ws, rel)).isFile()) docs.push(rel);
    } catch {
      // absent is fine
    }
  }

  const { specs, tickets, hasHandoff } = countScratchAssets(ws);
  const summaryItems = [...docs];
  if (hasHandoff) summaryItems.push('.scratch/handoff.md（续接摘要）');
  if (specs > 0) summaryItems.push(`.scratch/*/spec.md（${specs} 份）`);
  if (tickets > 0) summaryItems.push(`.scratch/*/issues/（${tickets} 份 Ticket）`);

  return {
    docs,
    scratchSpecs: specs,
    scratchTickets: tickets,
    summaryItems,
  };
}

export function buildWorkspaceNotice(ws, { reviewScopeScript = '' } = {}) {
  const index = inspectWorkspace(ws);
  if (!index?.summaryItems?.length) return '';
  const suffix = reviewScopeScript ? `审查范围脚本：${reviewScopeScript}` : '';
  return (
    `[SDD Forge] 工作区资产：${index.summaryItems.join('、')}。` +
    '规划前读 docs/architecture.md 与 GLOSSARY.md；动脑需求走 /grill-with-docs → /implement。' +
    suffix
  );
}

const NODE_PM_RUNNERS = Object.freeze({
  pnpm: (script) => ['pnpm', 'run', '--silent', script],
  yarn: (script) => ['yarn', '--silent', 'run', script],
  bun: (script) => ['bun', 'run', '--silent', script],
  npm: (script) => ['npm', 'run', '-s', script],
});

const NODE_LOCKFILES = Object.freeze([
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
]);

const NODE_GATE_SCRIPT_CANDIDATES = Object.freeze(['lint:boundaries', 'typecheck', 'lint', 'test']);
const BOOTSTRAP_PROMPT =
  '请扫描当前代码库的目录结构、入口、核心模块与依赖关系，基于真实代码填充 docs/architecture.md 与 GLOSSARY.md（不编造未出现的概念）。';

function readJsonSafe(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function detectNodePackageManager(repoRoot, pkg) {
  const pmField = typeof pkg?.packageManager === 'string' ? pkg.packageManager.split('@')[0] : '';
  if (pmField in NODE_PM_RUNNERS) return pmField;
  for (const [lockfile, pm] of NODE_LOCKFILES) {
    if (fs.existsSync(path.join(repoRoot, lockfile))) return pm;
  }
  return 'npm';
}

function detectDefaultGate(repoRoot) {
  const pkgPath = path.join(repoRoot, 'package.json');
  const pkg = readJsonSafe(pkgPath);
  if (pkg?.scripts && typeof pkg.scripts === 'object') {
    const pm = detectNodePackageManager(repoRoot, pkg);
    const makeCmd = NODE_PM_RUNNERS[pm];
    const gate = [];
    for (const script of NODE_GATE_SCRIPT_CANDIDATES) {
      const body = pkg.scripts[script];
      if (typeof body !== 'string' || !body.trim()) continue;
      if (script === 'test' && /no test specified/i.test(body)) continue;
      gate.push(makeCmd(script));
      if (gate.length >= 3) break;
    }
    if (gate.length > 0) return gate;
  }

  const pyprojectPath = path.join(repoRoot, 'pyproject.toml');
  if (fs.existsSync(pyprojectPath) || fs.existsSync(path.join(repoRoot, 'pytest.ini'))) {
    const raw = fs.existsSync(pyprojectPath) ? fs.readFileSync(pyprojectPath, 'utf8') : '';
    const gate = [];
    if (/\[tool\.ruff\b/.test(raw)) gate.push(['ruff', 'check', '.']);
    if (/\[tool\.pytest\b/.test(raw) || fs.existsSync(path.join(repoRoot, 'pytest.ini'))) {
      gate.push(['pytest', '-q']);
    }
    if (gate.length > 0) return gate;
  }

  if (fs.existsSync(path.join(repoRoot, 'Cargo.toml'))) {
    return [
      ['cargo', 'check', '--quiet'],
      ['cargo', 'test', '--quiet'],
    ];
  }

  if (fs.existsSync(path.join(repoRoot, 'go.mod'))) {
    return [['go', 'test', './...']];
  }

  return [];
}

function scaffoldGateConfig(repoRoot, { dryRun = false } = {}) {
  const configPath = path.join(repoRoot, '.sdd-forge.json');
  const pkg = readJsonSafe(path.join(repoRoot, 'package.json'));
  const hasPkgGate = Array.isArray(pkg?.sddForge?.gate) && pkg.sddForge.gate.length > 0;
  if (fs.existsSync(configPath) || hasPkgGate) {
    return { file: configPath, status: 'skip' };
  }

  const gate = detectDefaultGate(repoRoot);
  if (gate.length === 0) {
    return { file: configPath, status: 'unconfigured' };
  }

  if (!dryRun) {
    fs.writeFileSync(configPath, `${JSON.stringify({ gate }, null, 2)}\n`, 'utf8');
  }
  return { file: configPath, status: dryRun ? 'would-add' : 'add', gate };
}

const AGENTS_GUIDE_COMPAT_NAMES = ['AGENTS.md', 'agents.md', 'Agents.md', 'CLAUDE.md', 'Claude.md', 'claude.md'];
const AGENTS_MANAGED_START = '<!-- sdd-forge:start -->';
const AGENTS_MANAGED_END = '<!-- sdd-forge:end -->';
const AGENTS_MANAGED_BLOCK = [
  AGENTS_MANAGED_START,
  '## SDD Forge 工程文档与工作流导航',
  '- 工程红线 / 架构职责 / 编码标准：`docs/constitution.md`、`docs/architecture.md`（规划前必读）、`docs/coding-standards.md`（Review 必读）',
  '- 领域术语与架构决策：`GLOSSARY.md`、`docs/adr/`（由 `/grill-with-docs` 懒创建维护）',
  '- 变更包与门禁校验：`sdd-forge change new <name> [--bugfix]` / `status` / `archive <name>`、`sdd-forge check`',
  AGENTS_MANAGED_END,
].join('\n');

function findExistingAgentsGuide(repoRoot) {
  for (const name of AGENTS_GUIDE_COMPAT_NAMES) {
    const candidate = path.join(repoRoot, name);
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // absent is fine
    }
  }
  return null;
}

function scaffoldAgentsGuide(repoRoot, templatesDir, { dryRun = false } = {}) {
  const existingPath = findExistingAgentsGuide(repoRoot);
  if (!existingPath) {
    const dest = path.join(repoRoot, 'AGENTS.md');
    const src = path.join(templatesDir, 'AGENTS.md');
    if (!fs.existsSync(src)) {
      return { file: dest, status: 'skip' };
    }
    if (!dryRun) {
      fs.copyFileSync(src, dest);
    }
    return { file: dest, status: dryRun ? 'would-add' : 'add' };
  }

  const raw = fs.readFileSync(existingPath, 'utf8');
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const renderedBlock = AGENTS_MANAGED_BLOCK.replaceAll('\n', eol);
  const startIdx = raw.indexOf(AGENTS_MANAGED_START);
  const endIdx = raw.indexOf(AGENTS_MANAGED_END);
  const hasStart = startIdx !== -1;
  const hasEnd = endIdx !== -1;

  if (!hasStart && !hasEnd) {
    const trimmed = raw.replace(/[\r\n]+$/, '');
    const next = trimmed ? `${trimmed}${eol}${eol}${renderedBlock}${eol}` : `${renderedBlock}${eol}`;
    if (!dryRun) {
      fs.writeFileSync(existingPath, next, 'utf8');
    }
    return { file: existingPath, status: dryRun ? 'would-append' : 'append' };
  }

  if (
    !hasStart ||
    !hasEnd ||
    endIdx < startIdx ||
    raw.lastIndexOf(AGENTS_MANAGED_START) !== startIdx ||
    raw.lastIndexOf(AGENTS_MANAGED_END) !== endIdx
  ) {
    return { file: existingPath, status: 'skip', reason: 'malformed-markers' };
  }

  const currentBlock = raw.slice(startIdx, endIdx + AGENTS_MANAGED_END.length);
  if (currentBlock.replace(/\r\n/g, '\n') === AGENTS_MANAGED_BLOCK) {
    return { file: existingPath, status: 'skip' };
  }

  const next =
    raw.slice(0, startIdx) +
    renderedBlock +
    raw.slice(endIdx + AGENTS_MANAGED_END.length);
  if (!dryRun) {
    fs.writeFileSync(existingPath, next, 'utf8');
  }
  return { file: existingPath, status: dryRun ? 'would-update' : 'update' };
}

export async function scaffoldDocs(cwd, templatesDir, { dryRun = false } = {}) {
  const top = await resolveRepoRoot(cwd);
  if (!top.ok) {
    const detail = top.reason === 'not-a-git-repo' ? '' : `（${top.reason}: ${top.message}）`;
    throw new Error(`init 需要在 Git 仓库内运行${detail}`);
  }
  const { repoRoot } = top;
  const actions = [];

  for (const name of TEMPLATE_DOCS) {
    const src = path.join(templatesDir, name);
    const dest = path.join(repoRoot, 'docs', name);
    if (fs.existsSync(dest)) {
      actions.push({ file: dest, status: 'skip' });
      continue;
    }
    if (!dryRun) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(src, dest);
    }
    actions.push({ file: dest, status: dryRun ? 'would-add' : 'add' });
  }

  const gateConfig = scaffoldGateConfig(repoRoot, { dryRun });
  const agentsGuide = scaffoldAgentsGuide(repoRoot, templatesDir, { dryRun });
  return { repoRoot, actions, gateConfig, agentsGuide, bootstrapPrompt: BOOTSTRAP_PROMPT };
}
