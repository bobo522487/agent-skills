// Non-destructive settings.json hook manager for Claude-compatible CLI hosts
// (Claude Code, CodeBuddy CLI, WorkBuddy). Preserves all user settings and other hooks.

import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from '../../core/lib/fs-atomic.mjs';

const MANAGED_SCRIPT_MARKER = 'scripts/hook-cli.js';
const HOOK_EVENTS = Object.freeze([
  { event: 'SessionStart', subcommand: 'session-start', timeout: 5 },
  { event: 'Stop', subcommand: 'stop', timeout: 20 },
]);

function normalizeCommandPath(filePath) {
  return path.resolve(filePath).replace(/\\/g, '/');
}

export function resolveHooksSettingsPath(configDir) {
  return path.join(configDir, 'settings.json');
}

export function buildHookCommand(skillDir, subcommand) {
  const scriptPath = normalizeCommandPath(path.join(skillDir, 'scripts', 'hook-cli.js'));
  return `node "${scriptPath}" ${subcommand}`;
}

export function isManagedHookCommand(command) {
  if (typeof command !== 'string') return false;
  return command.replace(/\\/g, '/').includes(MANAGED_SCRIPT_MARKER);
}

function isManagedHookGroup(group) {
  if (!group || typeof group !== 'object' || !Array.isArray(group.hooks)) return false;
  return group.hooks.some((h) => h && typeof h === 'object' && isManagedHookCommand(h.command));
}

function buildManagedHookGroup(skillDir, { subcommand, timeout }) {
  return {
    matcher: '',
    hooks: [
      {
        type: 'command',
        command: buildHookCommand(skillDir, subcommand),
        timeout,
      },
    ],
  };
}

function readSettingsJson(settingsPath) {
  if (!fs.existsSync(settingsPath)) {
    return { exists: false, ok: true, data: {} };
  }
  try {
    const raw = fs.readFileSync(settingsPath, 'utf8');
    if (!raw.trim()) return { exists: true, ok: true, data: {} };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { exists: true, ok: false, error: 'settings.json root is not a JSON object' };
    }
    return { exists: true, ok: true, data: parsed };
  } catch (err) {
    return {
      exists: true,
      ok: false,
      error: `settings.json parse error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function stripManagedFromEventList(list) {
  if (!Array.isArray(list)) return [];
  const next = [];
  for (const group of list) {
    if (!isManagedHookGroup(group)) {
      next.push(group);
      continue;
    }
    const remainingHandlers = group.hooks.filter(
      (h) => !(h && typeof h === 'object' && isManagedHookCommand(h.command))
    );
    if (remainingHandlers.length > 0) {
      next.push({ ...group, hooks: remainingHandlers });
    }
  }
  return next;
}

export function installClaudeHooks({ settingsPath, skillDir }) {
  const loaded = readSettingsJson(settingsPath);
  if (!loaded.ok) {
    return {
      installed: false,
      settingsPath,
      error: loaded.error,
    };
  }

  const nextSettings = { ...loaded.data };
  const prevHooks =
    nextSettings.hooks && typeof nextSettings.hooks === 'object' && !Array.isArray(nextSettings.hooks)
      ? { ...nextSettings.hooks }
      : {};

  for (const spec of HOOK_EVENTS) {
    const preserved = stripManagedFromEventList(prevHooks[spec.event]);
    preserved.push(buildManagedHookGroup(skillDir, spec));
    prevHooks[spec.event] = preserved;
  }

  nextSettings.hooks = prevHooks;
  atomicWriteFile(settingsPath, `${JSON.stringify(nextSettings, null, 2)}\n`);

  return {
    installed: true,
    settingsPath,
    events: HOOK_EVENTS.map((spec) => spec.event),
  };
}

export function uninstallClaudeHooks({ settingsPath }) {
  const loaded = readSettingsJson(settingsPath);
  if (!loaded.exists) {
    return { uninstalled: true, settingsPath, changed: false };
  }
  if (!loaded.ok) {
    return { uninstalled: false, settingsPath, changed: false, error: loaded.error };
  }

  const prevHooks = loaded.data.hooks;
  if (!prevHooks || typeof prevHooks !== 'object' || Array.isArray(prevHooks)) {
    return { uninstalled: true, settingsPath, changed: false };
  }

  let changed = false;
  const nextHooks = { ...prevHooks };
  for (const spec of HOOK_EVENTS) {
    if (!Array.isArray(nextHooks[spec.event])) continue;
    const before = JSON.stringify(nextHooks[spec.event]);
    const filtered = stripManagedFromEventList(nextHooks[spec.event]);
    if (JSON.stringify(filtered) !== before) {
      changed = true;
      if (filtered.length > 0) {
        nextHooks[spec.event] = filtered;
      } else {
        delete nextHooks[spec.event];
      }
    }
  }

  if (!changed) {
    return { uninstalled: true, settingsPath, changed: false };
  }

  const nextSettings = { ...loaded.data };
  if (Object.keys(nextHooks).length > 0) {
    nextSettings.hooks = nextHooks;
  } else {
    delete nextSettings.hooks;
  }
  atomicWriteFile(settingsPath, `${JSON.stringify(nextSettings, null, 2)}\n`);
  return { uninstalled: true, settingsPath, changed: true };
}

export function auditClaudeHooks({ settingsPath, skillDir }) {
  const loaded = readSettingsJson(settingsPath);
  if (!loaded.exists) {
    return {
      healthy: false,
      settingsPath,
      issues: ['settings.json 缺失（未注册 SessionStart / Stop 门禁钩子）'],
    };
  }
  if (!loaded.ok) {
    return {
      healthy: false,
      settingsPath,
      issues: [loaded.error],
    };
  }

  const hooks = loaded.data.hooks;
  const issues = [];
  for (const spec of HOOK_EVENTS) {
    const expectedCommand = buildHookCommand(skillDir, spec.subcommand);
    const list = Array.isArray(hooks?.[spec.event]) ? hooks[spec.event] : [];
    const matched = list.some(
      (group) =>
        Array.isArray(group?.hooks) &&
        group.hooks.some((h) => h?.type === 'command' && h?.command === expectedCommand)
    );
    if (!matched) {
      issues.push(`settings.json 缺少或过期：hooks.${spec.event}`);
    }
  }

  return {
    healthy: issues.length === 0,
    settingsPath,
    issues,
  };
}
