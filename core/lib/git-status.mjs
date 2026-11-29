// Shared Git status, working-tree diff reader, untracked file guard, and effective-change filters.
// Single source of truth for both stop-gate and review-scope.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const MAX_UNTRACKED_FILE_BYTES = 512 * 1024;

const IGNORED_FILE_PATTERNS = [
  /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock|Gemfile\.lock|composer\.lock|go\.sum)$/,
  /\.min\.(js|css)$/i,
];

export function runGit(ws, args, { timeout = 5000, maxBuffer = 10 * 1024 * 1024 } = {}) {
  return spawnSync('git', args, {
    cwd: ws,
    encoding: 'utf8',
    timeout,
    windowsHide: true,
    maxBuffer,
  });
}

export function hasHeadCommit(ws) {
  const res = runGit(ws, ['rev-parse', '--verify', 'HEAD']);
  return !res.error && res.status === 0;
}

// Parse `git status --porcelain=v1 -z -uall` handling renames, copies, spaces, and UTF-8 paths.
export function parsePorcelainZ(raw) {
  const entries = [];
  if (!raw) return entries;
  const tokens = raw.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || token.length < 4) continue;
    const xy = token.slice(0, 2);
    const file = token.slice(3).replace(/\\/g, '/');
    let origFile = '';
    if (xy.includes('R') || xy.includes('C')) {
      origFile = (tokens[i + 1] || '').replace(/\\/g, '/');
      i += 1;
    }
    entries.push({ xy, file, origFile, untracked: xy === '??' });
  }
  return entries;
}

export function isIgnoredFile(file) {
  if (!file) return false;
  const normalized = file.replace(/\\/g, '/');
  return IGNORED_FILE_PATTERNS.some((p) => p.test(normalized));
}

export function isEffectiveCodeChange(file) {
  if (!file) return false;
  const normalized = file.replace(/\\/g, '/');
  if (isIgnoredFile(normalized)) return false;
  if (normalized.startsWith('.scratch/') || normalized.startsWith('docs/')) return false;
  if (/\.(md|txt)$/i.test(normalized)) return false;
  return true;
}

export function readUntrackedFile(ws, relPath, maxBytes = MAX_UNTRACKED_FILE_BYTES) {
  try {
    const abs = path.join(ws, relPath);
    const stat = fs.statSync(abs);
    if (!stat.isFile()) return { kind: 'missing', size: 0, mtimeMs: 0 };
    if (stat.size > maxBytes) {
      return { kind: 'oversized', size: stat.size, mtimeMs: Math.trunc(stat.mtimeMs) };
    }
    const buffer = fs.readFileSync(abs);
    if (buffer.includes(0)) {
      return { kind: 'binary', buffer, size: stat.size, mtimeMs: Math.trunc(stat.mtimeMs) };
    }
    return { kind: 'text', buffer, size: stat.size, mtimeMs: Math.trunc(stat.mtimeMs) };
  } catch {
    return { kind: 'missing', size: 0, mtimeMs: 0 };
  }
}

export function readWorkingTreeDiff(ws, { withNumstat = false, withDiff = true, timeout = 5000 } = {}) {
  const headExists = hasHeadCommit(ws);
  const numstatOutputs = [];
  const diffOutputs = [];

  if (headExists) {
    if (withNumstat) {
      numstatOutputs.push(runGit(ws, ['diff', '--numstat', 'HEAD'], { timeout }).stdout || '');
    }
    if (withDiff) {
      diffOutputs.push(runGit(ws, ['diff', 'HEAD'], { timeout }).stdout || '');
    }
  } else {
    if (withNumstat) {
      numstatOutputs.push(runGit(ws, ['diff', '--numstat', '--cached'], { timeout }).stdout || '');
      numstatOutputs.push(runGit(ws, ['diff', '--numstat'], { timeout }).stdout || '');
    }
    if (withDiff) {
      diffOutputs.push(runGit(ws, ['diff', '--cached'], { timeout }).stdout || '');
      diffOutputs.push(runGit(ws, ['diff'], { timeout }).stdout || '');
    }
  }

  return { headExists, numstatOutputs, diffOutputs };
}
