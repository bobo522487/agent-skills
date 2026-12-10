#!/usr/bin/env node
// sdd-forge zero-dep ESM CLI: init, check, install, uninstall, doctor.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs as nodeParseArgs } from 'node:util';
import { archiveChangePacket, createChangePacket, listChangePackets } from '../core/change-packet.mjs';
import { scaffoldDocs } from '../core/doc-contract.mjs';
import { isMainModule } from '../core/lib/entrypoint.mjs';
import { formatCheckReport, runCheck } from './check.mjs';
import { antigravityAdapter } from './hosts/antigravity.mjs';
import { claudeAdapter } from './hosts/claude.mjs';
import { codexAdapter } from './hosts/codex.mjs';
import { cursorAdapter } from './hosts/cursor.mjs';
import { dshAdapter } from './hosts/dsh.mjs';
import { geminiAdapter } from './hosts/gemini.mjs';
import { checkForUpdate } from './update-check.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const USAGE =
  'Usage:\n' +
  '  sdd-forge init [--cwd <dir>] [--dry-run]\n' +
  '  sdd-forge change <new <name> [--bugfix]|status|archive <name> [--force]> [--cwd <dir>]\n' +
  '  sdd-forge check [--cwd <dir>] [--json] [--with-diff] [--skip-gate]\n' +
  '  sdd-forge install [--host antigravity|dsh|gemini|claude|cursor|codex|all] [--profile <name>] [--upstream-ref <ref>] [--upstream-dir <dir>] [--offline] [--with-planning] [--with-extras] [--with-deep-modules] [--with-fast] [--init [--cwd <dir>]] [--dry-run]\n' +
  '  sdd-forge uninstall [--host antigravity|dsh|gemini|claude|cursor|codex|all] [--profile <name>] [--dry-run]\n' +
  '  sdd-forge doctor [--host antigravity|dsh|gemini|claude|cursor|codex|all] [--profile <name>] [--fix] [--check-update]\n' +
  '  sdd-forge --version | --help\n';

const GLOBAL_OPTIONS = {
  help: { type: 'boolean', short: 'h', default: false },
  version: { type: 'boolean', short: 'v', default: false },
};

export class CliUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CliUsageError';
    this.exitCode = 2;
  }
}

export const HOST_ADAPTERS = {
  antigravity: antigravityAdapter,
  dsh: dshAdapter,
  gemini: geminiAdapter,
  claude: claudeAdapter,
  cursor: cursorAdapter,
  codex: codexAdapter,
};

export function resolveSelectedHosts(hostArg) {
  if (hostArg === 'all') return Object.values(HOST_ADAPTERS);
  const adapter = HOST_ADAPTERS[hostArg];
  if (!adapter) {
    const supported = [...Object.keys(HOST_ADAPTERS), 'all'].join(', ');
    throw new CliUsageError(`Unsupported host "${hostArg}". Supported: ${supported}`);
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

export async function scaffoldWorkspace(cwd = process.cwd(), opts = {}) {
  return scaffoldDocs(cwd, path.join(REPO_ROOT, 'shared', 'templates'), opts);
}

function readPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    return pkg.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function requireNonEmptyFlag(values, key) {
  if (values[key] === undefined) return undefined;
  const trimmed = values[key].trim();
  if (!trimmed || trimmed.startsWith('-')) {
    throw new CliUsageError(`Missing value for --${key}`);
  }
  return values[key];
}

const COMMANDS = {
  change: {
    allowPositionals: true,
    options: {
      ...GLOBAL_OPTIONS,
      cwd: { type: 'string' },
      bugfix: { type: 'boolean', default: false },
      force: { type: 'boolean', default: false },
    },
    parse(values, base, positionals = []) {
      const rawCwd = requireNonEmptyFlag(values, 'cwd');
      const [subcmd, name, ...extra] = positionals;
      if (!base.help && !base.version) {
        if (!subcmd || !['new', 'status', 'archive'].includes(subcmd)) {
          throw new CliUsageError(
            `Unknown change subcommand "${subcmd ?? ''}". Supported: new, status, archive`
          );
        }
        if ((subcmd === 'new' || subcmd === 'archive') && !name) {
          throw new CliUsageError(`Missing change name for "change ${subcmd}"`);
        }
        if ((subcmd === 'status' && name) || extra.length > 0) {
          throw new CliUsageError(`Unexpected extra arguments for "change ${subcmd}"`);
        }
        if (values.bugfix && subcmd !== 'new') {
          throw new CliUsageError('Option "--bugfix" is only supported for "change new"');
        }
        if (values.force && subcmd !== 'archive') {
          throw new CliUsageError('Option "--force" is only supported for "change archive"');
        }
      }
      return {
        subcmd,
        name,
        cwd: rawCwd ? path.resolve(rawCwd) : process.cwd(),
        bugfix: Boolean(values.bugfix),
        force: Boolean(values.force),
        ...base,
      };
    },
    async run(opts) {
      if (opts.subcmd === 'new') {
        return createChangePacket(opts.cwd, opts.name, { bugfix: opts.bugfix });
      }
      if (opts.subcmd === 'status') {
        return listChangePackets(opts.cwd);
      }
      return archiveChangePacket(opts.cwd, opts.name, { force: opts.force });
    },
  },
  init: {
    options: {
      ...GLOBAL_OPTIONS,
      cwd: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
    },
    parse(values, base) {
      const rawCwd = requireNonEmptyFlag(values, 'cwd');
      return {
        cwd: rawCwd ? path.resolve(rawCwd) : process.cwd(),
        dryRun: Boolean(values['dry-run']),
        ...base,
      };
    },
    async run(opts) {
      return scaffoldWorkspace(opts.cwd, { dryRun: opts.dryRun });
    },
  },
  check: {
    options: {
      ...GLOBAL_OPTIONS,
      cwd: { type: 'string' },
      json: { type: 'boolean', default: false },
      'with-diff': { type: 'boolean', default: false },
      'skip-gate': { type: 'boolean', default: false },
      ci: { type: 'boolean', default: false },
    },
    parse(values, base) {
      const rawCwd = requireNonEmptyFlag(values, 'cwd');
      return {
        cwd: rawCwd ? path.resolve(rawCwd) : process.cwd(),
        json: Boolean(values.json),
        withDiff: Boolean(values['with-diff']),
        skipGate: Boolean(values['skip-gate']),
        ci: Boolean(values.ci),
        ...base,
      };
    },
    async run(opts) {
      return runCheck(opts.cwd, {
        withDiff: opts.withDiff,
        skipGate: opts.skipGate,
        ci: opts.ci,
      });
    },
  },
  install: {
    options: {
      ...GLOBAL_OPTIONS,
      host: { type: 'string' },
      profile: { type: 'string' },
      'upstream-ref': { type: 'string' },
      'upstream-dir': { type: 'string' },
      offline: { type: 'boolean', default: false },
      'with-planning': { type: 'boolean', default: false },
      'with-extras': { type: 'boolean', default: false },
      'with-deep-modules': { type: 'boolean', default: false },
      'with-fast': { type: 'boolean', default: false },
      init: { type: 'boolean', default: false },
      cwd: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
    },
    parse(values, base) {
      const host = requireNonEmptyFlag(values, 'host');
      const profile = requireNonEmptyFlag(values, 'profile');
      const upstreamRef = requireNonEmptyFlag(values, 'upstream-ref');
      const rawUpstreamDir = requireNonEmptyFlag(values, 'upstream-dir');
      const rawCwd = requireNonEmptyFlag(values, 'cwd');
      const init = Boolean(values.init);

      if (!base.help && !base.version) {
        if (rawCwd !== undefined && !init) {
          throw new CliUsageError('Option "--cwd" requires "--init" for command "install"');
        }
        if (host !== undefined) resolveSelectedHosts(host);
      }

      return {
        host,
        profile,
        upstreamRef,
        upstreamSourceDir: rawUpstreamDir ? path.resolve(rawUpstreamDir) : undefined,
        offline: Boolean(values.offline),
        withPlanning: Boolean(values['with-planning']),
        withExtras: Boolean(values['with-extras']),
        withDeepModules: Boolean(values['with-deep-modules']),
        withFast: Boolean(values['with-fast']),
        init,
        cwd: rawCwd ? path.resolve(rawCwd) : process.cwd(),
        dryRun: Boolean(values['dry-run']),
        ...base,
      };
    },
    async run(opts) {
      let adapters;
      let detectedHosts;
      if (opts.host) {
        adapters = resolveSelectedHosts(opts.host);
      } else {
        const detected = detectAvailableHosts(process.env, opts);
        if (detected.length === 0) {
          const supported = [...Object.keys(HOST_ADAPTERS), 'all'].join('|');
          throw new CliUsageError(
            `No supported host auto-detected on this machine. Specify one explicitly with --host ${supported}`
          );
        }
        adapters = detected.map((item) => item.adapter);
        detectedHosts = adapters.map((adapter) => adapter.name);
      }
      const results = adapters.map((adapter) => adapter.install(REPO_ROOT, opts));
      if (opts.init) {
        results.push({ init: await scaffoldWorkspace(opts.cwd, { dryRun: opts.dryRun }) });
      }
      return { ok: true, ...(detectedHosts ? { detectedHosts } : {}), results };
    },
  },
  uninstall: {
    options: {
      ...GLOBAL_OPTIONS,
      host: { type: 'string' },
      profile: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
    },
    parse(values, base) {
      const host = requireNonEmptyFlag(values, 'host');
      const profile = requireNonEmptyFlag(values, 'profile');
      if (!base.help && !base.version && host !== undefined) {
        resolveSelectedHosts(host);
      }
      return { host, profile, dryRun: Boolean(values['dry-run']), ...base };
    },
    async run(opts) {
      let adapters;
      let detectedHosts;
      if (opts.host) {
        adapters = resolveSelectedHosts(opts.host);
      } else {
        const detected = detectAvailableHosts(process.env, opts);
        adapters = detected.map((item) => item.adapter);
        detectedHosts = adapters.map((adapter) => adapter.name);
        if (adapters.length === 0) {
          return { ok: true, detectedHosts: [], results: [] };
        }
      }
      const results = adapters.map((adapter) => adapter.uninstall(opts));
      return { ok: true, ...(detectedHosts ? { detectedHosts } : {}), results };
    },
  },
  doctor: {
    options: {
      ...GLOBAL_OPTIONS,
      host: { type: 'string' },
      profile: { type: 'string' },
      fix: { type: 'boolean', default: false },
      'check-update': { type: 'boolean', default: false },
    },
    parse(values, base) {
      const host = requireNonEmptyFlag(values, 'host');
      const profile = requireNonEmptyFlag(values, 'profile');
      if (!base.help && !base.version && host !== undefined) {
        resolveSelectedHosts(host);
      }
      return {
        host,
        profile,
        fix: Boolean(values.fix),
        checkUpdate: Boolean(values['check-update']),
        ...base,
      };
    },
    async run(opts) {
      const adapters = resolveSelectedHosts(opts.host ?? 'all');
      const hosts = adapters.map((adapter) =>
        adapter.doctor(process.env, { ...opts, repoRoot: REPO_ROOT })
      );
      const report = { repoRoot: REPO_ROOT, hosts };
      if (opts.checkUpdate) {
        report.update = await checkForUpdate({
          currentVersion: readPackageVersion(),
          env: process.env,
        });
      }
      return report;
    },
  },
};

const KNOWN_OPTION_FLAGS = new Set(
  Object.values(COMMANDS).flatMap((spec) => Object.keys(spec.options).map((key) => `--${key}`))
);

export function parseCliArgs(argv) {
  const [rawCmd, ...rest] = argv;
  if (!rawCmd || rawCmd === 'help' || rawCmd === '--help' || rawCmd === '-h') {
    return { cmd: 'help', opts: {} };
  }
  if (rawCmd === '--version' || rawCmd === '-v') {
    return { cmd: 'version', opts: {} };
  }
  const spec = COMMANDS[rawCmd];
  if (!spec) {
    throw new CliUsageError(`Unknown command "${rawCmd}"`);
  }

  let values;
  let positionals;
  try {
    ({ values, positionals } = nodeParseArgs({
      args: rest,
      strict: true,
      allowPositionals: Boolean(spec.allowPositionals),
      options: spec.options,
    }));
  } catch (err) {
    const unknownMatch = err?.message?.match(/Unknown option '([^']+)'/);
    if (unknownMatch) {
      const flag = unknownMatch[1];
      if (KNOWN_OPTION_FLAGS.has(flag)) {
        throw new CliUsageError(`Option "${flag}" is not supported for command "${rawCmd}"`);
      }
      throw new CliUsageError(`Unknown argument "${flag}"`);
    }
    throw new CliUsageError(err.message);
  }

  const base = { help: Boolean(values.help), version: Boolean(values.version) };
  return { cmd: rawCmd, opts: spec.parse(values, base, positionals) };
}

async function main() {
  const { cmd, opts } = parseCliArgs(process.argv.slice(2));

  if (cmd === 'version' || opts.version) {
    process.stdout.write(`${readPackageVersion()}\n`);
    return;
  }

  if (cmd === 'help' || opts.help) {
    process.stdout.write(USAGE);
    return;
  }

  const output = await COMMANDS[cmd].run(opts);
  if (cmd === 'check') {
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    } else {
      process.stdout.write(formatCheckReport(output));
    }
    if (!output.ok) process.exitCode = 1;
    return;
  }
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
  if (cmd === 'change' && output && output.ok === false) process.exitCode = 1;
}

if (isMainModule(import.meta.url)) {
  try {
    await main();
  } catch (err) {
    process.stderr.write(`✗ ${err.message}\n`);
    if (err instanceof CliUsageError) {
      process.stderr.write(`\n${USAGE}`);
      process.exit(err.exitCode);
    }
    process.exit(1);
  }
}
