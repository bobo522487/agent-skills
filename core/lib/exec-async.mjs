// Shared async child_process execution helper with Windows shim resolution and normalized results.

import { execFile } from 'node:child_process';

const DEFAULT_MAX_BUFFER = 10 * 1024 * 1024;
const WINDOWS_CMD_SHIMS = new Set(['npm', 'pnpm', 'yarn']);

export function resolveExecBin(bin, platform = process.platform) {
  if (platform !== 'win32') return bin;
  if (bin === 'bun') return 'bun.exe';
  if (WINDOWS_CMD_SHIMS.has(bin)) return `${bin}.cmd`;
  return bin;
}

export function execFileAsync(
  bin,
  args = [],
  { cwd, env, timeout = 15000, maxBuffer = DEFAULT_MAX_BUFFER, shell = false } = {}
) {
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      { cwd, env, encoding: 'utf8', timeout, maxBuffer, windowsHide: true, shell },
      (error, stdout = '', stderr = '') => {
        if (!error) {
          resolve({ status: 0, stdout, stderr, error: null });
          return;
        }
        const status = typeof error.code === 'number' ? error.code : 1;
        const execError =
          typeof error.code === 'string' || error.killed || Boolean(error.signal) ? error : null;
        resolve({ status, stdout, stderr, error: execError });
      }
    );
  });
}
