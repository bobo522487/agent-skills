// Unified process execution module: single Windows shim table, async execFileAsync for core
// (git-status, stop-gate), and sync createCommandRunner for CLI host adapters.

import { execFile, spawnSync } from 'node:child_process';

const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BUFFER = 10 * 1024 * 1024;
const WINDOWS_CMD_SHIMS = new Set(['agy', 'dsh', 'npx', 'npm', 'pnpm', 'yarn']);

function resolvePositiveNumber(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function quoteWinCmdArg(arg) {
  const str = String(arg);
  if (str.length === 0) return '""';
  if (!/[\s"&<>|^()!%]/.test(str)) return str;
  return `"${str.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`;
}

function wrapWinCmdShim(shimCommand, args, env) {
  const comspec = env?.ComSpec || env?.COMSPEC || 'cmd.exe';
  const cmdLine = [quoteWinCmdArg(shimCommand), ...args.map(quoteWinCmdArg)].join(' ');
  return {
    execCommand: comspec,
    execArgs: ['/d', '/s', '/c', `"${cmdLine}"`],
    shell: false,
    windowsVerbatimArguments: true,
  };
}

function resolvePlatformCommand(command, { platform = process.platform, shell } = {}) {
  const explicitShell = typeof shell === 'boolean' ? shell : undefined;
  if (platform === 'win32') {
    if (/\.(cmd|bat)$/i.test(command)) {
      return { execCommand: command, shell: explicitShell ?? true };
    }
    const lower = command.toLowerCase();
    if (WINDOWS_CMD_SHIMS.has(lower)) {
      return { execCommand: `${command}.cmd`, shell: explicitShell ?? true };
    }
    if (lower === 'bun') {
      return { execCommand: 'bun.exe', shell: explicitShell ?? false };
    }
    return { execCommand: command, shell: explicitShell ?? false };
  }
  return { execCommand: command, shell: explicitShell ?? false };
}

function normalizeOutput(value) {
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  return '';
}

function summarizeOutput(stderr, stdout, maxLines = 8, maxChars = 600) {
  const text = (stderr.trim() || stdout.trim()).trim();
  if (!text) return '';
  const lines = text.split(/\r?\n/).slice(0, maxLines).join('\n');
  if (lines.length <= maxChars) return lines;
  return `${lines.slice(0, maxChars)}...`;
}

function classifyResult({ command, execCommand, args, raw, timeoutMs }) {
  const result =
    raw && typeof raw === 'object'
      ? raw
      : { status: null, signal: null, stdout: '', stderr: '', error: new Error('spawn returned empty result') };

  const stdout = normalizeOutput(result.stdout);
  const stderr = normalizeOutput(result.stderr);
  const status = typeof result.status === 'number' ? result.status : null;
  const signal = result.signal || null;
  const error = result.error || null;
  const excerpt = summarizeOutput(stderr, stdout);

  let ok = false;
  let kind = 'ok';
  let timedOut = false;
  let summary = '';

  if (
    error?.code === 'ETIMEDOUT' ||
    Boolean(result.timedOut) ||
    Boolean(result.killed) ||
    Boolean(error?.killed)
  ) {
    kind = 'timeout';
    timedOut = true;
    summary = `command "${command}" timed out after ${timeoutMs}ms${excerpt ? `: ${excerpt}` : ''}`;
  } else if (error?.code === 'ENOENT') {
    kind = 'enoent';
    summary = `command "${command}" not found (ENOENT)${error.message ? `: ${error.message}` : ''}`;
  } else if (error) {
    kind = 'spawn-error';
    summary = `${error.code ? `${error.code}: ` : ''}${error.message || 'spawn failed'}`;
  } else if (signal && status !== 0) {
    kind = 'signal';
    summary = `terminated by signal ${signal}${excerpt ? `: ${excerpt}` : ''}`;
  } else if (status !== 0) {
    kind = 'non-zero';
    summary = `exit ${status ?? 'unknown'}${excerpt ? `: ${excerpt}` : ''}`;
  } else {
    ok = true;
  }

  return {
    ok,
    kind,
    command,
    execCommand,
    args: [...args],
    status,
    signal,
    stdout,
    stderr,
    error,
    timedOut,
    timeoutMs,
    summary,
  };
}

/** Async subprocess execution used by core (git-status, stop-gate) with unified platform shim handling. */
export function execFileAsync(
  bin,
  args = [],
  { cwd, env, timeout = 15000, maxBuffer = DEFAULT_MAX_BUFFER, shell, platform = process.platform } = {}
) {
  const { execCommand, shell: resolvedShell } = resolvePlatformCommand(bin, { platform, shell });
  const useCmdWrap = platform === 'win32' && resolvedShell === true && args.length > 0;
  const wrapped = useCmdWrap ? wrapWinCmdShim(execCommand, args, env) : null;
  const finalCmd = wrapped ? wrapped.execCommand : execCommand;
  const finalArgs = wrapped ? wrapped.execArgs : args;
  const execOpts = {
    cwd,
    env,
    encoding: 'utf8',
    timeout,
    maxBuffer,
    windowsHide: true,
    shell: wrapped ? false : resolvedShell,
  };
  if (wrapped) execOpts.windowsVerbatimArguments = true;
  return new Promise((resolve) => {
    execFile(
      finalCmd,
      finalArgs,
      execOpts,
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

/** Create a reusable external command runner bound to a spawn implementation and platform policy. */
export function createCommandRunner({
  spawn = spawnSync,
  platform = process.platform,
  defaultTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
} = {}) {
  const baseTimeoutMs = resolvePositiveNumber(defaultTimeoutMs, DEFAULT_COMMAND_TIMEOUT_MS);

  return function run(command, args = [], options = {}) {
    if (typeof command !== 'string' || !command.trim()) {
      throw new TypeError('command must be a non-empty string');
    }
    if (!Array.isArray(args)) {
      throw new TypeError('args must be an array');
    }
    const safeOptions = options && typeof options === 'object' ? options : {};
    const { cwd, env, stdio, shell, timeoutMs, maxBuffer } = safeOptions;

    const effectiveTimeoutMs = resolvePositiveNumber(timeoutMs, baseTimeoutMs);
    const effectiveMaxBuffer = resolvePositiveNumber(maxBuffer, DEFAULT_MAX_BUFFER);
    const { execCommand, shell: resolvedShell } = resolvePlatformCommand(command, {
      platform,
      shell,
    });

    const useCmdWrap =
      spawn === spawnSync && platform === 'win32' && resolvedShell === true && args.length > 0;
    const wrapped = useCmdWrap ? wrapWinCmdShim(execCommand, args, env) : null;
    const finalCmd = wrapped ? wrapped.execCommand : execCommand;
    const finalArgs = wrapped ? wrapped.execArgs : args;

    const spawnOpts = {
      encoding: 'utf8',
      timeout: effectiveTimeoutMs,
      maxBuffer: effectiveMaxBuffer,
      windowsHide: true,
      shell: wrapped ? false : resolvedShell,
    };
    if (wrapped) spawnOpts.windowsVerbatimArguments = true;
    if (stdio !== undefined) spawnOpts.stdio = stdio;
    if (cwd !== undefined) spawnOpts.cwd = cwd;
    if (env !== undefined) spawnOpts.env = env;

    let raw;
    try {
      raw = spawn(finalCmd, finalArgs, spawnOpts);
    } catch (error) {
      raw = { status: null, signal: null, stdout: '', stderr: '', error };
    }

    return classifyResult({
      command,
      execCommand,
      args,
      raw,
      timeoutMs: effectiveTimeoutMs,
    });
  };
}

