// Unified terminal & CI verification command: runs deterministic review-scope scoring,
// ADR-0006 prose budget audit, active spec readiness/traceability audit,
// the fail-fast physical stop-gate (including scopedGates), and optional L4/L5 verify commands.

import { readWorkingTreeSnapshot } from '../core/lib/git-status.mjs';
import { auditProseBudget } from '../core/prose-audit.mjs';
import { computeReviewScope } from '../core/review-scope.mjs';
import { auditActiveSpecs } from '../core/spec-audit.mjs';
import { createMemoryStateStore, evaluateStopGate } from '../core/stop-gate.mjs';

const ROUTE_LABELS = Object.freeze({
  'single-axis': '单轴审查（≤3）',
  'dual-axis': '双轴审查（4–6）',
  'dual-axis-high-risk': '双轴高危审查（≥7 或命中高危路径）',
});

const CI_COMMAND_TIMEOUT_MS = 120_000;

export async function runCheck(
  cwd = process.cwd(),
  { withDiff = false, skipGate = false, verify = false, ci = false, commandRunner } = {}
) {
  const snapshot = await readWorkingTreeSnapshot(cwd, {
    includeStats: true,
    includeDiff: withDiff,
    timeoutMs: 5000,
  });
  const scope = await computeReviewScope(cwd, { withDiff, snapshot });
  if (scope.error) {
    return {
      ok: false,
      cwd,
      scope,
      gate: null,
      prose: null,
      spec: null,
      ...(verify ? { verify: null } : {}),
    };
  }

  let gate = { decision: 'allow', status: 'skipped', reason: 'skipped' };
  if (!skipGate) {
    gate = await evaluateStopGate({
      cwd,
      snapshot,
      stateStore: createMemoryStateStore(),
      turnPhase: 'fresh-turn',
      forceGate: Boolean(ci),
      ...(ci ? { commandTimeoutMs: CI_COMMAND_TIMEOUT_MS } : {}),
      ...(typeof commandRunner === 'function' ? { commandRunner } : {}),
    });
  }

  const prose = auditProseBudget(cwd);
  const spec = auditActiveSpecs(cwd);

  let verifyResult = null;
  if (verify) {
    verifyResult = await evaluateStopGate({
      cwd,
      snapshot,
      stateStore: createMemoryStateStore(),
      turnPhase: 'fresh-turn',
      forceGate: true,
      gateField: 'verify',
      commandTimeoutMs: CI_COMMAND_TIMEOUT_MS,
      ...(typeof commandRunner === 'function' ? { commandRunner } : {}),
    });
  }

  const missingGateInCi = ci && gate.status === 'unconfigured';
  const verifyFailed = Boolean(verifyResult && verifyResult.decision === 'continue');
  const ok =
    !scope.error &&
    gate.decision !== 'continue' &&
    !missingGateInCi &&
    prose.ok &&
    spec.ok &&
    !verifyFailed;
  return {
    ok,
    cwd,
    scope,
    gate,
    prose,
    spec,
    ...(verify ? { verify: verifyResult } : {}),
  };
}

export function formatCheckReport(result) {
  const { ok, scope, gate, prose, spec, verify } = result;
  if (scope?.error) {
    return `✗ sdd check 失败：${scope.error}\n`;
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
      .map((h) => `${h.file} [${h.category || (h.categories || []).join(', ')}]`)
      .join('；');
    lines.push(`  高危命中：${hits}`);
  } else {
    lines.push('  高危命中：无');
  }

  if (!gate || gate.status === 'skipped') {
    lines.push('  物理门禁：已跳过（--skip-gate）');
  } else if (gate.decision === 'continue') {
    lines.push(`  物理门禁：FAIL（${gate.runner || 'gate'}）`);
    if (gate.detail) lines.push(`  失败详情：${gate.detail}`);
  } else if (gate.status === 'unconfigured') {
    lines.push('  物理门禁：未配置（可运行 sdd init 自动探测并生成 .sdd-forge.json）');
  } else if (gate.status === 'no-code-changes') {
    lines.push('  物理门禁：跳过（无有效源码改动）');
  } else if (gate.status === 'no-scoped-match') {
    lines.push('  物理门禁：PASS（无命中路径级门禁）');
  } else if (gate.status === 'runner-error') {
    lines.push(`  物理门禁：跳过（执行器异常：${gate.error || 'unknown error'}）`);
  } else if (gate.status === 'bypassed') {
    lines.push(`  物理门禁：已跳过（${gate.bypassReason || 'bypassed'}）`);
  } else {
    const scopedNote = gate.scopedCount > 0 ? `，含 ${gate.scopedCount} 条路径门禁` : '';
    lines.push(`  物理门禁：PASS（${gate.status || 'passed'}${scopedNote}）`);
  }

  if (prose) {
    if (prose.skipped) {
      lines.push('  文档预算：跳过（.sdd-forge.json 已关闭 proseBudget）');
    } else if (prose.ok) {
      const warnSuffix = prose.warnings?.length > 0 ? `（${prose.warnings.length} 项提示）` : '';
      lines.push(`  文档预算：PASS${warnSuffix}`);
      for (const w of prose.warnings || []) {
        lines.push(`    ! ${w.message}`);
      }
    } else {
      lines.push(`  文档预算：FAIL（${prose.violations.length} 项违规）`);
      for (const v of prose.violations) {
        lines.push(`    - ${v.message}`);
      }
    }
  }

  if (spec) {
    if (spec.activeCount === 0) {
      lines.push('  规格传感：跳过（无活跃变更包）');
    } else if (spec.ok) {
      const warnSuffix =
        spec.warnings.length > 0 ? `，${spec.warnings.length} 项追踪警告` : '';
      lines.push(`  规格传感：PASS（${spec.activeCount} 个活跃变更包${warnSuffix}）`);
      for (const w of spec.warnings) {
        lines.push(`    ! ${w.message}`);
      }
    } else {
      lines.push(`  规格传感：FAIL（${spec.violations.length} 项违规）`);
      for (const v of spec.violations) {
        lines.push(`    - ${v.message}`);
      }
    }
  }

  if (verify) {
    if (verify.decision === 'continue') {
      lines.push(`  实证验证：FAIL（${verify.runner || 'verify'}）`);
      if (verify.detail) lines.push(`  验证详情：${verify.detail}`);
    } else if (verify.status === 'unconfigured') {
      lines.push('  实证验证：未配置（可在 .sdd-forge.json 添加 verify 数组或运行 /create-verification）');
    } else {
      lines.push(`  实证验证：PASS（${verify.status || 'passed'}）`);
    }
  }

  if (!ok) {
    const hints = [];
    if (gate?.decision === 'continue' || verify?.decision === 'continue') {
      hints.push('物理门禁/验证失败：直接对 AI 助手说「运行 sdd check 并修复所有报错直到 PASS」');
    } else if (gate?.status === 'unconfigured') {
      hints.push('门禁未配置：运行 sdd init 自动生成 .sdd-forge.json');
    }
    if (prose && !prose.ok) {
      hints.push('文档超预算：对 AI 助手说「运行 /no-prose 精简文档」，或在 .sdd-forge.json 添加 "proseBudget": false');
    }
    if (spec && !spec.ok) {
      hints.push('规格校验失败：对 AI 助手说「补全 .scratch/ 中活跃变更包的 spec.md 占位符与需求」');
    }
    if (hints.length > 0) {
      lines.push('  修复指引：');
      for (const hint of hints) {
        lines.push(`    • ${hint}`);
      }
    }
  }

  return `${lines.join('\n')}\n`;
}
