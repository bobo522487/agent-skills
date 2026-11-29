// Host-agnostic stop boundary gate (sync for CLI hooks, async for long-lived hosts like DSH).
// Zero host-specific path probing; accepts injected stateStore & bypassReason.

import { execFile, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  isEffectiveCodeChange,
  parsePorcelainZ,
  readUntrackedFile,
  readWorkingTreeDiff,
  readWorkingTreeDiffAsync,
  runGit,
  runGitAsync,
} from './lib/git-status.mjs';

const DEFAULT_MAX_CONTINUES = 2;

export function createFileStateStore(stateFile) {
  return {
    persistent: Boolean(stateFile),
    get() {
      if (!stateFile) return { count: 0, contentHash: '' };
      try {
        const data = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        const count = Number.isInteger(data?.count) && data.count >= 0 ? data.count : 0;
        const contentHash = typeof data?.contentHash === 'string' ? data.contentHash : '';
        return { count, contentHash };
      } catch {
        return { count: 0, contentHash: '' };
      }
    },
    set(state) {
      if (!stateFile) return;
      try {
        fs.mkdirSync(path.dirname(stateFile), { recursive: true });
        fs.writeFileSync(stateFile, JSON.stringify(state), 'utf8');
      } catch {
        // fail-open
      }
    },
    clear() {
      if (!stateFile) return;
      try {
        fs.rmSync(stateFile, { force: true });
      } catch {
        // fail-open
      }
    },
  };
}

export function createMemoryStateStore() {
  let current = null;
  return {
    persistent: true,
    get() {
      return current ? { ...current } : { count: 0, contentHash: '' };
    },
    set(state) {
      current = { count: state.count, contentHash: state.contentHash };
    },
    clear() {
      current = null;
    },
  };
}

function hashWorkspacePayload(ws, rawStatus, entries, diffOutputs) {
  const hash = crypto.createHash('sha256');
  hash.update(rawStatus);
  hash.update('\0');

  for (const diffOut of diffOutputs) {
    hash.update(diffOut);
    hash.update('\0');
  }

  const untrackedCode = entries
    .filter((e) => e.untracked && isEffectiveCodeChange(e.file))
    .map((e) => e.file)
    .sort();

  for (const rel of untrackedCode) {
    hash.update('\0');
    hash.update(rel);
    hash.update('\0');
    const fileRes = readUntrackedFile(ws, rel);
    if (fileRes.kind === 'text' || fileRes.kind === 'binary') {
      hash.update(fileRes.buffer);
    } else if (fileRes.kind === 'oversized') {
      hash.update(`${fileRes.size}:${fileRes.mtimeMs}`);
    } else {
      hash.update('missing');
    }
  }

  return hash.digest('hex').slice(0, 16);
}

export function inspectWorkspaceChanges(ws) {
  const statusRes = runGit(ws, ['status', '--porcelain=v1', '-z', '-uall'], { timeout: 3000 });
  if (statusRes.error || statusRes.status !== 0) {
    return { hasCodeChanges: true, contentHash: '' };
  }

  const rawStatus = statusRes.stdout || '';
  const entries = parsePorcelainZ(rawStatus);
  if (entries.length === 0) {
    return { hasCodeChanges: false, contentHash: '' };
  }

  const hasCodeChanges = entries.some(
    (e) => isEffectiveCodeChange(e.file) || isEffectiveCodeChange(e.origFile)
  );
  if (!hasCodeChanges) {
    return { hasCodeChanges: false, contentHash: '' };
  }

  const tree = readWorkingTreeDiff(ws, { withNumstat: false, withDiff: true, timeout: 3000 });
  return {
    hasCodeChanges: true,
    contentHash: hashWorkspacePayload(ws, rawStatus, entries, tree.diffOutputs),
  };
}

export async function inspectWorkspaceChangesAsync(ws) {
  const statusRes = await runGitAsync(ws, ['status', '--porcelain=v1', '-z', '-uall'], { timeout: 3000 });
  if (statusRes.error || statusRes.status !== 0) {
    return { hasCodeChanges: true, contentHash: '' };
  }

  const rawStatus = statusRes.stdout || '';
  const entries = parsePorcelainZ(rawStatus);
  if (entries.length === 0) {
    return { hasCodeChanges: false, contentHash: '' };
  }

  const hasCodeChanges = entries.some(
    (e) => isEffectiveCodeChange(e.file) || isEffectiveCodeChange(e.origFile)
  );
  if (!hasCodeChanges) {
    return { hasCodeChanges: false, contentHash: '' };
  }

  const tree = await readWorkingTreeDiffAsync(ws, { withNumstat: false, withDiff: true, timeout: 3000 });
  return {
    hasCodeChanges: true,
    contentHash: hashWorkspacePayload(ws, rawStatus, entries, tree.diffOutputs),
  };
}

export function resolveExecBin(bin, platform = process.platform) {
  if (platform !== 'win32') return bin;
  if (bin === 'bun') return 'bun.exe';
  if (bin === 'npm' || bin === 'pnpm' || bin === 'yarn') return `${bin}.cmd`;
  return bin;
}

export function detectRunner(ws, pkg) {
  const pmField = typeof pkg?.packageManager === 'string' ? pkg.packageManager.split('@')[0] : '';
  let runner = '';
  if (['pnpm', 'yarn', 'bun', 'npm'].includes(pmField)) {
    runner = pmField;
  } else if (fs.existsSync(path.join(ws, 'pnpm-lock.yaml'))) {
    runner = 'pnpm';
  } else if (fs.existsSync(path.join(ws, 'yarn.lock'))) {
    runner = 'yarn';
  } else if (fs.existsSync(path.join(ws, 'bun.lock')) || fs.existsSync(path.join(ws, 'bun.lockb'))) {
    runner = 'bun';
  } else {
    runner = 'npm';
  }

  switch (runner) {
    case 'pnpm':
      return { bin: 'pnpm', args: ['run', '--silent', 'lint:boundaries'] };
    case 'yarn':
      return { bin: 'yarn', args: ['--silent', 'run', 'lint:boundaries'] };
    case 'bun':
      return { bin: 'bun', args: ['run', '--silent', 'lint:boundaries'] };
    default:
      return { bin: 'npm', args: ['run', '-s', 'lint:boundaries'] };
  }
}

function readBoundaryPackage(cwd) {
  const pkgPath = path.join(cwd, 'package.json');
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch {
    return { ok: false, reason: 'no-package-json' };
  }
  if (!pkg?.scripts || typeof pkg.scripts['lint:boundaries'] !== 'string') {
    return { ok: false, reason: 'no-lint-boundaries-script' };
  }
  return { ok: true, pkg };
}

function evaluateCounterGate({ hasCodeChanges, contentHash, stateStore, isFreshTurn, maxContinues }) {
  if (!hasCodeChanges) {
    stateStore.clear();
    return { done: true, result: { decision: 'allow', reason: 'no-code-changes' } };
  }

  const prevState = stateStore.get();
  let effectiveCount = prevState.count;

  if (effectiveCount >= maxContinues) {
    const isFreshUserTurnWithEdits =
      isFreshTurn && Boolean(contentHash) && contentHash !== prevState.contentHash;
    if (!isFreshUserTurnWithEdits) {
      if (contentHash && contentHash !== prevState.contentHash) {
        stateStore.set({ count: effectiveCount, contentHash });
      }
      return { done: true, result: { decision: 'allow', reason: 'max-continues-reached', contentHash } };
    }
    effectiveCount = 0;
  }

  return { done: false, effectiveCount, contentHash };
}

function finalizeRunnerResult({ res, bin, stateStore, isHookRetry, effectiveCount, maxContinues, contentHash }) {
  if (res.error) {
    return {
      decision: 'allow',
      reason: 'runner-error',
      runner: bin,
      error: res.error.code || res.error.message || 'unknown error',
    };
  }

  if (res.status === 0) {
    stateStore.clear();
    return { decision: 'allow', reason: 'passed', runner: bin, contentHash };
  }

  if (!stateStore.persistent && isHookRetry) {
    return { decision: 'allow', reason: 'stateless-retry-guard', runner: bin, contentHash };
  }

  const nextCount = effectiveCount + 1;
  stateStore.set({ count: nextCount, contentHash });

  const combined = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
  const excerpt = combined.split(/\r?\n/).slice(0, 30).join('\n');
  const message = excerpt
    ? `[SDD Forge] ${bin} lint:boundaries 未通过（第 ${nextCount}/${maxContinues} 次拦截，请修复后重跑；满 ${maxContinues} 轮仍失败请停止盲修并建议 /rewind）：\n${excerpt}`
    : `[SDD Forge] ${bin} lint:boundaries 未通过（第 ${nextCount}/${maxContinues} 次拦截，请修复后重跑）。`;

  return {
    decision: 'continue',
    reason: message,
    runner: bin,
    count: nextCount,
    maxContinues,
    contentHash,
  };
}

function runCommandAsync(execBin, args, cwd) {
  return new Promise((resolve) => {
    execFile(
      execBin,
      args,
      { cwd, encoding: 'utf8', timeout: 15000, windowsHide: true, shell: process.platform === 'win32' },
      (error, stdout = '', stderr = '') => {
        if (!error) {
          resolve({ status: 0, stdout, stderr, error: null });
          return;
        }
        const status = typeof error.code === 'number' ? error.code : 1;
        const execError = typeof error.code === 'string' || error.killed ? error : null;
        resolve({ status, stdout, stderr, error: execError });
      }
    );
  });
}

export function evaluateStopGate({
  cwd,
  stateStore = createMemoryStateStore(),
  isFreshTurn = false,
  isHookRetry = false,
  bypassReason = '',
  maxContinues = DEFAULT_MAX_CONTINUES,
} = {}) {
  if (!cwd) return { decision: 'allow', reason: 'no-workspace' };
  if (bypassReason) {
    return { decision: 'allow', bypassed: true, bypassReason };
  }

  // O(1) short-circuit before scanning git status / diff / SHA-256.
  const pkgCheck = readBoundaryPackage(cwd);
  if (!pkgCheck.ok) {
    return { decision: 'allow', reason: pkgCheck.reason };
  }

  const { hasCodeChanges, contentHash } = inspectWorkspaceChanges(cwd);
  const gate = evaluateCounterGate({ hasCodeChanges, contentHash, stateStore, isFreshTurn, maxContinues });
  if (gate.done) return gate.result;

  const { bin, args } = detectRunner(cwd, pkgCheck.pkg);
  const res = spawnSync(resolveExecBin(bin), args, {
    cwd,
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
    shell: process.platform === 'win32',
  });

  return finalizeRunnerResult({
    res,
    bin,
    stateStore,
    isHookRetry,
    effectiveCount: gate.effectiveCount,
    maxContinues,
    contentHash: gate.contentHash,
  });
}

export async function evaluateStopGateAsync({
  cwd,
  stateStore = createMemoryStateStore(),
  isFreshTurn = false,
  isHookRetry = false,
  bypassReason = '',
  maxContinues = DEFAULT_MAX_CONTINUES,
} = {}) {
  if (!cwd) return { decision: 'allow', reason: 'no-workspace' };
  if (bypassReason) {
    return { decision: 'allow', bypassed: true, bypassReason };
  }

  const pkgCheck = readBoundaryPackage(cwd);
  if (!pkgCheck.ok) {
    return { decision: 'allow', reason: pkgCheck.reason };
  }

  const { hasCodeChanges, contentHash } = await inspectWorkspaceChangesAsync(cwd);
  const gate = evaluateCounterGate({ hasCodeChanges, contentHash, stateStore, isFreshTurn, maxContinues });
  if (gate.done) return gate.result;

  const { bin, args } = detectRunner(cwd, pkgCheck.pkg);
  const res = await runCommandAsync(resolveExecBin(bin), args, cwd);

  return finalizeRunnerResult({
    res,
    bin,
    stateStore,
    isHookRetry,
    effectiveCount: gate.effectiveCount,
    maxContinues,
    contentHash: gate.contentHash,
  });
}
