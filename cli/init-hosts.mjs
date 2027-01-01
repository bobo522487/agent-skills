// Lazy host skill bootstrapper invoked by `sdd init`:
// detects local hosts, skips when already healthy, prompts interactively on TTY when pending,
// and silently auto-installs in non-TTY / --yes / --host / --json modes.

import { hasCommandOnPath } from './hosts/env-probe.mjs';
import { detectAvailableHosts, resolveSelectedHosts } from './hosts/index.mjs';
import { promptMultiSelect } from './prompt.mjs';

export async function ensureInitHosts({
  repoRoot,
  host,
  offline = false,
  yes = false,
  noInstall = false,
  dryRun = false,
  json = false,
  env = process.env,
  isInteractive,
  promptSelect = promptMultiSelect,
  createError,
} = {}) {
  if (noInstall) {
    return {
      mode: 'skipped',
      reason: 'no-install',
      detected: [],
      ready: [],
      installed: [],
      skipped: [],
    };
  }

  const adapters = host
    ? resolveSelectedHosts(host, createError)
    : detectAvailableHosts(env).map((entry) => entry.adapter);

  if (adapters.length === 0) {
    return {
      mode: 'skipped',
      reason: 'no-hosts-detected',
      detected: [],
      ready: [],
      installed: [],
      skipped: [],
    };
  }

  const detectedNames = adapters.map((a) => a.name);
  const readyAdapters = [];
  const pendingAdapters = [];

  for (const adapter of adapters) {
    const status = adapter.doctor(env, { repoRoot });
    if (status?.healthy) {
      readyAdapters.push(adapter);
    } else {
      pendingAdapters.push(adapter);
    }
  }

  const readyNames = readyAdapters.map((a) => a.name);
  const pendingNames = pendingAdapters.map((a) => a.name);

  if (pendingAdapters.length === 0) {
    return {
      mode: 'already-ready',
      detected: detectedNames,
      ready: readyNames,
      installed: [],
      skipped: [],
    };
  }

  if (dryRun) {
    const results = pendingAdapters.map((adapter) =>
      adapter.install(repoRoot, { dryRun: true, offline, env })
    );
    return {
      mode: 'dry-run',
      detected: detectedNames,
      ready: readyNames,
      pending: pendingNames,
      installed: [],
      skipped: [],
      results,
    };
  }

  const interactive =
    typeof isInteractive === 'boolean'
      ? isInteractive
      : Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const shouldPrompt = interactive && !json && !yes && !host;

  const missingCliSet = new Set();
  if (!host) {
    for (const adapter of pendingAdapters) {
      if (adapter.name === 'antigravity' && !hasCommandOnPath('agy', env)) {
        missingCliSet.add(adapter.name);
      }
    }
  }

  let toInstall = pendingAdapters.filter((adapter) => !missingCliSet.has(adapter.name));
  if (shouldPrompt) {
    const readySet = new Set(readyNames);
    const items = adapters.map((adapter) => {
      const isReady = readySet.has(adapter.name);
      const missingCli = missingCliSet.has(adapter.name);
      return {
        value: adapter.name,
        label: adapter.name,
        hint: isReady ? '已安装' : missingCli ? '未安装（未找到 agy 命令）' : '未安装',
        checked: !isReady && !missingCli,
      };
    });
    const choice = await promptSelect({
      title: '检测到本机 AI 宿主，请选择要安装/补齐 SDD 技能包的宿主：',
      items,
    });
    if (choice?.cancelled || !Array.isArray(choice?.selected) || choice.selected.length === 0) {
      return {
        mode: 'skipped',
        reason: choice?.cancelled ? 'cancelled' : 'none-selected',
        detected: detectedNames,
        ready: readyNames,
        installed: [],
        skipped: pendingNames,
      };
    }
    const chosenSet = new Set(choice.selected);
    toInstall = adapters.filter((adapter) => chosenSet.has(adapter.name));
  }

  const results = [];
  const failed = [];
  for (const adapter of toInstall) {
    try {
      results.push(adapter.install(repoRoot, { offline, env }));
    } catch (err) {
      if (host) throw err;
      failed.push({ host: adapter.name, error: err?.message || String(err) });
    }
  }
  const installedNames = results.map((r) => r.host);
  const handledSet = new Set([...installedNames, ...failed.map((f) => f.host)]);
  const skippedNames = pendingNames.filter((name) => !handledSet.has(name));

  return {
    mode: shouldPrompt ? 'prompted' : 'auto',
    detected: detectedNames,
    ready: readyNames,
    installed: installedNames,
    skipped: skippedNames,
    ...(failed.length > 0 ? { failed } : {}),
    results,
  };
}
