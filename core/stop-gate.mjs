// Host-agnostic async stop boundary gate (single track for both CLI hooks and long-lived hosts like DSH).
// Supports configurable fail-fast multi-command gates (.sdd-forge.json or package.json#sddForge.gate),
// path-scoped conditional sensors (scopedGates), fixHint guidance, and lint:boundaries fallback.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { execFileAsync } from './lib/process-runner.mjs';
import { readWorkingTreeSnapshot } from './lib/git-status.mjs';

const DEFAULT_MAX_CONTINUES = 2;
const DEFAULT_COMMAND_TIMEOUT_MS = 15000;
const VALID_TURN_PHASES = new Set(['fresh-turn', 'hook-retry', 'unknown']);

const NODE_PM_RUNNERS = Object.freeze({
  pnpm: (script) => ['pnpm', 'run', '--silent', script],
  yarn: (script) => ['yarn', '--silent', 'run', script],
  bun: (script) => ['bun', 'run', '--silent', script],
  npm: (script) => ['npm', 'run', '-s', script],
});

const NODE_LOCKFILES = Object.freeze([
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
]);

const NODE_GATE_SCRIPT_CANDIDATES = Object.freeze(['lint:boundaries', 'typecheck', 'lint', 'test']);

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

function normalizeGateEntry(entry, inheritedFixHint = '') {
  const defaultHint = typeof inheritedFixHint === 'string' ? inheritedFixHint.trim() : '';
  if (Array.isArray(entry) && entry.length > 0 && entry.every((part) => typeof part === 'string')) {
    const bin = entry[0].trim();
    if (!bin) return null;
    const args = entry.slice(1);
    return {
      bin,
      args,
      label: [bin, ...args].join(' '),
      ...(defaultHint ? { fixHint: defaultHint } : {}),
    };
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
    const fixHint =
      typeof entry.fixHint === 'string' && entry.fixHint.trim()
        ? entry.fixHint.trim()
        : defaultHint;
    return {
      bin,
      args,
      label,
      ...(fixHint ? { fixHint } : {}),
    };
  }
  return null;
}

function parseGateSpecs(rawGate, inheritedFixHint = '') {
  if (!Array.isArray(rawGate)) return [];
  return rawGate.map((entry) => normalizeGateEntry(entry, inheritedFixHint)).filter(Boolean);
}

function globToRegExp(pattern) {
  const normalized = String(pattern || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  let regex = '^';
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i];
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          regex += '(?:.*/)?';
          i += 2;
        } else {
          regex += '.*';
          i += 1;
        }
      } else {
        regex += '[^/]*';
      }
    } else if (ch === '?') {
      regex += '[^/]';
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
  }
  regex += '$';
  return new RegExp(regex);
}

function parseScopedGates(rawScoped) {
  if (!Array.isArray(rawScoped)) return [];
  const rules = [];
  for (const item of rawScoped) {
    if (!item || typeof item !== 'object') continue;
    const rawPatterns = Array.isArray(item.match)
      ? item.match.filter((p) => typeof p === 'string' && p.trim())
      : typeof item.match === 'string' && item.match.trim()
        ? [item.match.trim()]
        : [];
    if (rawPatterns.length === 0) continue;
    const fixHint = typeof item.fixHint === 'string' ? item.fixHint.trim() : '';
    const specs = parseGateSpecs(item.run, fixHint);
    if (specs.length === 0) continue;
    rules.push({
      matchers: rawPatterns.map(globToRegExp),
      specs,
    });
  }
  return rules;
}

function resolveMatchingScopedSpecs(scopedRules, changedFiles) {
  if (!scopedRules.length || !changedFiles.length) return [];
  const matched = [];
  const seen = new Set();
  for (const rule of scopedRules) {
    const hits = changedFiles.some((file) => rule.matchers.some((re) => re.test(file)));
    if (!hits) continue;
    for (const spec of rule.specs) {
      const key = JSON.stringify([spec.bin, spec.args]);
      if (seen.has(key)) continue;
      seen.add(key);
      matched.push(spec);
    }
  }
  return matched;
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

function readJsonSafeSync(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function detectNodePackageManagerSync(repoRoot, pkg) {
  const pmField = typeof pkg?.packageManager === 'string' ? pkg.packageManager.split('@')[0] : '';
  if (pmField in NODE_PM_RUNNERS) return pmField;
  for (const [lockfile, pm] of NODE_LOCKFILES) {
    if (fs.existsSync(path.join(repoRoot, lockfile))) return pm;
  }
  return 'npm';
}

function detectDefaultGate(repoRoot) {
  const pkgPath = path.join(repoRoot, 'package.json');
  const pkg = readJsonSafeSync(pkgPath);
  if (pkg?.scripts && typeof pkg.scripts === 'object') {
    const pm = detectNodePackageManagerSync(repoRoot, pkg);
    const makeCmd = NODE_PM_RUNNERS[pm];
    const gate = [];
    for (const script of NODE_GATE_SCRIPT_CANDIDATES) {
      const body = pkg.scripts[script];
      if (typeof body !== 'string' || !body.trim()) continue;
      if (script === 'test' && /no test specified/i.test(body)) continue;
      gate.push(makeCmd(script));
      if (gate.length >= 3) break;
    }
    if (gate.length > 0) return gate;
  }

  const pyprojectPath = path.join(repoRoot, 'pyproject.toml');
  if (fs.existsSync(pyprojectPath) || fs.existsSync(path.join(repoRoot, 'pytest.ini'))) {
    const raw = fs.existsSync(pyprojectPath) ? fs.readFileSync(pyprojectPath, 'utf8') : '';
    const gate = [];
    if (/\[tool\.ruff\b/.test(raw)) gate.push(['ruff', 'check', '.']);
    if (/\[tool\.pytest\b/.test(raw) || fs.existsSync(path.join(repoRoot, 'pytest.ini'))) {
      gate.push(['pytest', '-q']);
    }
    if (gate.length > 0) return gate;
  }

  if (fs.existsSync(path.join(repoRoot, 'Cargo.toml'))) {
    return [
      ['cargo', 'check', '--quiet'],
      ['cargo', 'test', '--quiet'],
    ];
  }

  if (fs.existsSync(path.join(repoRoot, 'go.mod'))) {
    return [['go', 'test', './...']];
  }

  return [];
}

export function scaffoldGateConfig(repoRoot, { dryRun = false } = {}) {
  const configPath = path.join(repoRoot, '.sdd-forge.json');
  const pkg = readJsonSafeSync(path.join(repoRoot, 'package.json'));
  const hasPkgGate = Array.isArray(pkg?.sddForge?.gate) && pkg.sddForge.gate.length > 0;
  if (fs.existsSync(configPath) || hasPkgGate) {
    return { file: configPath, status: 'skip' };
  }

  const gate = detectDefaultGate(repoRoot);
  if (gate.length === 0) {
    return { file: configPath, status: 'unconfigured' };
  }

  if (!dryRun) {
    fs.writeFileSync(configPath, `${JSON.stringify({ gate }, null, 2)}\n`, 'utf8');
  }
  return { file: configPath, status: dryRun ? 'would-add' : 'add', gate };
}

function buildRunnerSpec(pm, script) {
  const cmd = (NODE_PM_RUNNERS[pm] || NODE_PM_RUNNERS.npm)(script);
  return { bin: cmd[0], args: cmd.slice(1) };
}

async function detectRunner(ws, pkg, script = 'lint:boundaries') {
  const pmField = typeof pkg?.packageManager === 'string' ? pkg.packageManager.split('@')[0] : '';
  if (pmField in NODE_PM_RUNNERS) return buildRunnerSpec(pmField, script);

  for (const [lockfile, runner] of NODE_LOCKFILES) {
    if (await fileExists(path.join(ws, lockfile))) return buildRunnerSpec(runner, script);
  }
  return buildRunnerSpec('npm', script);
}

async function resolveGatePlan(cwd, gateField = 'gate') {
  const field = gateField === 'verify' ? 'verify' : 'gate';
  const repoConfig = await readJsonFile(path.join(cwd, '.sdd-forge.json'));
  const repoGate = parseGateSpecs(repoConfig?.[field]);
  const repoScoped = field === 'gate' ? parseScopedGates(repoConfig?.scopedGates) : [];
  if (repoGate.length > 0 || repoScoped.length > 0) {
    return { ok: true, specs: repoGate, scopedRules: repoScoped };
  }

  const pkg = await readJsonFile(path.join(cwd, 'package.json'));
  if (!pkg) {
    return { ok: false, reason: field === 'verify' ? 'no-verify-configured' : 'no-package-json' };
  }

  const pkgGate = parseGateSpecs(pkg?.sddForge?.[field]);
  const pkgScoped = field === 'gate' ? parseScopedGates(pkg?.sddForge?.scopedGates) : [];
  if (pkgGate.length > 0 || pkgScoped.length > 0) {
    return { ok: true, specs: pkgGate, scopedRules: pkgScoped };
  }

  if (field === 'verify') {
    return { ok: false, reason: 'no-verify-configured' };
  }

  if (!pkg?.scripts || typeof pkg.scripts['lint:boundaries'] !== 'string') {
    return { ok: false, reason: 'no-lint-boundaries-script' };
  }

  const runner = await detectRunner(cwd, pkg);
  return { ok: true, specs: [{ ...runner, label: 'lint:boundaries' }], scopedRules: [] };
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
      return { done: true, result: { decision: 'allow', status: 'max-continues-reached', reason: 'max-continues-reached', contentHash } };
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
    return { decision: 'allow', status: 'max-continues-reached', reason: 'stateless-retry-guard', runner: bin, contentHash };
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

  let lastBin = effectiveSpecs[0].bin;
  for (const spec of effectiveSpecs) {
    lastBin = spec.bin;
    const res = await runGateStep(spec, cwd, commandRunner, commandTimeoutMs);
    if (res.error || res.status !== 0) {
      return finalizeFailureResult({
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
    }
  }

  effectiveStore.clear();
  return {
    decision: 'allow',
    status: 'passed',
    reason: 'passed',
    runner: lastBin,
    scopedCount: scopedSpecs.length,
    contentHash: gate.contentHash,
  };
}
