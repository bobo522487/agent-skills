// Host-agnostic workspace asset scanner.
// Discovers static engineering docs and ephemeral .scratch/ specs & tickets.

import fs from 'node:fs';
import path from 'node:path';

export const CORE_DOCS = [
  'docs/constitution.md',
  'docs/architecture.md',
  'docs/coding-standards.md',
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
