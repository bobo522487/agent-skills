// DeepSeek Harness (DSH) Cordis plugin adapter.
// Calls core/ ESM functions in-process (non-blocking async stop-gate & review-scope),
// respects Cordis's inject/get service access guard, and enforces explicit
// read-only degradation notice when host subagents are absent.

import { formatWorkspaceNotice, inspectWorkspace } from '../../core/doc-contract.mjs';
import { computeReviewScope } from '../../core/review-scope.mjs';
import { createMemoryStateStore, evaluateStopGate } from '../../core/stop-gate.mjs';

export const name = 'sdd-forge';
export const MAX_SESSION_STORES = 64;

function getService(ctx, serviceName) {
  if (!ctx) return undefined;
  if (typeof ctx.get === 'function') {
    return ctx.get(serviceName);
  }
  return ctx[serviceName];
}

function withOptionalService(ctx, serviceName, fn) {
  if (!ctx) return;
  if (typeof ctx.inject === 'function') {
    ctx.inject([serviceName], (scopedCtx) => {
      const svc = getService(scopedCtx, serviceName);
      if (svc) fn(svc, scopedCtx);
    });
    return;
  }
  const svc = getService(ctx, serviceName);
  if (svc) fn(svc, ctx);
}

export function formatWorkspaceInjection(cwd) {
  return formatWorkspaceNotice(inspectWorkspace(cwd));
}

export async function buildReviewPlan(
  cwd,
  { hasReadOnlySubagents = false, withDiff = true, maxDiffLines = 600 } = {}
) {
  const scope = await computeReviewScope(cwd, { withDiff, maxDiffLines });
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

function resolveTurnPhase(event) {
  if (
    event?.turnPhase === 'fresh-turn' ||
    event?.turnPhase === 'hook-retry' ||
    event?.turnPhase === 'unknown'
  ) {
    return event.turnPhase;
  }
  const isFresh = event?.isFreshTurn === true;
  const isRetry = event?.isHookRetry === true;
  if (isFresh && isRetry) return 'unknown';
  if (isRetry) return 'hook-retry';
  if (isFresh) return 'fresh-turn';
  return 'unknown';
}

export function apply(ctx, config = {}) {
  const sessionStores = createBoundedSessionStores(config.maxSessionStores || MAX_SESSION_STORES);
  const resolveCwd = (override) => override || config.cwd || getService(ctx, 'cwd') || process.cwd();

  withOptionalService(ctx, 'agent', (agent) => {
    if (typeof agent.inject !== 'function') return;
    const msg = formatWorkspaceInjection(resolveCwd());
    if (msg) agent.inject(msg);
  });

  if (typeof ctx?.on === 'function') {
    ctx.on('agent/turn-stopping', async (event = {}) => {
      const cwd = event.cwd || config.cwd || getService(ctx, 'cwd') || '';
      const sessionId = event.sessionId || 'default';
      return evaluateStopGate({
        cwd,
        stateStore: sessionStores.get(sessionId),
        // Fail-safe: only reset circuit breaker when host explicitly marks a new user turn.
        turnPhase: resolveTurnPhase(event),
        bypassReason: config.bypassGateReason || '',
      });
    });
  }

  withOptionalService(ctx, 'tools', (tools) => {
    if (typeof tools.register !== 'function') return;
    tools.register({
      name: 'sdd_review_scope',
      description: 'Compute deterministic review complexity score, high-risk hits, and per-file budgeted diff.',
      execute: async (params = {}) => {
        const cwd = resolveCwd(params.cwd);
        return buildReviewPlan(cwd, {
          hasReadOnlySubagents: Boolean(getService(ctx, 'subagents')),
          withDiff: params.withDiff !== false,
          maxDiffLines: params.maxDiffLines || 600,
        });
      },
    });
  });
}
