#!/usr/bin/env node
// Antigravity SessionStart adapter: delegates workspace engineering-doc discovery to core/.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatWorkspaceNotice, inspectWorkspace } from '../../../core/doc-contract.mjs';
import { readHookPayload, resolveWorkspace } from '../lib/runtime.mjs';

const SELF_PATH = fileURLToPath(import.meta.url);
const ADAPTER_ROOT = path.resolve(path.dirname(SELF_PATH), '..');
const REPO_ROOT = path.resolve(ADAPTER_ROOT, '..', '..');

function resolveReviewScopeScript() {
  return path.join(REPO_ROOT, 'core', 'review-scope.mjs');
}

function main() {
  const payload = readHookPayload();
  const ws = resolveWorkspace(payload);
  const index = inspectWorkspace(ws);

  const workspaceNotice = formatWorkspaceNotice(index, {
    reviewScopeScript: resolveReviewScopeScript(),
  });
  if (!workspaceNotice) return {};

  return { injectSteps: [{ systemMessage: { systemMessage: workspaceNotice } }] };
}

let result = {};
try {
  result = main();
} catch {
  result = {};
}
process.stdout.write(`${JSON.stringify(result)}\n`);
