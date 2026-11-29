#!/usr/bin/env node
// Antigravity SessionStart adapter: delegates workspace & update checks to core/.
// Also handles `--refresh-update` in a detached child process (replacing separate check-update.mjs).

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_REPO,
  readUpdateStatus,
  refreshUpdateCache,
  resolveCachePath,
} from '../../../core/update-check.mjs';
import { inspectWorkspace } from '../../../core/workspace-index.mjs';
import { readHookPayload, resolveWorkspace } from '../lib/runtime.mjs';

const SELF_PATH = fileURLToPath(import.meta.url);
const ADAPTER_ROOT = path.resolve(path.dirname(SELF_PATH), '..');
const REPO_ROOT = path.resolve(ADAPTER_ROOT, '..', '..');

function resolveReviewScopeScript() {
  const bundled = path.join(ADAPTER_ROOT, 'core', 'review-scope.mjs');
  if (fs.existsSync(bundled)) return bundled;
  return path.join(REPO_ROOT, 'core', 'review-scope.mjs');
}

function readCurrentVersion() {
  try {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(ADAPTER_ROOT, '.antigravity-plugin', 'plugin.json'), 'utf8')
    );
    return typeof manifest?.version === 'string' ? manifest.version : '';
  } catch {
    return '';
  }
}

function getUpdateNotice() {
  if (process.env.SDD_FORGE_NO_UPDATE_CHECK === '1') return '';
  const currentVersion = readCurrentVersion();
  const cachePath = resolveCachePath();
  if (!currentVersion || !cachePath) return '';

  const status = readUpdateStatus({ currentVersion, cachePath });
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

  if (status.hasUpdate) {
    return `发现新版本 ${status.latest}（当前 v${currentVersion}），运行 npx github:bobo522487/agent-skills install 升级。`;
  }
  return '';
}

function main() {
  const payload = readHookPayload();
  const ws = resolveWorkspace(payload);
  const updateNotice = getUpdateNotice();
  const index = inspectWorkspace(ws);

  if (index.summaryItems.length === 0 && !updateNotice) return {};

  const parts = [];
  if (index.summaryItems.length > 0) {
    parts.push(
      `[SDD Forge] 工作区资产：${index.summaryItems.join('、')}。` +
        '规划前读 docs/architecture.md 与 GLOSSARY.md；动脑需求走 /grill-with-docs → /implement。' +
        `审查范围脚本：${resolveReviewScopeScript()}`
    );
  }
  if (updateNotice) {
    parts.push(`[SDD Forge] ${updateNotice}`);
  }
  return { injectSteps: [{ systemMessage: { systemMessage: parts.join('\n') } }] };
}

if (process.argv.includes('--refresh-update')) {
  const repo = process.env.SDD_FORGE_REPO || DEFAULT_REPO;
  const cachePath = resolveCachePath();
  refreshUpdateCache({ repo, cachePath }).catch(() => {});
} else {
  let result = {};
  try {
    result = main();
  } catch {
    result = {};
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
