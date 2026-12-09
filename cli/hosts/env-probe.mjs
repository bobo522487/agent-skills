// Cross-platform PATH executable probe (pure Node fs, zero subprocess spawn).

import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_WIN_PATHEXT = '.COM;.EXE;.BAT;.CMD';

function isRegularFile(filePath, platform) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (platform !== 'win32') {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

export function hasCommandOnPath(cmd, env = process.env, platform = process.platform) {
  if (typeof cmd !== 'string' || !cmd.trim()) return false;
  const rawPath = env?.PATH ?? env?.Path ?? '';
  if (typeof rawPath !== 'string' || !rawPath.trim()) return false;

  const delimiter = platform === 'win32' ? ';' : ':';
  const dirs = rawPath
    .split(delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
  if (dirs.length === 0) return false;

  if (platform === 'win32') {
    const rawExt = env?.PATHEXT ?? env?.PathExt ?? DEFAULT_WIN_PATHEXT;
    const exts = rawExt
      .split(';')
      .map((ext) => ext.trim())
      .filter(Boolean);
    const hasExplicitExt = exts.some((ext) => cmd.toLowerCase().endsWith(ext.toLowerCase()));
    const candidates = hasExplicitExt
      ? [cmd]
      : [cmd, ...exts.map((ext) => `${cmd}${ext.toLowerCase()}`), ...exts.map((ext) => `${cmd}${ext.toUpperCase()}`)];

    for (const dir of dirs) {
      for (const candidate of candidates) {
        if (isRegularFile(path.join(dir, candidate), platform)) return true;
      }
    }
    return false;
  }

  for (const dir of dirs) {
    if (isRegularFile(path.join(dir, cmd), platform)) return true;
  }
  return false;
}
