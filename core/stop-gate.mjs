// Host-agnostic async stop boundary gate (single track for both CLI hooks and long-lived hosts like DSH).
// Zero host-specific path probing; accepts injected stateStore, turnPhase, bypassReason, and commandRunner.

import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { readWorkingTreeSnapshot } from './lib/git-status.mjs';

const DEFAULT_MAX_CONTINUES = 2;
const DEFAULT_COMMAND_TIMEOUT_MS = 15000;
const DEFAULT_COMMAND_MAX_BUFFER = 10 * 1024 * 1024;
const VALID_TURN_PHASES = new Set(['fresh-turn', 'hook-retry', 'unknown']);

const STATELESS_STORE = Object.freeze({
  stateful: false,
  get: () => ({ count: 0, contentHash: '' }),
  set: () => {},
  clear: () => {},
});

export function createMemoryStateStore() {
  let current = null;
  return {
    stateful: true,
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

function normalizeTurnPhase(turnPhase) {
  return VALID_TURN_PHASES.has(turnPhase) ? turnPhase : 'unknown';
}

function resolveStateStore(stateStore) {
  if (stateStore == null) return STATELESS_STORE;
  return stateStore;
}

function resolveMaxContinues(maxContinues) {
  return Number.isInteger(maxContinues) && maxContinues > 0 ? maxContinues : DEFAULT_MAX_CONTINUES;
}

function resolveExecBin(bin, platform = process.platform) {
  if (platform !== 'win32') return bin;
  if (bin === 'bun') return 'bun.exe';
  if (bin === 'npm' || bin === 'pnpm' || bin === 'yarn') return `${bin}.cmd`;
  return bin;
}

async function fileExists(targetPath) {
  try {
    await fsp.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function detectRunner(ws, pkg) {
  const pmField = typeof pkg?.packageManager === 'string' ? pkg.packageManager.split('@')[0] : '';
  let runner = '';
  if (['pnpm', 'yarn', 'bun', 'npm'].includes(pmField)) {
    runner = pmField;
  } else if (await fileExists(path.join(ws, 'pnpm-lock.yaml'))) {
    runner = 'pnpm';
  } else if (await fileExists(path.join(ws, 'yarn.lock'))) {
    runner = 'yarn';
  } else if (
    (await fileExists(path.join(ws, 'bun.lock'))) ||
    (await fileExists(path.join(ws, 'bun.lockb')))
  ) {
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

async function readBoundaryPackage(cwd) {
  const pkgPath = path.join(cwd, 'package.json');
  let pkg;
  try {
    pkg = JSON.parse(await fsp.readFile(pkgPath, 'utf8'));
  } catch {
    return { ok: false, reason: 'no-package-json' };
  }
  if (!pkg?.scripts || typeof pkg.scripts['lint:boundaries'] !== 'string') {
    return { ok: false, reason: 'no-lint-boundaries-script' };
  }
  return { ok: true, pkg };
}

function evaluateCounterGate({ hasCodeChanges, contentHash, stateStore, turnPhase, maxContinues }) {
  if (!hasCodeChanges) {
    stateStore.clear();
    return { done: true, result: { decision: 'allow', reason: 'no-code-changes' } };
  }

  const prevState = stateStore.get();
  let effectiveCount = prevState.count;

  if (effectiveCount >= maxContinues) {
    const isFreshUserTurnWithEdits =
      turnPhase === 'fresh-turn' && Boolean(contentHash) && contentHash !== prevState.contentHash;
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

function finalizeRunnerResult({ res, bin, stateStore, turnPhase, effectiveCount, maxContinues, contentHash }) {
  if (res.error) {
    const errorMessage =
      typeof res.error === 'string'
        ? res.error
        : res.error.code || res.error.message || 'unknown error';
    return {
      decision: 'allow',
      reason: 'runner-error',
      runner: bin,
      error: errorMessage,
    };
  }

  if (res.status === 0) {
    stateStore.clear();
    return { decision: 'allow', reason: 'passed', runner: bin, contentHash };
  }

  if (!stateStore.stateful && turnPhase === 'hook-retry') {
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

function defaultCommandRunner({ execBin, args, cwd }) {
  return new Promise((resolve) => {
    execFile(
      execBin,
      args,
      {
        cwd,
        encoding: 'utf8',
        timeout: DEFAULT_COMMAND_TIMEOUT_MS,
        maxBuffer: DEFAULT_COMMAND_MAX_BUFFER,
        windowsHide: true,
        shell: process.platform === 'win32',
      },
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

export async function evaluateStopGate({
  cwd,
  stateStore,
  turnPhase = 'unknown',
  bypassReason = '',
  maxContinues = DEFAULT_MAX_CONTINUES,
  commandRunner = defaultCommandRunner,
} = {}) {
  if (!cwd) return { decision: 'allow', reason: 'no-workspace' };
  if (bypassReason) {
    return { decision: 'allow', bypassed: true, bypassReason };
  }

  // O(1) short-circuit before scanning git status / diff / SHA-256.
  const pkgCheck = await readBoundaryPackage(cwd);
  if (!pkgCheck.ok) {
    return { decision: 'allow', reason: pkgCheck.reason };
  }

  const effectiveStore = resolveStateStore(stateStore);
  const phase = normalizeTurnPhase(turnPhase);
  const effectiveMaxContinues = resolveMaxContinues(maxContinues);

  const snap = await readWorkingTreeSnapshot(cwd, { includeFingerprint: true, timeoutMs: 3000 });
  const hasCodeChanges = snap.ok ? snap.hasEffectiveCodeChanges : true;
  const contentHash = snap.ok ? snap.contentHash : '';
  const gate = evaluateCounterGate({
    hasCodeChanges,
    contentHash,
    stateStore: effectiveStore,
    turnPhase: phase,
    maxContinues: effectiveMaxContinues,
  });
  if (gate.done) return gate.result;

  const { bin, args } = await detectRunner(cwd, pkgCheck.pkg);
  const execBin = resolveExecBin(bin);
  let res;
  try {
    res = await commandRunner({ bin, execBin, args, cwd });
  } catch (error) {
    res = { status: 1, stdout: '', stderr: '', error };
  }
  if (!res || typeof res !== 'object') {
    res = { status: 1, stdout: '', stderr: '', error: new Error('commandRunner returned empty result') };
  }

  return finalizeRunnerResult({
    res,
    bin,
    stateStore: effectiveStore,
    turnPhase: phase,
    effectiveCount: gate.effectiveCount,
    maxContinues: effectiveMaxContinues,
    contentHash: gate.contentHash,
  });
}
