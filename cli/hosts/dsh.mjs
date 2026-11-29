// DeepSeek Harness (DSH) Cordis plugin installer & doctor diagnostics.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicInstallDir, copyDir } from '../lib/staging.mjs';

export function resolveDshPluginDir(env = process.env) {
  const base = env.DSH_PLUGINS_DIR || path.join(os.homedir(), '.dsh', 'plugins');
  return path.join(base, 'sdd-forge');
}

export function installDshHost(repoRoot, { dryRun = false } = {}) {
  const targetDir = resolveDshPluginDir();
  if (dryRun) {
    return { host: 'dsh', targetDir, dryRun: true };
  }

  atomicInstallDir(targetDir, (tmpDir) => {
    copyDir(path.join(repoRoot, 'core'), path.join(tmpDir, 'core'));
    copyDir(path.join(repoRoot, 'adapters', 'dsh'), path.join(tmpDir, 'adapters', 'dsh'));
    copyDir(path.join(repoRoot, 'shared'), path.join(tmpDir, 'shared'));
    fs.copyFileSync(path.join(repoRoot, 'package.json'), path.join(tmpDir, 'package.json'));
  });

  return { host: 'dsh', targetDir, installed: true };
}

export function doctorDshHost(env = process.env) {
  const targetDir = resolveDshPluginDir(env);
  const installed = fs.existsSync(path.join(targetDir, 'adapters', 'dsh', 'index.mjs'));
  return {
    host: 'dsh',
    pluginInstalled: installed,
    pluginDir: targetDir,
  };
}

export const dshAdapter = {
  name: 'dsh',
  install: installDshHost,
  doctor: doctorDshHost,
};
