// Atomic filesystem primitives: best-effort cleanup, recursive directory copy, atomic file writes,
// and transactional directory replacement.

import fs from 'node:fs';
import path from 'node:path';

export function safeRemove(targetPath, { rmSync = fs.rmSync } = {}) {
  if (!targetPath) return;
  try {
    rmSync(targetPath, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup; never mask primary or rollback errors.
  }
}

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

export function atomicWriteFile(targetPath, content) {
  const dir = path.dirname(targetPath);
  const nonce = Math.random().toString(36).slice(2, 10);
  const tmpFile = path.join(dir, `.${path.basename(targetPath)}.${process.pid}.${nonce}.tmp`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmpFile, content, 'utf8');
    fs.renameSync(tmpFile, targetPath);
    return true;
  } catch {
    safeRemove(tmpFile);
    return false;
  }
}

export function atomicReplaceDir(
  targetDir,
  populateFn,
  { renameSync = fs.renameSync, rmSync = fs.rmSync } = {}
) {
  const parentDir = path.dirname(targetDir);
  const suffix = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const tmpDir = `${targetDir}.staging-${suffix}`;
  const bakDir = `${targetDir}.bak-${suffix}`;

  fs.mkdirSync(parentDir, { recursive: true });
  safeRemove(tmpDir, { rmSync });
  safeRemove(bakDir, { rmSync });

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
        renameSync(bakDir, targetDir);
      } catch (rollbackErr) {
        err.message = `${err.message} (rollback failed: ${rollbackErr.message}; backup kept at ${bakDir})`;
        throw err;
      }
    }
    throw err;
  } finally {
    safeRemove(tmpDir, { rmSync });
    if (backedUp && fs.existsSync(targetDir)) {
      safeRemove(bakDir, { rmSync });
    }
  }
}
