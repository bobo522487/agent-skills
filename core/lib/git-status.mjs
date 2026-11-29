// Shared Git status & effective-change filters for sdd-forge core.
// Single source of truth for both stop-gate and review-scope.

import { spawnSync } from 'node:child_process';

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
