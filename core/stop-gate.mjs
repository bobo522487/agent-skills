// Host-agnostic async stop boundary gate (single track for both CLI hooks and long-lived hosts like DSH).
// Supports configurable fail-fast multi-command gates (.sdd-forge.json or package.json#sddForge.gate)
// with fallback to package.json scripts["lint:boundaries"].

import fsp from 'node:fs/promises';
import path from 'node:path';
import { execFileAsync } from './lib/process-runner.mjs';
import { readWorkingTreeSnapshot } from './lib/git-status.mjs';

const DEFAULT_MAX_CONTINUES = 2;
const DEFAULT_COMMAND_TIMEOUT_MS = 15000;
const VALID_TURN_PHASES = new Set(['fresh-turn', 'hook-retry', 'unknown']);

const RUNNER_SPECS = {
  pnpm: { bin: 'pnpm', args: ['run', '--silent', 'lint:boundaries'] },
  yarn: { bin: 'yarn', args: ['--silent', 'run', 'lint:boundaries'] },
  bun: { bin: 'bun', args: ['run', '--silent', 'lint:boundaries'] },
  npm: { bin: 'npm', args: ['run', '-s', 'lint:boundaries'] },
};

const LOCKFILE_RUNNERS = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
];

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
  return stateStore == null ? STATELESS_STORE : stateStore;
}

function resolveMaxContinues(maxContinues) {
  return Number.isInteger(maxContinues) && maxContinues > 0 ? maxContinues : DEFAULT_MAX_CONTINUES;
}

async function fileExists(targetPath) {
  try {
    await fsp.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function readJsonFile(filePath) {
  try {
    const parsed = JSON.parse(await fsp.readFile(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function normalizeGateEntry(entry) {
  if (Array.isArray(entry) && entry.length > 0 && entry.every((part) => typeof part === 'string')) {
    const bin = entry[0].trim();
    if (!bin) return null;
    const args = entry.slice(1);
    return { bin, args, label: [bin, ...args].join(' ') };
  }
  if (entry && typeof entry === 'object' && typeof entry.bin === 'string' && entry.bin.trim()) {
    const bin = entry.bin.trim();
    const args = Array.isArray(entry.args)
      ? entry.args.filter((part) => typeof part === 'string')
      : [];
    const label =
      typeof entry.label === 'string' && entry.label.trim()
        ? entry.label.trim()
        : [bin, ...args].join(' ');
    return { bin, args, label };
  }
  return null;
}

function parseGateSpecs(rawGate) {
  if (!Array.isArray(rawGate)) return [];
  return rawGate.map(normalizeGateEntry).filter(Boolean);
}

async function detectRunner(ws, pkg) {
  const pmField = typeof pkg?.packageManager === 'string' ? pkg.packageManager.split('@')[0] : '';
  if (pmField in RUNNER_SPECS) return RUNNER_SPECS[pmField];

  for (const [lockfile, runner] of LOCKFILE_RUNNERS) {
    if (await fileExists(path.join(ws, lockfile))) return RUNNER_SPECS[runner];
  }
  return RUNNER_SPECS.npm;
}

async function resolveGatePlan(cwd) {
  const repoConfig = await readJsonFile(path.join(cwd, '.sdd-forge.json'));
  const repoGate = parseGateSpecs(repoConfig?.gate);
  if (repoGate.length > 0) {
    return { ok: true, specs: repoGate };
  }

  const pkg = await readJsonFile(path.join(cwd, 'package.json'));
  if (!pkg) {
    return { ok: false, reason: 'no-package-json' };
  }

  const pkgGate = parseGateSpecs(pkg?.sddForge?.gate);
  if (pkgGate.length > 0) {
    return { ok: true, specs: pkgGate };
  }

  if (!pkg?.scripts || typeof pkg.scripts['lint:boundaries'] !== 'string') {
    return { ok: false, reason: 'no-lint-boundaries-script' };
  }

  const runner = await detectRunner(cwd, pkg);
  return { ok: true, specs: [{ ...runner, label: 'lint:boundaries' }] };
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

function formatStepLabel(bin, label) {
  if (!label || label === 'lint:boundaries') return `${bin} lint:boundaries`;
  return label;
}

function finalizeFailureResult({
  res,
  bin,
  label,
  stateStore,
  turnPhase,
  effectiveCount,
  maxContinues,
  contentHash,
  failOnRunnerError = false,
}) {
  if (res.error) {
    const errorMessage =
      typeof res.error === 'string'
        ? res.error
        : res.error.code || res.error.message || 'unknown error';
    if (!failOnRunnerError) {
      return {
        decision: 'allow',
        reason: 'runner-error',
        runner: bin,
        error: errorMessage,
      };
    }
    return {
      decision: 'continue',
      reason: `[SDD Forge] ${formatStepLabel(bin, label)} 执行异常：${errorMessage}`,
      runner: bin,
      error: errorMessage,
    };
  }

  if (!stateStore.stateful && turnPhase === 'hook-retry') {
    return { decision: 'allow', reason: 'stateless-retry-guard', runner: bin, contentHash };
  }

  const nextCount = effectiveCount + 1;
  stateStore.set({ count: nextCount, contentHash });

  const stepName = formatStepLabel(bin, label);
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
  const excerpt = combined.split(/\r?\n/).slice(0, 30).join('\n');
  const guidance =
    nextCount >= maxContinues
      ? `已达 ${maxContinues} 轮上限，停止沿同一前提盲修：先用一句话写出前 ${maxContinues} 轮共享的隐含前提并推翻它，或直接 /rewind`
      : `请修复后重跑；满 ${maxContinues} 轮仍失败请先推翻共享前提或 /rewind`;
  const message = excerpt
    ? `[SDD Forge] ${stepName} 未通过（第 ${nextCount}/${maxContinues} 次拦截，${guidance}）：\n${excerpt}`
    : `[SDD Forge] ${stepName} 未通过（第 ${nextCount}/${maxContinues} 次拦截，${guidance}）。`;

  return {
    decision: 'continue',
    reason: message,
    runner: bin,
    count: nextCount,
    maxContinues,
    contentHash,
  };
}

function defaultCommandRunner({ bin, args, cwd, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS }) {
  return execFileAsync(bin, args, {
    cwd,
    timeout: timeoutMs,
  });
}

async function runGateStep(spec, cwd, commandRunner, commandTimeoutMs) {
  try {
    const res = await commandRunner({
      bin: spec.bin,
      args: spec.args,
      cwd,
      label: spec.label,
      timeoutMs: commandTimeoutMs,
    });
    if (res && typeof res === 'object') return res;
    return { status: 1, stdout: '', stderr: '', error: new Error('commandRunner returned empty result') };
  } catch (error) {
    return { status: 1, stdout: '', stderr: '', error };
  }
}

export async function evaluateStopGate({
  cwd,
  stateStore,
  turnPhase = 'unknown',
  bypassReason = '',
  forceGate = false,
  commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  maxContinues = DEFAULT_MAX_CONTINUES,
  commandRunner = defaultCommandRunner,
} = {}) {
  if (!cwd) return { decision: 'allow', reason: 'no-workspace' };
  if (bypassReason) {
    return { decision: 'allow', bypassed: true, bypassReason };
  }

  // O(1) short-circuit before scanning git status / diff / SHA-256.
  const gatePlan = await resolveGatePlan(cwd);
  if (!gatePlan.ok) {
    return { decision: 'allow', reason: gatePlan.reason };
  }

  const effectiveStore = resolveStateStore(stateStore);
  const phase = normalizeTurnPhase(turnPhase);
  const effectiveMaxContinues = resolveMaxContinues(maxContinues);

  const snap = forceGate
    ? { ok: true, hasEffectiveCodeChanges: true, contentHash: 'ci-force-gate' }
    : await readWorkingTreeSnapshot(cwd, { includeFingerprint: true, timeoutMs: 3000 });
  const hasCodeChanges = forceGate ? true : snap.ok ? snap.hasEffectiveCodeChanges : true;
  const contentHash = snap.ok ? snap.contentHash : '';
  const gate = evaluateCounterGate({
    hasCodeChanges,
    contentHash,
    stateStore: effectiveStore,
    turnPhase: phase,
    maxContinues: effectiveMaxContinues,
  });
  if (gate.done) return gate.result;

  let lastBin = gatePlan.specs[0].bin;
  for (const spec of gatePlan.specs) {
    lastBin = spec.bin;
    const res = await runGateStep(spec, cwd, commandRunner, commandTimeoutMs);
    if (res.error || res.status !== 0) {
      return finalizeFailureResult({
        res,
        bin: spec.bin,
        label: spec.label,
        stateStore: effectiveStore,
        turnPhase: phase,
        effectiveCount: gate.effectiveCount,
        maxContinues: effectiveMaxContinues,
        contentHash: gate.contentHash,
        failOnRunnerError: forceGate,
      });
    }
  }

  effectiveStore.clear();
  return { decision: 'allow', reason: 'passed', runner: lastBin, contentHash: gate.contentHash };
}
