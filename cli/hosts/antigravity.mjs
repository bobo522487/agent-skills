// Antigravity host adapter: bundle assembly, strict validation install with rollback, and local doctor diagnostics.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { copyDir, safeRemove } from '../../core/lib/fs-atomic.mjs';
import { resolveHostHome } from '../../core/lib/host-paths.mjs';
import { createCommandRunner } from '../../core/lib/process-runner.mjs';
import {
  AUTO_INVOKE_SKILLS,
  auditUpstreamSkills,
  installUpstreamSkills,
  patchAndVerifySkills,
  resolveRequestedSkills,
} from '../upstream-skills.mjs';

const INSTALL_TIMEOUT_MS = 120_000;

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

export function assembleAntigravityBundle(repoRoot, destDir) {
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

export function installAntigravityHost(
  repoRoot,
  {
    withPlanning = false,
    withExtras = false,
    withDeepModules = false,
    withFast = false,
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

    const validate = run('agy', ['plugin', 'validate', '--strict', tmpDir], { env });
    if (!validate.ok) {
      throw new Error(`agy plugin validate --strict failed:\n${validate.summary}`);
    }

    const requestedSkills = resolveRequestedSkills({ withPlanning, withExtras, withDeepModules });
    installUpstreamSkills({
      targetAgent: 'antigravity',
      withPlanning,
      withExtras,
      withDeepModules,
      dryRun: false,
      env,
      runner: run,
    });
    const autoInvokeToPatch = requestedSkills.filter((skill) => AUTO_INVOKE_SKILLS.includes(skill));
    patchAndVerifySkills({ skillNames: autoInvokeToPatch, env, dryRun: false });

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

    return { host: 'antigravity', installed: true };
  } finally {
    safeRemove(tmpDir);
    safeRemove(backupDir);
  }
}

export function doctorAntigravityHost(env = process.env) {
  const pluginDir = getAntigravityPluginCandidates('sdd-forge', env).find((dir) =>
    fs.existsSync(path.join(dir, '.antigravity-plugin', 'plugin.json'))
  );
  const audit = auditUpstreamSkills({ env });

  return {
    host: 'antigravity',
    pluginInstalled: Boolean(pluginDir),
    pluginDir: pluginDir || null,
    autoInvokeHealthy: audit.healthy,
    skillIssues: audit.issues,
  };
}

export const antigravityAdapter = {
  name: 'antigravity',
  install: installAntigravityHost,
  doctor: doctorAntigravityHost,
};
