// Antigravity host adapter: host detection, bundle assembly, strict validation install with rollback, uninstall, and local doctor diagnostics/fix.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { copyDir, resolveHostHome, safeRemove } from '../../core/lib/fs-atomic.mjs';
import { createCommandRunner } from '../../core/lib/process-runner.mjs';
import { auditNativeOnDemandSkills } from '../../core/prose-audit.mjs';
import { auditUpstreamSkills, installUpstreamSkills } from '../upstream-skills.mjs';
import { hasCommandOnPath } from './env-probe.mjs';

const INSTALL_TIMEOUT_MS = 120_000;

function resolveAntigravitySkillsRoot(env = process.env) {
  if (env?.GEMINI_HOME) {
    return path.join(env.GEMINI_HOME, 'config', 'skills');
  }
  return path.join(resolveHostHome(env) || os.homedir(), '.gemini', 'config', 'skills');
}

function getAntigravityPluginCandidates(pluginName = 'sdd-forge', env = process.env) {
  const home = resolveHostHome(env);
  return [
    ...new Set(
      [
        env?.GEMINI_HOME ? path.join(env.GEMINI_HOME, 'config', 'plugins', pluginName) : '',
        home ? path.join(home, '.gemini', 'config', 'plugins', pluginName) : '',
        home ? path.join(home, '.agents', 'plugins', pluginName) : '',
      ].filter(Boolean)
    ),
  ];
}

function detectAntigravityHost(env = process.env, { platform = process.platform } = {}) {
  const installed = getAntigravityPluginCandidates('sdd-forge', env).find((dir) =>
    fs.existsSync(path.join(dir, '.antigravity-plugin', 'plugin.json'))
  );
  if (installed) {
    return { host: 'antigravity', detected: true, reason: 'plugin-installed' };
  }

  const home = resolveHostHome(env);
  const configDirs = [
    env?.GEMINI_HOME ? path.join(env.GEMINI_HOME, 'config', 'plugins') : '',
    home ? path.join(home, '.gemini', 'config', 'plugins') : '',
    home ? path.join(home, '.agents', 'plugins') : '',
  ].filter(Boolean);
  if (configDirs.some((dir) => fs.existsSync(dir))) {
    return { host: 'antigravity', detected: true, reason: 'config-dir' };
  }

  if (hasCommandOnPath('agy', env, platform)) {
    return { host: 'antigravity', detected: true, reason: 'cli-on-path' };
  }

  return { host: 'antigravity', detected: false, reason: null };
}

function rollbackAndThrow({ run, env, stepLabel, failure, backupDir, cleanupNewInstall = false }) {
  if (!backupDir) {
    if (cleanupNewInstall) {
      const cleanup = run('agy', ['plugin', 'uninstall', 'sdd-forge'], { env });
      if (!cleanup.ok) {
        throw new Error(
          `${stepLabel} failed (${failure.summary}); failed to clean up incomplete installation (${cleanup.summary})`
        );
      }
      throw new Error(`${stepLabel} failed (${failure.summary}); incomplete installation cleaned up`);
    }
    throw new Error(`${stepLabel} failed (${failure.summary})`);
  }

  const rollbackUninstall = run('agy', ['plugin', 'uninstall', 'sdd-forge'], { env });
  const restore = run('agy', ['plugin', 'install', backupDir], {
    env,
    timeoutMs: INSTALL_TIMEOUT_MS,
  });
  if (!restore.ok) {
    const uninstallNote = rollbackUninstall.ok
      ? ''
      : `; rollback uninstall failed (${rollbackUninstall.summary})`;
    throw new Error(
      `${stepLabel} failed (${failure.summary}) and rollback restore also failed (${restore.summary}${uninstallNote})`
    );
  }

  const reenable = run('agy', ['plugin', 'enable', 'sdd-forge'], { env });
  if (!reenable.ok) {
    throw new Error(
      `${stepLabel} failed (${failure.summary}); rollback restored previous plugin but failed to re-enable (${reenable.summary})`
    );
  }

  throw new Error(`${stepLabel} failed (${failure.summary}); previous sdd-forge installation restored`);
}

function assembleAntigravityBundle(repoRoot, destDir) {
  const agyDir = path.join(repoRoot, 'adapters', 'antigravity');
  const sharedDir = path.join(repoRoot, 'shared');
  const coreDir = path.join(repoRoot, 'core');

  copyDir(path.join(agyDir, '.antigravity-plugin'), path.join(destDir, '.antigravity-plugin'));
  fs.copyFileSync(path.join(agyDir, 'hooks.json'), path.join(destDir, 'hooks.json'));
  copyDir(path.join(agyDir, 'hooks'), path.join(destDir, 'adapters', 'antigravity', 'hooks'));
  copyDir(path.join(agyDir, 'lib'), path.join(destDir, 'adapters', 'antigravity', 'lib'));
  copyDir(coreDir, path.join(destDir, 'core'));
  copyDir(sharedDir, destDir);

  return destDir;
}

function installAntigravityHost(
  repoRoot,
  {
    withPlanning = false,
    withExtras = false,
    withDeepModules = false,
    withFast = false,
    offline = false,
    strictUpstream = false,
    upstreamSourceDir,
    dryRun = false,
    env = process.env,
    spawn,
  } = {}
) {
  const run = createCommandRunner({ spawn });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-forge-agy-'));
  let backupDir = '';
  try {
    // Phase 1: Assemble & strictly validate locally BEFORE mutating any global skills or plugin state.
    assembleAntigravityBundle(repoRoot, tmpDir);
    if (dryRun) {
      return { host: 'antigravity', dryRun: true };
    }

    if (!spawn && !hasCommandOnPath('agy', env)) {
      throw new Error(
        '未在 PATH 中找到 agy 命令（Antigravity CLI 未安装或未加入 PATH）；如不使用 Antigravity 可在复选列表中跳过'
      );
    }

    const validate = run('agy', ['plugin', 'validate', '--strict', tmpDir], { env });
    if (!validate.ok) {
      throw new Error(`agy plugin validate --strict failed:\n${validate.summary}`);
    }

    const upstreamRes = installUpstreamSkills({
      transport: 'npx',
      targetAgent: 'antigravity',
      skillsRoot: resolveAntigravitySkillsRoot(env),
      withPlanning,
      withExtras,
      withDeepModules,
      offline,
      fallbackOnError: !strictUpstream,
      upstreamSourceDir,
      dryRun: false,
      env,
      runner: run,
    });

    const existingDir = getAntigravityPluginCandidates('sdd-forge', env).find((dir) =>
      fs.existsSync(path.join(dir, '.antigravity-plugin', 'plugin.json'))
    );
    if (existingDir) {
      backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-forge-agy-bak-'));
      copyDir(existingDir, backupDir);
    }

    run('agy', ['plugin', 'uninstall', 'sdd-forge'], { env, stdio: 'ignore' });
    const install = run('agy', ['plugin', 'install', tmpDir], {
      env,
      stdio: 'inherit',
      timeoutMs: INSTALL_TIMEOUT_MS,
    });
    if (!install.ok) {
      rollbackAndThrow({
        run,
        env,
        stepLabel: 'agy plugin install',
        failure: install,
        backupDir,
        cleanupNewInstall: false,
      });
    }

    const enable = run('agy', ['plugin', 'enable', 'sdd-forge'], { env });
    if (!enable.ok) {
      rollbackAndThrow({
        run,
        env,
        stepLabel: 'agy plugin enable sdd-forge',
        failure: enable,
        backupDir,
        cleanupNewInstall: true,
      });
    }

    if (withFast) {
      const fast = run('npx', ['-y', 'agy-fast', 'install'], {
        env,
        stdio: 'inherit',
        timeoutMs: INSTALL_TIMEOUT_MS,
      });
      if (!fast.ok) {
        throw new Error(`agy-fast install failed: ${fast.summary}`);
      }
    }

    return {
      host: 'antigravity',
      installed: true,
      ...(upstreamRes?.fallback === 'offline'
        ? {
            upstreamFallback: {
              from: upstreamRes.fallbackFrom,
              reason: upstreamRes.fallbackReason,
              ...(upstreamRes.skippedOptional ? { skippedOptional: upstreamRes.skippedOptional } : {}),
            },
          }
        : {}),
    };
  } finally {
    safeRemove(tmpDir);
    safeRemove(backupDir);
  }
}

function uninstallAntigravityHost({ dryRun = false, env = process.env, spawn } = {}) {
  const pluginDir = getAntigravityPluginCandidates('sdd-forge', env).find((dir) =>
    fs.existsSync(path.join(dir, '.antigravity-plugin', 'plugin.json'))
  );
  if (dryRun) {
    return {
      host: 'antigravity',
      pluginDir: pluginDir || null,
      wasInstalled: Boolean(pluginDir),
      dryRun: true,
    };
  }
  if (!pluginDir) {
    return {
      host: 'antigravity',
      pluginDir: null,
      wasInstalled: false,
      uninstalled: true,
    };
  }

  const run = createCommandRunner({ spawn });
  const res = run('agy', ['plugin', 'uninstall', 'sdd-forge'], { env });
  if (!res.ok) {
    throw new Error(`agy plugin uninstall sdd-forge failed: ${res.summary}`);
  }
  return {
    host: 'antigravity',
    pluginDir,
    wasInstalled: true,
    uninstalled: true,
  };
}

function doctorAntigravityHost(env = process.env, opts = {}) {
  const fix = Boolean(opts?.fix);
  const pluginDir = getAntigravityPluginCandidates('sdd-forge', env).find((dir) =>
    fs.existsSync(path.join(dir, '.antigravity-plugin', 'plugin.json'))
  );
  const audit = auditUpstreamSkills({ env, fix });
  const nativeSkillsRoot = pluginDir ? path.join(pluginDir, 'skills') : '';
  const nativeAudit = pluginDir
    ? auditNativeOnDemandSkills(nativeSkillsRoot, undefined, {
        required: fs.existsSync(path.join(nativeSkillsRoot, 'sdd', 'SKILL.md')),
      })
    : { healthy: true, issues: [] };

  const pluginInstalled = Boolean(pluginDir);
  return {
    host: 'antigravity',
    pluginInstalled,
    pluginDir: pluginDir || null,
    autoInvokeHealthy: audit.healthy,
    nativeSkillsHealthy: nativeAudit.healthy,
    healthy: pluginInstalled && audit.healthy && nativeAudit.healthy,
    skillIssues: [...audit.issues, ...nativeAudit.issues],
    ...(fix ? { fixed: audit.fixed || [] } : {}),
  };
}

export const antigravityAdapter = {
  name: 'antigravity',
  detect: detectAntigravityHost,
  install: installAntigravityHost,
  uninstall: uninstallAntigravityHost,
  doctor: doctorAntigravityHost,
};
