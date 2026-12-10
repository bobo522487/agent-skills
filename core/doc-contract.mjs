// Single source of truth for the Static Engineering Doc Contract:
// owns template names, workspace inspection, injection formatting, and idempotent scaffolding.

import fs from 'node:fs';
import path from 'node:path';
import { inspectScratchAssets } from './change-packet.mjs';
import { CORE_DOCS, TEMPLATE_DOCS } from './contract.mjs';
import { requireRepoRoot } from './lib/git-status.mjs';
import { scaffoldGateConfig } from './stop-gate.mjs';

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

  const { specs, tickets, hasHandoff } = inspectScratchAssets(ws);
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

const BOOTSTRAP_PROMPT =
  '请扫描当前代码库的目录结构、入口、核心模块与依赖关系，基于真实代码填充 docs/architecture.md 与 GLOSSARY.md（不编造未出现的概念）。';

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
  const repoRoot = await requireRepoRoot(cwd, 'init');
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
