// Shared directory copying & atomic staging helpers for CLI host adapters.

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

export function atomicInstallDir(targetDir, populateFn) {
  const tmpDir = `${targetDir}.staging-${process.pid}`;
  fs.rmSync(tmpDir, { recursive: true, force: true });
  try {
    populateFn(tmpDir);
    fs.rmSync(targetDir, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(targetDir), { recursive: true });
    fs.renameSync(tmpDir, targetDir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
