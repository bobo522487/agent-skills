#!/usr/bin/env node
// Antigravity SessionStart adapter: delegates workspace & update checks to core/.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readUpdateStatus } from '../../../core/update-check.mjs';
import { inspectWorkspace } from '../../../core/workspace-index.mjs';
import { readHookPayload, resolveWorkspace } from '../lib/hook-io.mjs';
import { getUpdateCachePath } from '../lib/paths.mjs';

const ADAPTER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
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
  const cachePath = getUpdateCachePath();
  if (!currentVersion || !cachePath) return '';

  const status = readUpdateStatus({ currentVersion, cachePath });
  const checkScript = path.join(ADAPTER_ROOT, 'hooks', 'check-update.mjs');
  if (status.stale && fs.existsSync(checkScript)) {
    try {
      const child = spawn(process.execPath, [checkScript], {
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

let result = {};
try {
  result = main();
} catch {
  result = {};
}
process.stdout.write(`${JSON.stringify(result)}\n`);
