// Deep working-tree snapshot module: owns async Git execution, status parsing, file classification,
// numstat/diff aggregation, untracked text/binary/size guards, and workspace content fingerprinting.

import { execFile } from 'node:child_process';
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
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-c', 'core.quotepath=false', ...args],
      { cwd: ws, encoding: 'utf8', timeout, windowsHide: true, maxBuffer, env: buildGitEnv() },
      (error, stdout = '', stderr = '') => {
        if (!error) {
          resolve({ status: 0, stdout, stderr, error: null });
          return;
        }
        const status = typeof error.code === 'number' ? error.code : 1;
        const execError =
          typeof error.code === 'string' || error.killed || Boolean(error.signal) ? error : null;
        resolve({ status, stdout, stderr, error: execError });
      }
    );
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

function unquoteDiffPath(raw) {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function extractDiffFilePath(section) {
  // Prefer unambiguous unified diff headers over `diff --git a/... b/...`
  // (which breaks when filenames contain ` b/`).
  const plusMatch = section.match(/^\+\+\+ (?!\/dev\/null$)(?:"?b\/(.+?)"?)$/m);
  if (plusMatch) return unquoteDiffPath(plusMatch[1]).replace(/\\/g, '/');

  const renameToMatch = section.match(/^rename to (.+)$/m);
  if (renameToMatch) return unquoteDiffPath(renameToMatch[1]).replace(/\\/g, '/');

  const minusMatch = section.match(/^--- (?!\/dev\/null$)(?:"?a\/(.+?)"?)$/m);
  if (minusMatch) return unquoteDiffPath(minusMatch[1]).replace(/\\/g, '/');

  const headerMatch = section.match(/^diff --git (?:"?a\/(.+?)"?) (?:"?b\/(.+?)"?)$/m);
  return headerMatch ? unquoteDiffPath(headerMatch[2]).replace(/\\/g, '/') : '';
}

function splitGitDiffByFile(rawDiff) {
  const sections = [];
  if (!rawDiff || !rawDiff.trim()) return sections;
  const parts = rawDiff.split(/(?=^diff --git )/m);
  for (const part of parts) {
    const trimmed = part.trimEnd();
    if (!trimmed) continue;
    sections.push({ file: extractDiffFilePath(trimmed), text: trimmed });
  }
  return sections;
}

function buildFileDiffs(diffOutputs, entryByFile, ignoredSet, untrackedPaths, untrackedMap) {
  const diffsByFile = new Map();
  const anonymousDiffs = [];

  for (const rawDiff of diffOutputs) {
    for (const sec of splitGitDiffByFile(rawDiff)) {
      if (!sec.file) {
        anonymousDiffs.push({ file: '', category: 'ignored', text: sec.text });
        continue;
      }
      if (!entryByFile.has(sec.file) && (ignoredSet.has(sec.file) || isIgnoredFile(sec.file))) {
        continue;
      }
      if (diffsByFile.has(sec.file)) {
        diffsByFile.set(sec.file, `${diffsByFile.get(sec.file)}\n${sec.text}`);
      } else {
        diffsByFile.set(sec.file, sec.text);
      }
    }
  }

  for (const uf of untrackedPaths) {
    const ud = formatUntrackedDiffFromRes(uf, untrackedMap.get(uf));
    if (ud && !diffsByFile.has(uf)) {
      diffsByFile.set(uf, ud.trimEnd());
    }
  }

  const namedDiffs = Array.from(diffsByFile.entries()).map(([file, text]) => {
    const entry = entryByFile.get(file);
    const category = entry
      ? entry.category === 'ignored' && entry.origCategory
        ? entry.origCategory
        : entry.category
      : classifyFile(file);
    return { file, category, text };
  });

  return [...namedDiffs, ...anonymousDiffs];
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

  const [headRes, rootRes] = await Promise.all([
    probeHeadCommit(cwd, timeoutMs),
    untrackedToRead.length > 0 ? resolveRepoRoot(cwd, { timeoutMs }) : Promise.resolve({ ok: true, repoRoot: cwd }),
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
  const diffCommands = [];
  if (headExists) {
    if (needNumstat) numstatCommands.push(['diff', '--numstat', '-z', 'HEAD']);
    if (needDiff) diffCommands.push(['diff', 'HEAD']);
  } else {
    if (needNumstat) {
      numstatCommands.push(['diff', '--numstat', '-z', '--cached']);
      numstatCommands.push(['diff', '--numstat', '-z']);
    }
    if (needDiff) {
      diffCommands.push(['diff', '--cached']);
      diffCommands.push(['diff']);
    }
  }

  const [numstatResults, diffResults, untrackedResults] = await Promise.all([
    Promise.all(numstatCommands.map((args) => runGit(cwd, args, { timeout: timeoutMs }))),
    Promise.all(diffCommands.map((args) => runGit(cwd, args, { timeout: timeoutMs }))),
    Promise.all(untrackedToRead.map((rel) => readUntrackedFile(repoRoot, rel))),
  ]);

  for (const res of [...numstatResults, ...diffResults]) {
    if (res.error || res.status !== 0) {
      return makeGitFailure(res);
    }
  }

  const untrackedMap = new Map();
  for (let i = 0; i < untrackedToRead.length; i += 1) {
    untrackedMap.set(untrackedToRead[i], untrackedResults[i]);
  }

  const numstatOutputs = numstatResults.map((r) => r.stdout || '');
  const diffOutputs = diffResults.map((r) => r.stdout || '');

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

  const fileDiffs = includeDiff
    ? buildFileDiffs(diffOutputs, entryByFile, ignoredSet, untrackedAll, untrackedMap)
    : null;

  const contentHash = wantFingerprint
    ? computeContentHash(rawStatus, diffOutputs, untrackedCodeSorted, untrackedMap)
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
