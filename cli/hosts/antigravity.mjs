// Antigravity host installer: assembles a clean plugin bundle, validates with `agy plugin validate --strict`,
// and atomically replaces the installed plugin.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getSkillCandidateFiles } from '../../adapters/antigravity/lib/runtime.mjs';
import { AUTO_INVOKE_SKILLS, installUpstreamSkills, patchAndVerifySkills } from '../upstream-skills.mjs';

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDir(s, d);
    } else if (entry.isFile()) {
      fs.copyFileSync(s, d);
    }
  }
}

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
