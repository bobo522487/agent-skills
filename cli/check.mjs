// Unified terminal & CI verification command: runs deterministic review-scope scoring
// and the same fail-fast physical stop-gate used by host adapters.

import { computeReviewScope } from '../core/review-scope.mjs';
import { createMemoryStateStore, evaluateStopGate } from '../core/stop-gate.mjs';

const ROUTE_LABELS = Object.freeze({
  'single-axis': '单轴审查（≤3）',
  'dual-axis': '双轴审查（4–6）',
  'dual-axis-high-risk': '双轴高危审查（≥7 或命中高危路径）',
});

const CI_COMMAND_TIMEOUT_MS = 120_000;

export async function runCheck(
  cwd = process.cwd(),
  { withDiff = false, skipGate = false, ci = false, commandRunner } = {}
) {
  const scope = await computeReviewScope(cwd, { withDiff });
  if (scope.error) {
    return { ok: false, cwd, scope, gate: null };
  }

  let gate = { decision: 'allow', reason: 'skipped' };
  if (!skipGate) {
    gate = await evaluateStopGate({
      cwd,
      stateStore: createMemoryStateStore(),
      turnPhase: 'fresh-turn',
      forceGate: Boolean(ci),
      ...(ci ? { commandTimeoutMs: CI_COMMAND_TIMEOUT_MS } : {}),
      ...(typeof commandRunner === 'function' ? { commandRunner } : {}),
    });
  }

  const missingGateInCi =
    ci && (gate.reason === 'no-package-json' || gate.reason === 'no-lint-boundaries-script');
  const ok = !scope.error && gate.decision !== 'continue' && !missingGateInCi;
  return { ok, cwd, scope, gate };
}

export function formatCheckReport(result) {
  const { ok, scope, gate } = result;
  if (scope?.error) {
    return `✗ sdd-forge check 失败：${scope.error}\n`;
  }

  const lines = [];
  const routeLabel = ROUTE_LABELS[scope.route] || scope.route;
  lines.push(`[SDD Forge Check] ${ok ? 'PASS' : 'FAIL'}`);
  lines.push(
    `  变更范围：${scope.fileCount} 个文件（+${scope.addedLines} / -${scope.deletedLines} 行）`
  );
  lines.push(`  复杂度评分：${scope.complexity} → ${routeLabel}`);

  if (scope.highRiskHits.length > 0) {
    const hits = scope.highRiskHits
      .map((h) => `${h.file} [${(h.categories || []).join(', ')}]`)
      .join('；');
    lines.push(`  高危命中：${hits}`);
  } else {
    lines.push('  高危命中：无');
  }

  if (!gate || gate.reason === 'skipped') {
    lines.push('  物理门禁：已跳过（--skip-gate）');
  } else if (gate.decision === 'continue') {
    lines.push(`  物理门禁：FAIL（${gate.runner || 'gate'}）`);
    if (gate.message) lines.push(`  失败详情：${gate.message}`);
  } else if (gate.reason === 'no-gate-configured') {
    lines.push('  物理门禁：未配置（可运行 sdd-forge init 自动探测并生成 .sdd-forge.json）');
  } else if (gate.reason === 'no-effective-changes') {
    lines.push('  物理门禁：跳过（无有效源码改动）');
  } else {
    lines.push(`  物理门禁：PASS（${gate.reason || 'gate-passed'}）`);
  }

  return `${lines.join('\n')}\n`;
}
