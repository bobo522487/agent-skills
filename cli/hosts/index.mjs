// Single host lifecycle registry: owns the canonical adapter map, declarative standard skill-host
// manifest, host selection/auto-detection, and shared target resolution for CLI commands.

import { antigravityAdapter } from './antigravity.mjs';
import { dshAdapter } from './dsh.mjs';
import { geminiAdapter } from './gemini.mjs';
import { createSkillHostAdapter } from './skill-host.mjs';

const SKILL_HOST_MANIFEST = Object.freeze([
  {
    name: 'claude',
    cliBin: 'claude',
    envSkillsDir: 'CLAUDE_SKILLS_DIR',
    envHomeDir: 'CLAUDE_CONFIG_DIR',
    defaultRelConfigDir: ['.claude'],
    defaultRelSkillsDir: ['.claude', 'skills'],
    supportsClaudeHooks: true,
  },
  {
    name: 'cursor',
    cliBin: 'cursor',
    envSkillsDir: 'CURSOR_SKILLS_DIR',
    defaultRelConfigDir: ['.cursor'],
    defaultRelSkillsDir: ['.cursor', 'skills'],
  },
  {
    name: 'codex',
    cliBin: 'codex',
    envSkillsDir: 'CODEX_SKILLS_DIR',
    envHomeDir: 'CODEX_HOME',
    defaultRelConfigDir: ['.codex'],
    defaultRelSkillsDir: ['.codex', 'skills'],
    preserveCodexMetadata: true,
  },
  {
    name: 'workbuddy',
    cliBin: 'workbuddy',
    envSkillsDir: 'WORKBUDDY_SKILLS_DIR',
    envHomeDir: 'WORKBUDDY_HOME',
    candidateRelConfigDirs: [['.workbuddy-ai'], ['.workbuddy']],
    candidateRelSkillsDirs: [
      ['.workbuddy-ai', 'skills'],
      ['.workbuddy', 'skills'],
    ],
    defaultRelConfigDir: ['.workbuddy'],
    defaultRelSkillsDir: ['.workbuddy', 'skills'],
    supportsClaudeHooks: true,
  },
  {
    name: 'codebuddy',
    cliBin: 'codebuddy',
    envSkillsDir: 'CODEBUDDY_SKILLS_DIR',
    envHomeDir: 'CODEBUDDY_HOME',
    defaultRelConfigDir: ['.codebuddy'],
    defaultRelSkillsDir: ['.codebuddy', 'skills'],
    supportsClaudeHooks: true,
  },
]);

const STANDARD_SKILL_HOST_ADAPTERS = Object.fromEntries(
  SKILL_HOST_MANIFEST.map((spec) => [spec.name, createSkillHostAdapter(spec)])
);

export const HOST_ADAPTERS = Object.freeze({
  antigravity: antigravityAdapter,
  dsh: dshAdapter,
  gemini: geminiAdapter,
  ...STANDARD_SKILL_HOST_ADAPTERS,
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
