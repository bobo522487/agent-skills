// DeepSeek Harness (DSH) Cordis plugin installer.
// Installs core/ + adapters/dsh/ + shared/ into the DSH plugin directory.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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

export function resolveDshPluginDir(env = process.env) {
  const base = env.DSH_PLUGINS_DIR || path.join(os.homedir(), '.dsh', 'plugins');
  return path.join(base, 'sdd-forge');
}

export function installDshHost(repoRoot, { dryRun = false } = {}) {
  const targetDir = resolveDshPluginDir();
  if (dryRun) {
    return { host: 'dsh', targetDir, dryRun: true };
  }

  const tmpDir = `${targetDir}.staging-${process.pid}`;
  fs.rmSync(tmpDir, { recursive: true, force: true });
  try {
    copyDir(path.join(repoRoot, 'core'), path.join(tmpDir, 'core'));
    copyDir(path.join(repoRoot, 'adapters', 'dsh'), path.join(tmpDir, 'adapters', 'dsh'));
    copyDir(path.join(repoRoot, 'shared'), path.join(tmpDir, 'shared'));
    fs.copyFileSync(path.join(repoRoot, 'package.json'), path.join(tmpDir, 'package.json'));

    fs.rmSync(targetDir, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(targetDir), { recursive: true });
    fs.renameSync(tmpDir, targetDir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  return { host: 'dsh', targetDir, installed: true };
}
