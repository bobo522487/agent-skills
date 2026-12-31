// Host-agnostic async stop boundary gate (single track for both CLI hooks and long-lived hosts like DSH).
// Delegates config/scaffolding/glob matching to core/lib/gate-config.mjs and optionally appends
// opt-in loop telemetry (.scratch/loop-log.jsonl) when telemetry: true is configured.

import fs from 'node:fs';
import path from 'node:path';
import {
  resolveGatePlan,
  resolveMatchingScopedSpecs,
  scaffoldGateConfig,
} from './lib/gate-config.mjs';
import { readWorkingTreeSnapshot } from './lib/git-status.mjs';
import { execFileAsync } from './lib/process-runner.mjs';

const DEFAULT_MAX_CONTINUES = 2;
const DEFAULT_COMMAND_TIMEOUT_MS = 15000;
const VALID_TURN_PHASES = new Set(['fresh-turn', 'hook-retry', 'unknown']);

const STATELESS_STORE = Object.freeze({
  stateful: false,
  get: () => ({ count: 0, contentHash: '' }),
  set: () => {},
  clear: () => {},
});

export { scaffoldGateConfig };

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

function extractChangedFilesFromSnapshot(snapshot) {
  if (!snapshot?.ok || !Array.isArray(snapshot.entries)) return [];
  const files = new Set();
  for (const entry of snapshot.entries) {
    if (entry?.file) files.add(String(entry.file).replace(/\\/g, '/'));
    if (entry?.origFile) files.add(String(entry.origFile).replace(/\\/g, '/'));
  }
  return [...files];
}

function evaluateCounterGate({ hasCodeChanges, contentHash, stateStore, turnPhase, maxContinues }) {
  if (!hasCodeChanges) {
    stateStore.clear();
    return { done: true, result: { decision: 'allow', status: 'no-code-changes', reason: 'no-code-changes' } };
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
      return {
        done: true,
        result: { decision: 'allow', status: 'max-continues-reached', reason: 'max-continues-reached', contentHash },
      };
    }
    effectiveCount = 0;
  }

  return { done: false, effectiveCount, contentHash };
}

function formatStepLabel(bin, label) {
  if (!label || label === 'lint:boundaries') return `${bin} lint:boundaries`;
  return label;
}

function appendLoopTelemetry(cwd, enabled, record) {
  if (!enabled || !cwd) return;
  try {
    const scratchDir = path.join(cwd, '.scratch');
    fs.mkdirSync(scratchDir, { recursive: true });
    const logPath = path.join(scratchDir, 'loop-log.jsonl');
    fs.appendFileSync(logPath, `${JSON.stringify({ ts: new Date().toISOString(), ...record })}\n`, 'utf8');
  } catch {
    // Telemetry is best-effort and must never break gate execution.
  }
}

function finalizeFailureResult({
  res,
  bin,
  label,
  fixHint = '',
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
    const detail = `[SDD Forge] ${formatStepLabel(bin, label)} 执行异常：${errorMessage}`;
    if (!failOnRunnerError) {
      return {
        decision: 'allow',
        status: 'runner-error',
        reason: 'runner-error',
        detail,
        runner: bin,
        error: errorMessage,
      };
    }
    return {
      decision: 'continue',
      status: 'runner-error',
      reason: detail,
      detail,
      runner: bin,
      error: errorMessage,
    };
  }

  if (!stateStore.stateful && turnPhase === 'hook-retry') {
    return {
      decision: 'allow',
      status: 'max-continues-reached',
      reason: 'stateless-retry-guard',
      runner: bin,
      contentHash,
    };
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
  const hintLine = fixHint ? `\n修复指引：${fixHint}` : '';
  const message = excerpt
    ? `[SDD Forge] ${stepName} 未通过（第 ${nextCount}/${maxContinues} 次拦截，${guidance}）：${hintLine}\n${excerpt}`
    : `[SDD Forge] ${stepName} 未通过（第 ${nextCount}/${maxContinues} 次拦截，${guidance}）。${hintLine}`;

  return {
    decision: 'continue',
    status: 'failed',
    reason: message,
    detail: message,
    runner: bin,
    ...(fixHint ? { fixHint } : {}),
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
  gateField = 'gate',
  snapshot = null,
  commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  maxContinues = DEFAULT_MAX_CONTINUES,
  commandRunner = defaultCommandRunner,
} = {}) {
  if (!cwd) return { decision: 'allow', status: 'no-workspace', reason: 'no-workspace' };
  if (bypassReason) {
    return { decision: 'allow', status: 'bypassed', bypassed: true, bypassReason };
  }

  // O(1) short-circuit before scanning git status / diff / SHA-256.
  const gatePlan = await resolveGatePlan(cwd, gateField);
  if (!gatePlan.ok) {
    return { decision: 'allow', status: 'unconfigured', reason: gatePlan.reason };
  }

  const effectiveStore = resolveStateStore(stateStore);
  const phase = normalizeTurnPhase(turnPhase);
  const effectiveMaxContinues = resolveMaxContinues(maxContinues);

  const snap = forceGate
    ? snapshot || { ok: true, entries: [], hasEffectiveCodeChanges: true, contentHash: 'ci-force-gate' }
    : snapshot || (await readWorkingTreeSnapshot(cwd, { includeFingerprint: true, timeoutMs: 3000 }));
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

  const changedFiles = extractChangedFilesFromSnapshot(snap);
  const scopedSpecs = resolveMatchingScopedSpecs(gatePlan.scopedRules || [], changedFiles);
  const effectiveSpecs = [...gatePlan.specs, ...scopedSpecs];
  if (effectiveSpecs.length === 0) {
    effectiveStore.clear();
    return {
      decision: 'allow',
      status: 'no-scoped-match',
      reason: 'no-scoped-match',
      contentHash: gate.contentHash,
    };
  }

  const startedAt = Date.now();
  let lastBin = effectiveSpecs[0].bin;
  for (const spec of effectiveSpecs) {
    lastBin = spec.bin;
    const res = await runGateStep(spec, cwd, commandRunner, commandTimeoutMs);
    if (res.error || res.status !== 0) {
      const failure = finalizeFailureResult({
        res,
        bin: spec.bin,
        label: spec.label,
        fixHint: spec.fixHint || '',
        stateStore: effectiveStore,
        turnPhase: phase,
        effectiveCount: gate.effectiveCount,
        maxContinues: effectiveMaxContinues,
        contentHash: gate.contentHash,
        failOnRunnerError: forceGate,
      });
      appendLoopTelemetry(cwd, gatePlan.telemetry, {
        gateField,
        decision: failure.decision,
        status: failure.status,
        runner: spec.bin,
        label: spec.label,
        durationMs: Date.now() - startedAt,
        count: failure.count ?? gate.effectiveCount,
        maxContinues: effectiveMaxContinues,
        scopedCount: scopedSpecs.length,
        ...(spec.fixHint ? { fixHint: spec.fixHint } : {}),
      });
      return failure;
    }
  }

  effectiveStore.clear();
  appendLoopTelemetry(cwd, gatePlan.telemetry, {
    gateField,
    decision: 'allow',
    status: 'passed',
    runner: lastBin,
    durationMs: Date.now() - startedAt,
    scopedCount: scopedSpecs.length,
  });
  return {
    decision: 'allow',
    status: 'passed',
    reason: 'passed',
    runner: lastBin,
    scopedCount: scopedSpecs.length,
    contentHash: gate.contentHash,
  };
}
