// Deterministic async review scope & complexity calculator (host-agnostic core).
// Usage (CLI): node core/review-scope.mjs [--cwd <dir>] [--with-diff] [--max-diff-lines <N>]

import path from 'node:path';
import { parseArgs as nodeParseArgs } from 'node:util';
import { isMainModule } from './lib/entrypoint.mjs';
import { ROUTE_THRESHOLDS } from './contract.mjs';
import { readWorkingTreeSnapshot } from './lib/git-status.mjs';

export { ROUTE_THRESHOLDS };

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

function tokenizePath(filePath) {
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
  { category: 'db-migration', test: (p) => /(^|\/)(migrations?|prisma\/migrations|drizzle)\//i.test(p) || /\.sql$/i.test(p) },
  { category: 'auth', test: (_p, tokens) => [...tokens].some((t) => AUTH_TOKENS.has(t)) },
  {
    category: 'api-contract',
    test: (p, tokens) =>
      /\.(proto|graphql|gql)$/i.test(p) || [...tokens].some((t) => API_CONTRACT_TOKENS.has(t)),
  },
  {
    category: 'secrets',
    test: (p) =>
      !ENV_EXAMPLE_PATTERN.test(p) &&
      /(^|\/)(\.env(\.|$)|\.git\/|secrets?\/)|\.(pem|key|p12|crt)$/i.test(p),
  },
  {
    category: 'ci-config',
    test: (p) => /(^|\/)(\.github\/workflows\/|\.gitlab-ci\.yml|Jenkinsfile|\.circleci\/)/i.test(p),
  },
];

function allocateDiffBudget(fileDiffs, highRiskFileSet, maxDiffLines) {
  const priorityRank = (d) => {
    if (highRiskFileSet.has(d.file)) return 0;
    return d.category === 'code' ? 1 : 2;
  };

  const ordered = [...fileDiffs].sort((a, b) => {
    const rankDiff = priorityRank(a) - priorityRank(b);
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

// Report ALL matching high-risk categories per file (no early break that hides secondary risks).
function matchHighRisk(files) {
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
      }
    }
  }
  return hits;
}

export async function computeReviewScope(
  ws,
  { withDiff = false, maxDiffLines = 600, snapshot = null } = {}
) {
  const snap =
    snapshot ||
    (await readWorkingTreeSnapshot(ws, {
      includeStats: true,
      includeDiff: withDiff,
      timeoutMs: 5000,
    }));
  if (!snap.ok) {
    const error =
      snap.reason === 'not-a-git-repo' || snap.reason === 'git-unavailable'
        ? 'Not a git repository or git unavailable'
        : snap.message || `Git snapshot failed (${snap.reason})`;
    return { error };
  }

  const changedFilesSet = new Set();
  const riskCheckSet = new Set();
  const untrackedFiles = [];

  for (const e of snap.entries) {
    if (!e.file) continue;
    if (e.category !== 'ignored') {
      changedFilesSet.add(e.file);
      riskCheckSet.add(e.file);
      if (e.untracked) untrackedFiles.push(e.file);
    } else if (e.origFile && e.origCategory !== 'ignored') {
      changedFilesSet.add(e.origFile);
    }
    if (e.origFile && e.origCategory !== 'ignored') {
      riskCheckSet.add(e.origFile);
    }
  }

  const changedFiles = Array.from(changedFilesSet).sort();
  const { ignoredFiles } = snap;
  const { addedLines: added, deletedLines: deleted } = snap.stats;
  const totalChangedLines = added + deleted;
  const highRiskHits = matchHighRisk(Array.from(riskCheckSet).sort());
  const highRiskFileSet = new Set(highRiskHits.map((h) => h.file));

  const fileScore = Math.max(0, changedFiles.length - 1);
  const lineScore = totalChangedLines > 0 ? Math.ceil(totalChangedLines / 100) : 0;
  // Score by unique high-risk files while preserving all risk categories in highRiskHits.
  const riskScore = highRiskFileSet.size * 3;
  const complexity = Math.min(10, fileScore + lineScore + riskScore);

  let route = 'dual-axis';
  if (complexity <= ROUTE_THRESHOLDS.singleAxisMax && highRiskHits.length === 0) {
    route = 'single-axis';
  } else if (complexity >= ROUTE_THRESHOLDS.highRiskMin || highRiskHits.length > 0) {
    route = 'dual-axis-high-risk';
  }

  const summary = {
    headExists: snap.headExists,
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

  const highRiskDiffSet = new Set(highRiskFileSet);
  for (const e of snap.entries) {
    if (e.origFile && highRiskFileSet.has(e.origFile)) {
      highRiskDiffSet.add(e.file);
    }
  }

  const budgeted = allocateDiffBudget(snap.fileDiffs, highRiskDiffSet, maxDiffLines);
  summary.diffTruncated = budgeted.diffTruncated;
  summary.diffTotalLines = budgeted.diffTotalLines;
  summary.diff = budgeted.diff;

  return summary;
}

function parseScopeArgs(argv) {
  const { values } = nodeParseArgs({
    args: argv,
    strict: true,
    allowPositionals: false,
    options: {
      cwd: { type: 'string' },
      'with-diff': { type: 'boolean', default: false },
      'max-diff-lines': { type: 'string' },
    },
  });
  const cwd = values.cwd ? path.resolve(values.cwd) : process.cwd();
  const maxDiffLines = values['max-diff-lines']
    ? Math.max(50, Number.parseInt(values['max-diff-lines'], 10) || 600)
    : 600;
  return { cwd, withDiff: Boolean(values['with-diff']), maxDiffLines };
}

if (isMainModule(import.meta.url)) {
  try {
    const opts = parseScopeArgs(process.argv.slice(2));
    const result = await computeReviewScope(opts.cwd, opts);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (result.error) process.exit(1);
  } catch (err) {
    process.stderr.write(`✗ ${err.message}\n`);
    process.exit(2);
  }
}
