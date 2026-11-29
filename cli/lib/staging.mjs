// Shared directory copying & backup-with-rollback staging helpers for CLI host adapters.

import fs from 'node:fs';
import path from 'node:path';

export function copyDir(src, dest) {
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

export function atomicInstallDir(targetDir, populateFn, { renameSync = fs.renameSync } = {}) {
  const parentDir = path.dirname(targetDir);
  const tmpDir = `${targetDir}.staging-${process.pid}`;
  const bakDir = `${targetDir}.bak-${process.pid}`;

  fs.mkdirSync(parentDir, { recursive: true });
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.rmSync(bakDir, { recursive: true, force: true });

  let backedUp = false;
  try {
    populateFn(tmpDir);
    if (fs.existsSync(targetDir)) {
      renameSync(targetDir, bakDir);
      backedUp = true;
    }
    renameSync(tmpDir, targetDir);
  } catch (err) {
    if (backedUp && fs.existsSync(bakDir) && !fs.existsSync(targetDir)) {
      try {
        fs.renameSync(bakDir, targetDir);
      } catch (rollbackErr) {
        err.message = `${err.message} (rollback failed: ${rollbackErr.message}; backup kept at ${bakDir})`;
        throw err;
      }
    }
    throw err;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (backedUp && fs.existsSync(targetDir)) {
      fs.rmSync(bakDir, { recursive: true, force: true });
    }
  }
}
