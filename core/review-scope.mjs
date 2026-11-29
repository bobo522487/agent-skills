// Deterministic review scope & complexity calculator (host-agnostic core).
// Usage (CLI): node core/review-scope.mjs [--cwd <dir>] [--with-diff] [--max-diff-lines <N>]

import path from 'node:path';
import { isMainModule } from './lib/entrypoint.mjs';
import {
  decodeUntrackedText,
  isIgnoredFile,
  MAX_UNTRACKED_FILE_BYTES,
  parsePorcelainZ,
  readUntrackedFile,
  readWorkingTreeDiff,
  runGit,
} from './lib/git-status.mjs';

export const ROUTE_THRESHOLDS = Object.freeze({ singleAxisMax: 3, highRiskMin: 7 });

const ENV_EXAMPLE_PATTERN = /(^|\/)\.env\.(example|sample|template|dist)$/i;

const AUTH_TOKENS = new Set([
  'auth',
  'oauth',
  'jwt',
  'rbac',
  'acl',
  'session',
  'security',
  'permission',
  'permissions',
]);

const API_CONTRACT_TOKENS = new Set(['openapi', 'swagger', 'contract', 'contracts']);

export function tokenizePath(filePath) {
  const normalized = String(filePath || '').replace(/\\/g, '/');
  // Split camelCase / PascalCase / acronyms (e.g. useAuth -> use Auth, OAuthClient -> O Auth Client)
  const splitCamel = normalized
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
  return new Set(
    splitCamel
      .toLowerCase()
      .split(/[\s/._-]+/)
      .filter(Boolean)
  );
}

const HIGH_RISK_RULES = [
  { category: 'DB 迁移', test: (p) => /(^|\/)(migrations?|prisma\/migrations|drizzle)\//i.test(p) || /\.sql$/i.test(p) },
  { category: '鉴权', test: (_p, tokens) => [...tokens].some((t) => AUTH_TOKENS.has(t)) },
  {
    category: 'API 契约',
    test: (p, tokens) =>
      /\.(proto|graphql|gql)$/i.test(p) || [...tokens].some((t) => API_CONTRACT_TOKENS.has(t)),
  },
  {
    category: '密钥与 .git',
    test: (p) =>
      !ENV_EXAMPLE_PATTERN.test(p) &&
      /(^|\/)(\.env(\.|$)|\.git\/|secrets?\/)|\.(pem|key|p12|crt)$/i.test(p),
  },
  {
    category: 'CI 配置',
    test: (p) => /(^|\/)(\.github\/workflows\/|\.gitlab-ci\.yml|Jenkinsfile|\.circleci\/)/i.test(p),
  },
];

export { isIgnoredFile };

function splitLinesTrimTrailing(text) {
  if (!text) return [];
  const trimmed = text.replace(/\r?\n$/, '');
  if (!trimmed) return [];
  return trimmed.split(/\r?\n/);
}

// Parse `git diff --numstat -z`:
// Normal record:  "<add>\t<del>\t<path>\0"
// Rename record:  "<add>\t<del>\t\0<oldPath>\0<newPath>\0"
export function parseNumstatZ(stdout, ignoredSet = new Set()) {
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

    if (
      (filePath && (ignoredSet.has(filePath) || isIgnoredFile(filePath))) ||
      (origPath && (ignoredSet.has(origPath) || isIgnoredFile(origPath)))
    ) {
      continue;
    }
    if (a && a !== '-') added += Number.parseInt(a, 10) || 0;
    if (d && d !== '-') deleted += Number.parseInt(d, 10) || 0;
  }
  return { added, deleted };
}

function countUntrackedLines(ws, relPath) {
  const res = readUntrackedFile(ws, relPath);
  if (res.kind !== 'text') return 0;
  return splitLinesTrimTrailing(decodeUntrackedText(res)).length;
}

function formatUntrackedDiff(ws, relPath) {
  const res = readUntrackedFile(ws, relPath);
  if (res.kind === 'missing') return '';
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

function splitGitDiffByFile(rawDiff) {
  const sections = [];
  if (!rawDiff || !rawDiff.trim()) return sections;
  const parts = rawDiff.split(/(?=^diff --git )/m);
  for (const part of parts) {
    const trimmed = part.trimEnd();
    if (!trimmed) continue;
    const headerMatch = trimmed.match(/^diff --git (?:"?a\/(.+?)"?) (?:"?b\/(.+?)"?)$/m);
    const file = headerMatch ? headerMatch[2].replace(/\\/g, '/') : '';
    sections.push({ file, text: trimmed });
  }
  return sections;
}

function allocateDiffBudget(fileDiffs, highRiskFileSet, maxDiffLines) {
  const priorityRank = (file) => {
    if (highRiskFileSet.has(file)) return 0;
    if (!file.startsWith('docs/') && !/\.(md|txt)$/i.test(file)) return 1;
    return 2;
  };

  const ordered = [...fileDiffs].sort((a, b) => {
    const rankDiff = priorityRank(a.file) - priorityRank(b.file);
    return rankDiff !== 0 ? rankDiff : a.file.localeCompare(b.file);
  });

  const lineArrays = ordered.map((d) => ({
    file: d.file,
    lines: d.text.split(/\r?\n/),
  }));

  const totalLines = lineArrays.reduce((sum, item) => sum + item.lines.length, 0);
  if (totalLines <= maxDiffLines) {
    return {
      diff: ordered.map((d) => d.text).join('\n').trim(),
      diffTruncated: false,
      diffTotalLines: totalLines,
    };
  }

  const count = lineArrays.length;
  const allocations = new Array(count).fill(0);
  let remaining = maxDiffLines;

  const baseShare = Math.max(12, Math.floor(maxDiffLines / count));
  for (let i = 0; i < count; i += 1) {
    const want = Math.min(lineArrays[i].lines.length, baseShare, remaining);
    allocations[i] = want;
    remaining -= want;
  }

  for (let i = 0; i < count && remaining > 0; i += 1) {
    const extraNeed = lineArrays[i].lines.length - allocations[i];
    if (extraNeed > 0) {
      const give = Math.min(extraNeed, remaining);
      allocations[i] += give;
      remaining -= give;
    }
  }

  const outChunks = [];
  for (let i = 0; i < count; i += 1) {
    const { lines } = lineArrays[i];
    const take = allocations[i];
    if (take <= 0) {
      outChunks.push(`diff --git a/${lineArrays[i].file} b/${lineArrays[i].file}\n... [omitted ${lines.length} lines due to diff budget]`);
    } else if (take < lines.length) {
      outChunks.push(`${lines.slice(0, take).join('\n')}\n... [truncated ${lines.length - take} lines in ${lineArrays[i].file}]`);
    } else {
      outChunks.push(lines.join('\n'));
    }
  }

  return {
    diff: outChunks.join('\n').trim(),
    diffTruncated: true,
    diffTotalLines: totalLines,
  };
}

export function matchHighRisk(files) {
  const hits = [];
  const seen = new Set();
  for (const file of files) {
    const normalized = file.replace(/\\/g, '/');
    const tokens = tokenizePath(normalized);
    for (const rule of HIGH_RISK_RULES) {
      if (rule.test(normalized, tokens)) {
        const key = `${rule.category}:${normalized}`;
        if (!seen.has(key)) {
          seen.add(key);
          hits.push({ category: rule.category, file: normalized });
        }
        break;
      }
    }
  }
  return hits;
}

export function computeReviewScope(ws, { withDiff = false, maxDiffLines = 600 } = {}) {
  const statusRes = runGit(ws, ['status', '--porcelain=v1', '-z', '-uall']);
  if (statusRes.error || statusRes.status !== 0) {
    return { error: 'Not a git repository or git unavailable' };
  }

  const entries = parsePorcelainZ(statusRes.stdout || '');
  const changedFilesSet = new Set();
  const riskCheckSet = new Set();
  const ignoredSet = new Set();
  const untrackedFiles = [];

  for (const e of entries) {
    if (!e.file) continue;
    if (isIgnoredFile(e.file)) {
      ignoredSet.add(e.file);
      continue;
    }
    changedFilesSet.add(e.file);
    riskCheckSet.add(e.file);
    if (e.origFile && !isIgnoredFile(e.origFile)) {
      riskCheckSet.add(e.origFile);
    }
    if (e.untracked) untrackedFiles.push(e.file);
  }

  const changedFiles = Array.from(changedFilesSet).sort();
  const ignoredFiles = Array.from(ignoredSet).sort();
  const tree = readWorkingTreeDiff(ws, { withNumstat: true, withDiff });

  let added = 0;
  let deleted = 0;
  for (const rawStat of tree.numstatOutputs) {
    const stat = parseNumstatZ(rawStat, ignoredSet);
    added += stat.added;
    deleted += stat.deleted;
  }

  for (const uf of untrackedFiles) {
    added += countUntrackedLines(ws, uf);
  }

  const totalChangedLines = added + deleted;
  const highRiskHits = matchHighRisk(Array.from(riskCheckSet).sort());

  const fileScore = Math.max(0, changedFiles.length - 1);
  const lineScore = totalChangedLines > 0 ? Math.ceil(totalChangedLines / 100) : 0;
  const riskScore = highRiskHits.length * 3;
  const complexity = Math.min(10, fileScore + lineScore + riskScore);

  let route = 'dual-axis';
  if (complexity <= ROUTE_THRESHOLDS.singleAxisMax && highRiskHits.length === 0) {
    route = 'single-axis';
  } else if (complexity >= ROUTE_THRESHOLDS.highRiskMin || highRiskHits.length > 0) {
    route = 'dual-axis-high-risk';
  }

  const summary = {
    headExists: tree.headExists,
    fileCount: changedFiles.length,
    changedFiles,
    ignoredFiles,
    untrackedFiles,
    addedLines: added,
    deletedLines: deleted,
    totalChangedLines,
    highRiskHits,
    scoreBreakdown: { fileScore, lineScore, riskScore },
    complexity,
    route,
  };

  if (!withDiff) return summary;

  // Merge sections by file so repos without HEAD don't duplicate staged + unstaged diffs for the same path.
  const diffsByFile = new Map();
  const anonymousDiffs = [];
  for (const rawDiff of tree.diffOutputs) {
    for (const sec of splitGitDiffByFile(rawDiff)) {
      if (sec.file && (ignoredSet.has(sec.file) || isIgnoredFile(sec.file))) continue;
      if (!sec.file) {
        anonymousDiffs.push(sec);
      } else if (diffsByFile.has(sec.file)) {
        diffsByFile.set(sec.file, `${diffsByFile.get(sec.file)}\n${sec.text}`);
      } else {
        diffsByFile.set(sec.file, sec.text);
      }
    }
  }
  for (const uf of untrackedFiles) {
    const ud = formatUntrackedDiff(ws, uf);
    if (ud && !diffsByFile.has(uf)) diffsByFile.set(uf, ud.trimEnd());
  }

  const fileDiffs = [
    ...Array.from(diffsByFile.entries()).map(([file, text]) => ({ file, text })),
    ...anonymousDiffs,
  ];

  const highRiskFileSet = new Set(highRiskHits.map((h) => h.file));
  const budgeted = allocateDiffBudget(fileDiffs, highRiskFileSet, maxDiffLines);
  summary.diffTruncated = budgeted.diffTruncated;
  summary.diffTotalLines = budgeted.diffTotalLines;
  summary.diff = budgeted.diff;

  return summary;
}

function parseArgs(argv) {
  let cwd = process.cwd();
  let withDiff = false;
  let maxDiffLines = 600;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--with-diff') {
      withDiff = true;
    } else if (arg === '--cwd' && argv[i + 1]) {
      cwd = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg === '--max-diff-lines' && argv[i + 1]) {
      maxDiffLines = Math.max(50, Number.parseInt(argv[i + 1], 10) || 600);
      i += 1;
    }
  }
  return { cwd, withDiff, maxDiffLines };
}

if (isMainModule(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  const result = computeReviewScope(opts.cwd, opts);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (result.error) process.exit(1);
}
