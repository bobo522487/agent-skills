// DeepSeek Harness (DSH) Cordis plugin adapter.
// Calls core/ ESM pure functions in-process (zero subprocess cold-start) and
// enforces explicit read-only degradation notice when host subagents are absent.

import { computeReviewScope } from '../../core/review-scope.mjs';
import { createMemoryStateStore, evaluateStopGate } from '../../core/stop-gate.mjs';
import { inspectWorkspace } from '../../core/workspace-index.mjs';

export const name = 'sdd-forge';

export function formatWorkspaceInjection(cwd) {
  const index = inspectWorkspace(cwd);
  if (index.summaryItems.length === 0) return '';
  return (
    `[SDD Forge] 工作区资产：${index.summaryItems.join('、')}。` +
    '规划前读 docs/architecture.md 与 GLOSSARY.md；动脑需求走 /grill-with-docs → /implement。'
  );
}

export function buildReviewPlan(cwd, { hasReadOnlySubagents = false, withDiff = true, maxDiffLines = 600 } = {}) {
  const scope = computeReviewScope(cwd, { withDiff, maxDiffLines });
  if (scope.error) return scope;

  const isolationHeader = hasReadOnlySubagents
    ? '物理只读隔离：已启用（DSH subagents 工具白名单）'
    : '物理只读隔离：未启用（宿主不支持，降级为同会话只读阶段）';

  return {
    ...scope,
    isolationHeader,
    readOnlyMode: hasReadOnlySubagents ? 'subagent-isolated' : 'single-session-degraded',
  };
}

export function apply(ctx, config = {}) {
  const sessionStores = new Map();
  const getStore = (sessionId = 'default') => {
    if (!sessionStores.has(sessionId)) {
      sessionStores.set(sessionId, createMemoryStateStore());
    }
    return sessionStores.get(sessionId);
  };

  if (typeof ctx?.agent?.inject === 'function') {
    const cwd = config.cwd || ctx.cwd || process.cwd();
    const msg = formatWorkspaceInjection(cwd);
    if (msg) ctx.agent.inject(msg);
  }

  if (typeof ctx?.on === 'function') {
    ctx.on('agent/turn-stopping', (event = {}) => {
      const cwd = event.cwd || config.cwd || ctx.cwd || '';
      const sessionId = event.sessionId || 'default';
      return evaluateStopGate({
        cwd,
        stateStore: getStore(sessionId),
        isFreshTurn: event.isFreshTurn !== false,
        bypassReason: config.bypassGateReason || '',
      });
    });
  }

  if (typeof ctx?.tools?.register === 'function') {
    ctx.tools.register({
      name: 'sdd_review_scope',
      description: 'Compute deterministic review complexity score, high-risk hits, and per-file budgeted diff.',
      execute: async (params = {}) => {
        const cwd = params.cwd || config.cwd || ctx.cwd || process.cwd();
        return buildReviewPlan(cwd, {
          hasReadOnlySubagents: Boolean(ctx?.subagents),
          withDiff: params.withDiff !== false,
          maxDiffLines: params.maxDiffLines || 600,
        });
      },
    });
  }
}
