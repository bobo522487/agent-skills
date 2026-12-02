// Antigravity host adapter: bundle assembly, strict validation install with rollback, and local doctor diagnostics.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getPluginCandidates, getSkillCandidateFiles } from '../../adapters/antigravity/lib/runtime.mjs';
import { hasFrontmatterKey } from '../../core/lib/frontmatter.mjs';
import { createCommandRunner } from '../lib/command-runner.mjs';
import { copyDir } from '../lib/staging.mjs';
import { AUTO_INVOKE_SKILLS, installUpstreamSkills, patchAndVerifySkills } from '../upstream-skills.mjs';

const INSTALL_TIMEOUT_MS = 120_000;

function safeRemoveDir(dir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup; never mask install or rollback errors.
  }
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
    withDeepModules = false,
    withFast = false,
    dryRun = false,
    env = process.env,
    spawn,
    skipUpstream = false,
    installUpstream = installUpstreamSkills,
    patchSkills = patchAndVerifySkills,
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

    if (!skipUpstream) {
      installUpstream({ targetAgent: 'antigravity', withDeepModules, dryRun: false });
      patchSkills(AUTO_INVOKE_SKILLS, (skill) => getSkillCandidateFiles(skill, env), { dryRun: false });
    }

    const existingDir = getPluginCandidates('sdd-forge', env).find((dir) =>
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
    safeRemoveDir(tmpDir);
    safeRemoveDir(backupDir);
  }
}

export function doctorAntigravityHost(env = process.env) {
  const pluginDir = getPluginCandidates('sdd-forge', env).find((dir) =>
    fs.existsSync(path.join(dir, '.antigravity-plugin', 'plugin.json'))
  );

  const skillIssues = [];
  for (const skill of AUTO_INVOKE_SKILLS) {
    const existing = getSkillCandidateFiles(skill, env).filter((f) => fs.existsSync(f));
    if (existing.length === 0) {
      skillIssues.push({ skill, status: 'missing' });
      continue;
    }
    for (const file of existing) {
      const raw = fs.readFileSync(file, 'utf8');
      if (hasFrontmatterKey(raw, 'disable-model-invocation')) {
        skillIssues.push({ skill, status: 'unpatched', file });
      }
    }
  }

  return {
    host: 'antigravity',
    pluginInstalled: Boolean(pluginDir),
    pluginDir: pluginDir || null,
    autoInvokeHealthy: skillIssues.length === 0,
    skillIssues,
  };
}

export const antigravityAdapter = {
  name: 'antigravity',
  install: installAntigravityHost,
  doctor: doctorAntigravityHost,
};
