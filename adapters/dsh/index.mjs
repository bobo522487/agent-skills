// DeepSeek Harness (DSH) Cordis plugin adapter.
// Calls core/ ESM functions in-process (non-blocking async stop-gate) and
// enforces explicit read-only degradation notice when host subagents are absent.

import { formatWorkspaceNotice, inspectWorkspace } from '../../core/doc-contract.mjs';
import { computeReviewScope } from '../../core/review-scope.mjs';
import { createMemoryStateStore, evaluateStopGateAsync } from '../../core/stop-gate.mjs';

export const name = 'sdd-forge';
export const MAX_SESSION_STORES = 64;

export function formatWorkspaceInjection(cwd) {
  return formatWorkspaceNotice(inspectWorkspace(cwd));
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

export function createBoundedSessionStores(maxEntries = MAX_SESSION_STORES) {
  const stores = new Map();
  return {
    get size() {
      return stores.size;
    },
    get(sessionId = 'default') {
      if (stores.has(sessionId)) {
        const existing = stores.get(sessionId);
        // Refresh insertion order for LRU eviction.
        stores.delete(sessionId);
        stores.set(sessionId, existing);
        return existing;
      }
      if (stores.size >= maxEntries) {
        const oldestKey = stores.keys().next().value;
        stores.delete(oldestKey);
      }
      const store = createMemoryStateStore();
      stores.set(sessionId, store);
      return store;
    },
  };
}

export function apply(ctx, config = {}) {
  const sessionStores = createBoundedSessionStores(config.maxSessionStores || MAX_SESSION_STORES);

  if (typeof ctx?.agent?.inject === 'function') {
    const cwd = config.cwd || ctx.cwd || process.cwd();
    const msg = formatWorkspaceInjection(cwd);
    if (msg) ctx.agent.inject(msg);
  }

  if (typeof ctx?.on === 'function') {
    ctx.on('agent/turn-stopping', async (event = {}) => {
      const cwd = event.cwd || config.cwd || ctx.cwd || '';
      const sessionId = event.sessionId || 'default';
      return evaluateStopGateAsync({
        cwd,
        stateStore: sessionStores.get(sessionId),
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
