// Single source of truth for the Static Engineering Doc Contract:
// owns template names, workspace inspection, injection formatting, and idempotent scaffolding.

import fs from 'node:fs';
import path from 'node:path';
import { resolveRepoRoot } from './lib/git-status.mjs';

export const TEMPLATE_DOCS = [
  'constitution.md',
  'architecture.md',
  'coding-standards.md',
];

export const CORE_DOCS = [
  ...TEMPLATE_DOCS.map((name) => `docs/${name}`),
  'GLOSSARY.md',
];

export function countScratchAssets(ws) {
  const scratchDir = path.join(ws, '.scratch');
  let entries;
  try {
    if (!fs.statSync(scratchDir).isDirectory()) return { specs: 0, tickets: 0 };
    entries = fs.readdirSync(scratchDir, { withFileTypes: true });
  } catch {
    return { specs: 0, tickets: 0 };
  }

  let specs = 0;
  let tickets = 0;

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
    if (!entry.isDirectory()) continue;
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

  return { specs, tickets };
}

export function inspectWorkspace(ws) {
  if (!ws) return { docs: [], scratchSpecs: 0, scratchTickets: 0, summaryItems: [] };

  const docs = [];
  for (const rel of CORE_DOCS) {
    try {
      if (fs.statSync(path.join(ws, rel)).isFile()) docs.push(rel);
    } catch {
      // absent is fine
    }
  }

  const { specs, tickets } = countScratchAssets(ws);
  const summaryItems = [...docs];
  if (specs > 0) summaryItems.push(`.scratch/*/spec.md（${specs} 份）`);
  if (tickets > 0) summaryItems.push(`.scratch/*/issues/（${tickets} 份 Ticket）`);

  return {
    docs,
    scratchSpecs: specs,
    scratchTickets: tickets,
    summaryItems,
  };
}

export function formatWorkspaceNotice(index, { reviewScopeScript = '' } = {}) {
  if (!index?.summaryItems?.length) return '';
  const suffix = reviewScopeScript ? `审查范围脚本：${reviewScopeScript}` : '';
  return (
    `[SDD Forge] 工作区资产：${index.summaryItems.join('、')}。` +
    '规划前读 docs/architecture.md 与 GLOSSARY.md；动脑需求走 /grill-with-docs → /implement。' +
    suffix
  );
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
  return { repoRoot, actions };
}
