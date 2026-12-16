// Single host lifecycle registry: owns the canonical adapter map, host name list,
// host selection/auto-detection, and shared target resolution for CLI commands.

import { antigravityAdapter } from './antigravity.mjs';
import { claudeAdapter } from './claude.mjs';
import { codexAdapter } from './codex.mjs';
import { cursorAdapter } from './cursor.mjs';
import { dshAdapter } from './dsh.mjs';
import { geminiAdapter } from './gemini.mjs';
import { workbuddyAdapter } from './workbuddy.mjs';

export const HOST_ADAPTERS = Object.freeze({
  antigravity: antigravityAdapter,
  dsh: dshAdapter,
  gemini: geminiAdapter,
  claude: claudeAdapter,
  cursor: cursorAdapter,
  codex: codexAdapter,
  workbuddy: workbuddyAdapter,
});

export const HOST_NAMES = Object.freeze(Object.keys(HOST_ADAPTERS));

export function resolveSelectedHosts(hostArg, createError = (msg) => new Error(msg)) {
  if (hostArg === 'all') return Object.values(HOST_ADAPTERS);
  const adapter = HOST_ADAPTERS[hostArg];
  if (!adapter) {
    const supported = [...HOST_NAMES, 'all'].join(', ');
    throw createError(`Unsupported host "${hostArg}". Supported: ${supported}`);
  }
  return [adapter];
}

export function detectAvailableHosts(env = process.env, opts = {}) {
  const detected = [];
  for (const adapter of Object.values(HOST_ADAPTERS)) {
    const probe = adapter.detect(env, opts);
    if (probe?.detected) {
      detected.push({ adapter, probe });
    }
  }
  return detected;
}

export function resolveHostTargets({
  host,
  env = process.env,
  opts = {},
  requireDetected = false,
  createError = (msg) => new Error(msg),
} = {}) {
  if (host) {
    return {
      adapters: resolveSelectedHosts(host, createError),
      detectedHosts: undefined,
    };
  }
  const detected = detectAvailableHosts(env, opts);
  if (requireDetected && detected.length === 0) {
    const supported = [...HOST_NAMES, 'all'].join('|');
    throw createError(
      `No supported host auto-detected on this machine. Specify one explicitly with --host ${supported}`
    );
  }
  const adapters = detected.map((item) => item.adapter);
  return {
    adapters,
    detectedHosts: adapters.map((adapter) => adapter.name),
  };
}
