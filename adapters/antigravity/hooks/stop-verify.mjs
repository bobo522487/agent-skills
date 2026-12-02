#!/usr/bin/env node
// Antigravity Stop hook adapter: probes agy-fast, wires artifactDirectoryPath stateStore, calls core/stop-gate.

import fs from 'node:fs';
import path from 'node:path';
import { evaluateStopGate } from '../../../core/stop-gate.mjs';
import { createFileStateStore, hasAgyFast, readHookPayload, resolveWorkspace } from '../lib/runtime.mjs';

const ALLOW = { decision: 'allow' };

function getStateFile(payload) {
  const dir = typeof payload?.artifactDirectoryPath === 'string' ? payload.artifactDirectoryPath : '';
  if (!dir) return '';
  try {
    if (fs.statSync(dir).isDirectory()) {
      return path.join(dir, 'sdd-forge-stop-count.json');
    }
  } catch {
    // absent is fine
  }
  return '';
}

function resolveTurnPhase(payload) {
  if (payload?.stop_hook_active === true) return 'hook-retry';
  if (payload?.stop_hook_active === false) return 'fresh-turn';
  return 'unknown';
}

async function main() {
  const payload = readHookPayload();
  const ws = resolveWorkspace(payload);
  if (!ws) return ALLOW;

  const bypassReason = hasAgyFast(ws) ? 'agy-fast' : '';
  const stateStore = createFileStateStore(getStateFile(payload));
  const res = await evaluateStopGate({
    cwd: ws,
    stateStore,
    turnPhase: resolveTurnPhase(payload),
    bypassReason,
  });

  if (res.decision === 'continue') {
    return { decision: 'continue', reason: res.reason };
  }
  if (res.reason === 'runner-error' && res.error) {
    process.stderr.write(`[SDD Forge] stop-verify skipped (${res.runner} lint:boundaries ${res.error})\n`);
  }
  return ALLOW;
}

let output = ALLOW;
try {
  output = await main();
} catch {
  output = ALLOW;
}
process.stdout.write(`${JSON.stringify(output)}\n`);
