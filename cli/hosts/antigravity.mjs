// Antigravity host adapter: bundle assembly, strict validation install, and local doctor diagnostics.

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
  copyDir(agyDir, path.join(destDir, 'adapters', 'antigravity'));
  copyDir(coreDir, path.join(destDir, 'core'));
  copyDir(sharedDir, destDir);

  return destDir;
}

export function installAntigravityHost(repoRoot, { withDeepModules = false, withFast = false, dryRun = false } = {}) {
  installUpstreamSkills({ targetAgent: 'antigravity', withDeepModules, dryRun });
  if (!dryRun) {
    patchAndVerifySkills(AUTO_INVOKE_SKILLS, getSkillCandidateFiles, { dryRun });
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-forge-agy-'));
  try {
    assembleAntigravityBundle(repoRoot, tmpDir);
    if (dryRun) {
      return { host: 'antigravity', bundleDir: tmpDir, dryRun: true };
    }

    const validate = spawnSync('agy', ['plugin', 'validate', '--strict', tmpDir], {
      encoding: 'utf8',
      shell: process.platform === 'win32',
    });
    if (validate.error || validate.status !== 0) {
      throw new Error(`agy plugin validate --strict failed:\n${validate.stderr || validate.stdout}`);
    }

    spawnSync('agy', ['plugin', 'uninstall', 'sdd-forge'], { stdio: 'ignore', shell: process.platform === 'win32' });
    const install = spawnSync('agy', ['plugin', 'install', tmpDir], {
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });
    if (install.error || install.status !== 0) {
      throw new Error('agy plugin install failed');
    }
    spawnSync('agy', ['plugin', 'enable', 'sdd-forge'], { stdio: 'ignore', shell: process.platform === 'win32' });

    if (withFast) {
      const fast = spawnSync('npx', ['-y', 'agy-fast', 'install'], {
        stdio: 'inherit',
        shell: process.platform === 'win32',
      });
      if (fast.error || fast.status !== 0) {
        throw new Error('agy-fast install failed');
      }
    }

    return { host: 'antigravity', installed: true };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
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
