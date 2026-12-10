// Deep working-tree snapshot module: owns async Git execution, status parsing, file classification,
// numstat/diff aggregation, untracked text/binary/size guards, and workspace content fingerprinting.

import { execFileAsync } from './process-runner.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const MAX_UNTRACKED_FILE_BYTES = 512 * 1024;

const IGNORED_FILE_PATTERNS = [
  /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock|Gemfile\.lock|composer\.lock|go\.sum)$/,
  /\.min\.(js|css)$/i,
];

function buildGitEnv() {
  const env = { ...process.env, LC_MESSAGES: 'C', LANGUAGE: 'C' };
  if (env.LC_ALL && !env.LC_CTYPE) {
    env.LC_CTYPE = env.LC_ALL;
  }
  delete env.LC_ALL;
  return env;
}

function runGit(ws, args, { timeout = 5000, maxBuffer = 10 * 1024 * 1024 } = {}) {
  return execFileAsync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd: ws,
    env: buildGitEnv(),
    timeout,
    maxBuffer,
  });
}

function makeGitFailure(res) {
  const err = res.error;
  const stderr = (res.stderr || '').trim();
  const message = stderr || err?.message || `git exited with status ${res.status}`;
  if (err?.code === 'ENOENT') {
    return { ok: false, reason: 'git-unavailable', message };
  }
  if (err?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    return { ok: false, reason: 'git-error', message };
  }
  if (err?.killed || err?.code === 'ETIMEDOUT') {
    return { ok: false, reason: 'timeout', message };
  }
  if (res.status === 128 && /not a git repository/i.test(stderr)) {
    return { ok: false, reason: 'not-a-git-repo', message };
  }
  return { ok: false, reason: 'git-error', message };
}

async function probeHeadCommit(ws, timeoutMs) {
  const res = await runGit(ws, ['rev-parse', '--verify', 'HEAD'], { timeout: timeoutMs });
  if (res.error) return makeGitFailure(res);
  return { ok: true, headExists: res.status === 0 };
}

function classifyFile(file) {
  if (!file) return 'ignored';
  const normalized = file.replace(/\\/g, '/');
  if (IGNORED_FILE_PATTERNS.some((p) => p.test(normalized))) return 'ignored';
  if (normalized.startsWith('.scratch/') || normalized.startsWith('docs/')) return 'doc';
  if (/\.(md|txt)$/i.test(normalized)) return 'doc';
  return 'code';
}

function isIgnoredFile(file) {
  return Boolean(file) && classifyFile(file) === 'ignored';
}

// Parse `git status --porcelain=v1 -z -uall` handling renames, copies, spaces, and UTF-8 paths.
function parsePorcelainZ(raw) {
  const entries = [];
  if (!raw) return entries;
  const tokens = raw.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || token.length < 4) continue;
    const status = token.slice(0, 2);
    const file = token.slice(3).replace(/\\/g, '/');
    let origFile = null;
    if (status.includes('R') || status.includes('C')) {
      const next = (tokens[i + 1] || '').replace(/\\/g, '/');
      origFile = next || null;
      i += 1;
    }
    if (!file) continue;
    entries.push({
      file,
      origFile,
      status,
      untracked: status === '??',
      category: classifyFile(file),
      origCategory: origFile ? classifyFile(origFile) : null,
    });
  }
  return entries;
}

function splitLinesTrimTrailing(text) {
  if (!text) return [];
  const trimmed = text.replace(/\r?\n$/, '');
  if (!trimmed) return [];
  return trimmed.split(/\r?\n/);
}

function detectUtf16Encoding(buffer) {
  if (buffer.length >= 2) {
    if (buffer[0] === 0xff && buffer[1] === 0xfe) return 'utf16le';
    if (buffer[0] === 0xfe && buffer[1] === 0xff) return 'utf16be';
  }
  return '';
}

function decodeUntrackedText(fileRes) {
  if (!fileRes || fileRes.kind !== 'text' || !fileRes.buffer) return '';
  if (fileRes.encoding === 'utf16le') {
    return fileRes.buffer.subarray(2).toString('utf16le');
  }
  if (fileRes.encoding === 'utf16be') {
    const payload = Buffer.from(fileRes.buffer.subarray(2));
    for (let i = 0; i + 1 < payload.length; i += 2) {
      const tmp = payload[i];
      payload[i] = payload[i + 1];
      payload[i + 1] = tmp;
    }
    return payload.toString('utf16le');
  }
  return fileRes.buffer.toString('utf8');
}

async function readUntrackedFile(repoRoot, relPath, maxBytes = MAX_UNTRACKED_FILE_BYTES) {
  try {
    const abs = path.join(repoRoot, relPath);
    const stat = await fs.lstat(abs);
    if (!stat.isFile()) return { kind: 'missing', size: 0, mtimeMs: 0 };
    if (stat.size > maxBytes) {
      return { kind: 'oversized', size: stat.size, mtimeMs: Math.trunc(stat.mtimeMs) };
    }
    const buffer = await fs.readFile(abs);
    const utf16 = detectUtf16Encoding(buffer);
    if (utf16) {
      return { kind: 'text', encoding: utf16, buffer, size: stat.size, mtimeMs: Math.trunc(stat.mtimeMs) };
    }
    if (buffer.includes(0)) {
      return { kind: 'binary', buffer, size: stat.size, mtimeMs: Math.trunc(stat.mtimeMs) };
    }
    return { kind: 'text', encoding: 'utf8', buffer, size: stat.size, mtimeMs: Math.trunc(stat.mtimeMs) };
  } catch {
    return { kind: 'missing', size: 0, mtimeMs: 0 };
  }
}

function countUntrackedLinesFromRes(res) {
  if (!res || res.kind !== 'text') return 0;
  return splitLinesTrimTrailing(decodeUntrackedText(res)).length;
}

function formatUntrackedDiffFromRes(relPath, res) {
  if (!res || res.kind === 'missing') return '';
  if (res.kind === 'oversized') {
    return `diff --git a/${relPath} b/${relPath}\nnew file (skipped: >${MAX_UNTRACKED_FILE_BYTES} bytes)\n`;
  }
  if (res.kind === 'binary') {
    return `diff --git a/${relPath} b/${relPath}\nBinary file ${relPath} added\n`;
  }
  const lines = splitLinesTrimTrailing(decodeUntrackedText(res));
  const body = lines.map((l) => `+${l}`).join('\n');
  return `diff --git a/${relPath} b/${relPath}\nnew file\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${lines.length} @@\n${body}\n`;
}

// Parse `git diff --numstat -z`:
// Normal record:  "<add>\t<del>\t<path>\0"
// Rename record:  "<add>\t<del>\t\0<oldPath>\0<newPath>\0"
function parseNumstatZ(stdout, ignoredSet, entryByFile) {
  let added = 0;
  let deleted = 0;
  if (!stdout) return { added, deleted };

  const tokens = stdout.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) continue;
    const parts = token.split('\t');
    if (parts.length < 3) continue;

    const a = parts[0];
    const d = parts[1];
    let filePath = parts[2];
    let origPath = '';

    if (filePath === '') {
      origPath = (tokens[i + 1] || '').replace(/\\/g, '/');
      filePath = (tokens[i + 2] || '').replace(/\\/g, '/');
      i += 2;
    } else {
      filePath = filePath.replace(/\\/g, '/');
    }

    const retained = Boolean(filePath && entryByFile.has(filePath));
    const fileIgnored = !filePath || (!retained && (ignoredSet.has(filePath) || isIgnoredFile(filePath)));
    const origIgnored = !origPath || ignoredSet.has(origPath) || isIgnoredFile(origPath);
    if (fileIgnored && origIgnored) {
      continue;
    }

    if (a && a !== '-') added += Number.parseInt(a, 10) || 0;
    if (d && d !== '-') deleted += Number.parseInt(d, 10) || 0;
  }
  return { added, deleted };
}

const DIFF_CONCURRENCY = 8;

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let nextIndex = 0;
  async function worker() {
    while (nextIndex < items.length) {
      const idx = nextIndex;
      nextIndex += 1;
      results[idx] = await fn(items[idx], idx);
    }
  }
  const workerCount = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

function resolveEntryCategory(entry) {
  return entry.category === 'ignored' && entry.origCategory ? entry.origCategory : entry.category;
}

async function readTrackedEntryDiff(repoRoot, entry, headExists, timeoutMs) {
  const pathspecs = entry.origFile ? [entry.origFile, entry.file] : [entry.file];
  const commands = headExists
    ? [['diff', '-M', 'HEAD', '--', ...pathspecs]]
    : [
        ['diff', '-M', '--cached', '--', ...pathspecs],
        ['diff', '-M', '--', ...pathspecs],
      ];

  const chunks = [];
  for (const args of commands) {
    const res = await runGit(repoRoot, args, { timeout: timeoutMs });
    if (res.error || res.status !== 0) return makeGitFailure(res);
    const trimmed = (res.stdout || '').trimEnd();
    if (trimmed) chunks.push(trimmed);
  }
  return { ok: true, text: chunks.join('\n') };
}

async function collectFileDiffs(repoRoot, entries, headExists, untrackedMap, timeoutMs) {
  const trackedEntries = entries.filter((e) => !e.untracked);
  const trackedResults = await mapWithConcurrency(trackedEntries, DIFF_CONCURRENCY, (entry) =>
    readTrackedEntryDiff(repoRoot, entry, headExists, timeoutMs)
  );

  const fileDiffs = [];
  const seenFiles = new Set();

  for (let i = 0; i < trackedEntries.length; i += 1) {
    const res = trackedResults[i];
    if (!res.ok) return res;
    if (!res.text) continue;
    const entry = trackedEntries[i];
    seenFiles.add(entry.file);
    fileDiffs.push({ file: entry.file, category: resolveEntryCategory(entry), text: res.text });
  }

  for (const entry of entries) {
    if (!entry.untracked || seenFiles.has(entry.file)) continue;
    const ud = formatUntrackedDiffFromRes(entry.file, untrackedMap.get(entry.file));
    if (ud) {
      fileDiffs.push({ file: entry.file, category: resolveEntryCategory(entry), text: ud.trimEnd() });
    }
  }

  return { ok: true, fileDiffs };
}

function computeContentHash(rawStatus, diffOutputs, untrackedCodePaths, untrackedMap) {
  const hash = crypto.createHash('sha256');
  hash.update(rawStatus);
  hash.update('\0');

  for (const diffOut of diffOutputs) {
    hash.update(diffOut);
    hash.update('\0');
  }

  for (const rel of untrackedCodePaths) {
    const fileRes = untrackedMap.get(rel);
    hash.update('\0');
    hash.update(rel);
    hash.update('\0');
    if (fileRes && (fileRes.kind === 'text' || fileRes.kind === 'binary')) {
      hash.update(fileRes.buffer);
    } else if (fileRes && fileRes.kind === 'oversized') {
      hash.update(`${fileRes.size}:${fileRes.mtimeMs}`);
    } else {
      hash.update('missing');
    }
  }

  return hash.digest('hex').slice(0, 16);
}

export function isEffectiveCodeChange(file) {
  return Boolean(file) && classifyFile(file) === 'code';
}

export async function resolveRepoRoot(cwd, { timeoutMs = 5000 } = {}) {
  const res = await runGit(cwd, ['rev-parse', '--show-toplevel'], { timeout: timeoutMs });
  if (res.error || res.status !== 0) {
    return makeGitFailure(res);
  }
  const repoRoot = (res.stdout || '').trim();
  if (!repoRoot) {
    return { ok: false, reason: 'git-error', message: 'git rev-parse --show-toplevel returned empty output' };
  }
  return { ok: true, repoRoot };
}

export async function requireRepoRoot(cwd, commandLabel = 'sdd-forge', opts = {}) {
  const top = await resolveRepoRoot(cwd, opts);
  if (!top.ok) {
    const detail = top.reason === 'not-a-git-repo' ? '' : `（${top.reason}: ${top.message}）`;
    throw new Error(`${commandLabel} 需要在 Git 仓库内运行${detail}`);
  }
  return top.repoRoot;
}

export async function readWorkingTreeSnapshot(
  cwd,
  { includeStats = false, includeDiff = false, includeFingerprint = false, timeoutMs = 5000 } = {}
) {
  const statusRes = await runGit(cwd, ['status', '--porcelain=v1', '-z', '-uall'], { timeout: timeoutMs });
  if (statusRes.error || statusRes.status !== 0) {
    return makeGitFailure(statusRes);
  }

  const rawStatus = statusRes.stdout || '';
  const parsed = parsePorcelainZ(rawStatus);
  const entries = [];
  const entryByFile = new Map();
  const ignoredSet = new Set();

  for (const e of parsed) {
    if (e.category === 'ignored' && (!e.origFile || e.origCategory === 'ignored')) {
      ignoredSet.add(e.file);
      continue;
    }
    entries.push(e);
    entryByFile.set(e.file, e);
  }

  const ignoredFiles = Array.from(ignoredSet).sort();
  const hasEffectiveCodeChanges = entries.some(
    (e) => e.category === 'code' || e.origCategory === 'code'
  );

  const wantFingerprint = includeFingerprint && hasEffectiveCodeChanges;
  const needNumstat = includeStats;
  const needDiff = includeDiff || wantFingerprint;

  // Short-circuit: skip HEAD probe, git diff, and untracked file reads when not required.
  if (!needNumstat && !needDiff) {
    return {
      ok: true,
      headExists: null,
      entries,
      ignoredFiles,
      hasEffectiveCodeChanges,
      stats: null,
      fileDiffs: null,
      contentHash: '',
    };
  }

  const untrackedAll = entries.filter((e) => e.untracked).map((e) => e.file);
  const untrackedCodeSorted = entries
    .filter((e) => e.untracked && e.category === 'code')
    .map((e) => e.file)
    .sort();
  const untrackedToRead = includeStats || includeDiff ? untrackedAll : untrackedCodeSorted;

  const needRepoRoot = includeDiff || untrackedToRead.length > 0;
  const [headRes, rootRes] = await Promise.all([
    probeHeadCommit(cwd, timeoutMs),
    needRepoRoot ? resolveRepoRoot(cwd, { timeoutMs }) : Promise.resolve({ ok: true, repoRoot: cwd }),
  ]);
  if (!headRes.ok) {
    return headRes;
  }
  if (!rootRes.ok) {
    return rootRes;
  }
  const { headExists } = headRes;
  const { repoRoot } = rootRes;

  const numstatCommands = [];
  const fingerprintDiffCommands = [];
  if (headExists) {
    if (needNumstat) numstatCommands.push(['diff', '--numstat', '-z', 'HEAD']);
    if (wantFingerprint) fingerprintDiffCommands.push(['diff', 'HEAD']);
  } else {
    if (needNumstat) {
      numstatCommands.push(['diff', '--numstat', '-z', '--cached']);
      numstatCommands.push(['diff', '--numstat', '-z']);
    }
    if (wantFingerprint) {
      fingerprintDiffCommands.push(['diff', '--cached']);
      fingerprintDiffCommands.push(['diff']);
    }
  }

  const [numstatResults, fingerprintDiffResults, untrackedResults] = await Promise.all([
    Promise.all(numstatCommands.map((args) => runGit(cwd, args, { timeout: timeoutMs }))),
    Promise.all(fingerprintDiffCommands.map((args) => runGit(cwd, args, { timeout: timeoutMs }))),
    Promise.all(untrackedToRead.map((rel) => readUntrackedFile(repoRoot, rel))),
  ]);

  for (const res of [...numstatResults, ...fingerprintDiffResults]) {
    if (res.error || res.status !== 0) {
      return makeGitFailure(res);
    }
  }

  const untrackedMap = new Map();
  for (let i = 0; i < untrackedToRead.length; i += 1) {
    untrackedMap.set(untrackedToRead[i], untrackedResults[i]);
  }

  const numstatOutputs = numstatResults.map((r) => r.stdout || '');
  const fingerprintDiffOutputs = fingerprintDiffResults.map((r) => r.stdout || '');

  let stats = null;
  if (includeStats) {
    let addedLines = 0;
    let deletedLines = 0;
    for (const rawStat of numstatOutputs) {
      const s = parseNumstatZ(rawStat, ignoredSet, entryByFile);
      addedLines += s.added;
      deletedLines += s.deleted;
    }
    for (const rel of untrackedAll) {
      addedLines += countUntrackedLinesFromRes(untrackedMap.get(rel));
    }
    stats = { addedLines, deletedLines };
  }

  let fileDiffs = null;
  if (includeDiff) {
    const diffRes = await collectFileDiffs(repoRoot, entries, headExists, untrackedMap, timeoutMs);
    if (!diffRes.ok) return diffRes;
    fileDiffs = diffRes.fileDiffs;
  }

  const contentHash = wantFingerprint
    ? computeContentHash(rawStatus, fingerprintDiffOutputs, untrackedCodeSorted, untrackedMap)
    : '';

  return {
    ok: true,
    headExists,
    entries,
    ignoredFiles,
    hasEffectiveCodeChanges,
    stats,
    fileDiffs,
    contentHash,
  };
}
