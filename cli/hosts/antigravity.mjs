// Antigravity host adapter: bundle assembly, strict validation install with rollback, and local doctor diagnostics.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getPluginCandidates, getSkillCandidateFiles } from '../../adapters/antigravity/lib/runtime.mjs';
import { hasFrontmatterKey } from '../../core/lib/frontmatter.mjs';
import { copyDir } from '../lib/staging.mjs';
import { AUTO_INVOKE_SKILLS, installUpstreamSkills, patchAndVerifySkills } from '../upstream-skills.mjs';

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
    spawn = spawnSync,
    skipUpstream = false,
    installUpstream = installUpstreamSkills,
    patchSkills = patchAndVerifySkills,
  } = {}
) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-forge-agy-'));
  let backupDir = '';
  try {
    // Phase 1: Assemble & strictly validate locally BEFORE mutating any global skills or plugin state.
    assembleAntigravityBundle(repoRoot, tmpDir);
    if (dryRun) {
      return { host: 'antigravity', dryRun: true };
    }

    const validate = spawn('agy', ['plugin', 'validate', '--strict', tmpDir], {
      encoding: 'utf8',
      env,
      shell: process.platform === 'win32',
    });
    if (validate.error || validate.status !== 0) {
      throw new Error(`agy plugin validate --strict failed:\n${validate.stderr || validate.stdout}`);
    }

    if (!skipUpstream) {
      installUpstream({ targetAgent: 'antigravity', withDeepModules, dryRun: false });
      patchSkills(AUTO_INVOKE_SKILLS, (skill) => getSkillCandidateFiles(skill, env), { dryRun: false });
    }

    const existingDir = getPluginCandidates('sdd-forge', env).find((dir) =>
      fs.existsSync(path.join(dir, '.antigravity-plugin', 'plugin.json'))
    );
    let hasBackup = false;
    if (existingDir) {
      backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-forge-agy-bak-'));
      copyDir(existingDir, backupDir);
      hasBackup = true;
    }

    spawn('agy', ['plugin', 'uninstall', 'sdd-forge'], {
      stdio: 'ignore',
      env,
      shell: process.platform === 'win32',
    });
    const install = spawn('agy', ['plugin', 'install', tmpDir], {
      stdio: 'inherit',
      env,
      shell: process.platform === 'win32',
    });
    if (install.error || install.status !== 0) {
      if (hasBackup) {
        const restore = spawn('agy', ['plugin', 'install', backupDir], {
          stdio: 'ignore',
          env,
          shell: process.platform === 'win32',
        });
        if (!restore.error && restore.status === 0) {
          spawn('agy', ['plugin', 'enable', 'sdd-forge'], {
            stdio: 'ignore',
            env,
            shell: process.platform === 'win32',
          });
          throw new Error('agy plugin install failed (previous sdd-forge installation restored)');
        }
        throw new Error('agy plugin install failed and rollback restore also failed');
      }
      throw new Error('agy plugin install failed');
    }

    const enable = spawn('agy', ['plugin', 'enable', 'sdd-forge'], {
      encoding: 'utf8',
      env,
      shell: process.platform === 'win32',
    });
    if (enable.error || enable.status !== 0) {
      const detail = (enable.stderr || enable.stdout || enable.error?.message || '').trim();
      throw new Error(`agy plugin enable sdd-forge failed${detail ? `: ${detail}` : ''}`);
    }

    if (withFast) {
      const fast = spawn('npx', ['-y', 'agy-fast', 'install'], {
        stdio: 'inherit',
        env,
        shell: process.platform === 'win32',
      });
      if (fast.error || fast.status !== 0) {
        throw new Error('agy-fast install failed');
      }
    }

    return { host: 'antigravity', installed: true };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (backupDir) fs.rmSync(backupDir, { recursive: true, force: true });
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
