#!/usr/bin/env node
// Host-agnostic CLI hook runner for Claude-compatible hosts (Claude Code, CodeBuddy CLI, WorkBuddy).
// Invoked via settings.json command hooks:
//   - `node "<skillDir>/scripts/hook-cli.js" session-start` -> stdout plain text injected on exit 0
//   - `node "<skillDir>/scripts/hook-cli.js" stop`          -> stderr reason + exit 2 blocks stop to self-heal

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildWorkspaceNotice } from './doc-contract.mjs';
import { isMainModule } from './lib/entrypoint.mjs';
import { atomicWriteFile, safeRemove } from './lib/fs-atomic.mjs';
import { evaluateStopGate } from './stop-gate.mjs';

const SELF_DIR = path.dirname(fileURLToPath(import.meta.url));

function resolveReviewScopeScript() {
  const jsCandidate = path.join(SELF_DIR, 'review-scope.js');
  if (fs.existsSync(jsCandidate)) return jsCandidate;
  return path.join(SELF_DIR, 'review-scope.mjs');
}

export function parseHookPayload(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function resolveWorkspace(payload, fallbackCwd = '') {
  if (!payload || typeof payload !== 'object') return '';
  const candidate =
    typeof payload.cwd === 'string' && payload.cwd.trim() ? payload.cwd.trim() : fallbackCwd;
  if (!candidate) return '';
  try {
    const resolved = path.resolve(candidate);
    return fs.statSync(resolved).isDirectory() ? resolved : '';
  } catch {
    return '';
  }
}

export function createSessionStateStore(sessionKey, stateRoot = path.join(os.tmpdir(), 'sdd-forge-hooks')) {
  if (!sessionKey) {
    return {
      stateful: false,
      get: () => ({ count: 0, contentHash: '' }),
      set: () => {},
      clear: () => {},
    };
  }
  const hash = crypto.createHash('sha256').update(String(sessionKey)).digest('hex').slice(0, 16);
  const stateFile = path.join(stateRoot, `${hash}.json`);
  return {
    stateful: true,
    stateFile,
    get() {
      try {
        const data = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        const count = Number.isInteger(data?.count) && data.count >= 0 ? data.count : 0;
        const contentHash = typeof data?.contentHash === 'string' ? data.contentHash : '';
        return { count, contentHash };
      } catch {
        return { count: 0, contentHash: '' };
      }
    },
    set(state) {
      atomicWriteFile(
        stateFile,
        JSON.stringify({ count: state.count, contentHash: state.contentHash })
      );
    },
    clear() {
      safeRemove(stateFile);
    },
  };
}

function resolveTurnPhase(payload) {
  if (payload?.stop_hook_active === true) return 'hook-retry';
  if (payload?.stop_hook_active === false) return 'fresh-turn';
  return 'unknown';
}

export function runSessionStartHook(payload, { fallbackCwd = process.cwd(), reviewScopeScript } = {}) {
  const ws = resolveWorkspace(payload, fallbackCwd);
  if (!ws) return { exitCode: 0, stdout: '', stderr: '' };
  const notice = buildWorkspaceNotice(ws, {
    reviewScopeScript: reviewScopeScript || resolveReviewScopeScript(),
  });
  return {
    exitCode: 0,
    stdout: notice ? `${notice}\n` : '',
    stderr: '',
  };
}

export async function runStopHook(
  payload,
  {
    fallbackCwd = process.cwd(),
    stateRoot,
    stateStore,
    commandRunner,
    commandTimeoutMs,
    maxContinues,
    snapshot,
  } = {}
) {
  const ws = resolveWorkspace(payload, fallbackCwd);
  if (!ws) return { exitCode: 0, stdout: '', stderr: '' };

  const sessionKey =
    typeof payload?.session_id === 'string' && payload.session_id.trim()
      ? `${payload.session_id.trim()}::${ws}`
      : ws;
  const effectiveStore = stateStore || createSessionStateStore(sessionKey, stateRoot);

  const res = await evaluateStopGate({
    cwd: ws,
    stateStore: effectiveStore,
    turnPhase: resolveTurnPhase(payload),
    ...(commandRunner ? { commandRunner } : {}),
    ...(commandTimeoutMs ? { commandTimeoutMs } : {}),
    ...(maxContinues ? { maxContinues } : {}),
    ...(snapshot ? { snapshot } : {}),
  });

  if (res.decision === 'continue') {
    const reason = res.reason || '[SDD Forge] 门禁未通过，请修复后重试。';
    return {
      exitCode: 2,
      stdout: '',
      stderr: `${reason}\n`,
      result: res,
    };
  }

  return { exitCode: 0, stdout: '', stderr: '', result: res };
}

export async function runHookCli(event, { stdinText = '', ...opts } = {}) {
  const payload = parseHookPayload(stdinText);
  if (!payload) return { exitCode: 0, stdout: '', stderr: '' };
  if (event === 'session-start') {
    return runSessionStartHook(payload, opts);
  }
  if (event === 'stop') {
    return runStopHook(payload, opts);
  }
  return { exitCode: 0, stdout: '', stderr: '' };
}

function readStdinSafe() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

if (isMainModule(import.meta.url)) {
  const event = process.argv[2] || '';
  try {
    const outcome = await runHookCli(event, { stdinText: readStdinSafe() });
    if (outcome.stdout) process.stdout.write(outcome.stdout);
    if (outcome.stderr) process.stderr.write(outcome.stderr);
    process.exitCode = outcome.exitCode;
  } catch {
    // Fail-open so a hook runtime error never traps the user's CLI session.
    process.exitCode = 0;
  }
}
