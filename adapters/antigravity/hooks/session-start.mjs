#!/usr/bin/env node
// Antigravity SessionStart adapter: delegates workspace & update checks to core/.
// Also handles `--refresh-update` in a detached child process (replacing separate check-update.mjs).

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatWorkspaceNotice, inspectWorkspace } from '../../../core/doc-contract.mjs';
import { evaluateUpdateNotice, refreshUpdateCache } from '../../../core/update-check.mjs';
import { readHookPayload, resolveWorkspace } from '../lib/runtime.mjs';

const SELF_PATH = fileURLToPath(import.meta.url);
const ADAPTER_ROOT = path.resolve(path.dirname(SELF_PATH), '..');
const REPO_ROOT = path.resolve(ADAPTER_ROOT, '..', '..');

function resolveReviewScopeScript() {
  return path.join(REPO_ROOT, 'core', 'review-scope.mjs');
}

function readCurrentVersion() {
  const candidates = [
    path.join(REPO_ROOT, '.antigravity-plugin', 'plugin.json'),
    path.join(ADAPTER_ROOT, '.antigravity-plugin', 'plugin.json'),
  ];
  for (const file of candidates) {
    try {
      const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (typeof manifest?.version === 'string') return manifest.version;
    } catch {
      // try next candidate
    }
  }
  return '';
}

function getUpdateNotice() {
  const status = evaluateUpdateNotice({
    currentVersion: readCurrentVersion(),
    env: process.env,
  });
  if (status.stale) {
    try {
      const child = spawn(process.execPath, [SELF_PATH, '--refresh-update'], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
    } catch {
      // fail-open
    }
  }
  return status.notice;
}

function main() {
  const payload = readHookPayload();
  const ws = resolveWorkspace(payload);
  const updateNotice = getUpdateNotice();
  const index = inspectWorkspace(ws);

  const workspaceNotice = formatWorkspaceNotice(index, {
    reviewScopeScript: resolveReviewScopeScript(),
  });
  if (!workspaceNotice && !updateNotice) return {};

  const parts = [];
  if (workspaceNotice) parts.push(workspaceNotice);
  if (updateNotice) parts.push(updateNotice);
  return { injectSteps: [{ systemMessage: { systemMessage: parts.join('\n') } }] };
}

if (process.argv.includes('--refresh-update')) {
  refreshUpdateCache({ env: process.env }).catch(() => {});
} else {
  let result = {};
  try {
    result = main();
  } catch {
    result = {};
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
