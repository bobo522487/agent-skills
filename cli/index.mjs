#!/usr/bin/env node
// sdd-forge zero-dep ESM CLI: init, change, check, audit, install, uninstall, doctor.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs as nodeParseArgs } from 'node:util';
import { archiveChangePacket, createChangePacket, listChangePackets } from '../core/change-packet.mjs';
import { scaffoldDocs } from '../core/doc-contract.mjs';
import { isMainModule } from '../core/lib/entrypoint.mjs';
import { requireRepoRoot } from '../core/lib/git-status.mjs';
import { auditRepository, formatAuditReport } from '../core/repo-audit.mjs';
import { formatCheckReport, runCheck } from './check.mjs';
import {
  HOST_ADAPTERS,
  HOST_NAMES,
  detectAvailableHosts,
  resolveHostTargets,
  resolveSelectedHosts as resolveRegistryHosts,
} from './hosts/index.mjs';
import { checkForUpdate } from './update-check.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const HOST_UNION = [...HOST_NAMES, 'all'].join('|');

const USAGE =
  'Usage:\n' +
  '  sdd-forge init [--cwd <dir>] [--dry-run]\n' +
  '  sdd-forge change <new <name> [--bugfix]|status|archive <name> [--force] [--allow-stale-spec]> [--cwd <dir>]\n' +
  '  sdd-forge check [--cwd <dir>] [--json] [--with-diff] [--skip-gate] [--verify] [--ci]\n' +
  '  sdd-forge audit [--cwd <dir>] [--json] [--stale-days <days>]\n' +
  `  sdd-forge install [--host ${HOST_UNION}] [--profile <name>] [--upstream-ref <ref>] [--upstream-dir <dir>] [--offline] [--with-planning] [--with-extras] [--with-deep-modules] [--with-fast] [--init [--cwd <dir>]] [--dry-run]\n` +
  `  sdd-forge uninstall [--host ${HOST_UNION}] [--profile <name>] [--dry-run]\n` +
  `  sdd-forge doctor [--host ${HOST_UNION}] [--profile <name>] [--fix] [--check-update]\n` +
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

export { HOST_ADAPTERS, detectAvailableHosts };

const makeUsageError = (msg) => new CliUsageError(msg);

export function resolveSelectedHosts(hostArg) {
  return resolveRegistryHosts(hostArg, makeUsageError);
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
      'allow-stale-spec': { type: 'boolean', default: false },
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
        if (values['allow-stale-spec'] && subcmd !== 'archive') {
          throw new CliUsageError('Option "--allow-stale-spec" is only supported for "change archive"');
        }
      }
      return {
        subcmd,
        name,
        cwd: rawCwd ? path.resolve(rawCwd) : process.cwd(),
        bugfix: Boolean(values.bugfix),
        force: Boolean(values.force),
        allowStaleSpec: Boolean(values['allow-stale-spec']),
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
      return archiveChangePacket(opts.cwd, opts.name, {
        force: opts.force,
        allowStaleSpec: opts.allowStaleSpec,
      });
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
      verify: { type: 'boolean', default: false },
      ci: { type: 'boolean', default: false },
    },
    parse(values, base) {
      const rawCwd = requireNonEmptyFlag(values, 'cwd');
      return {
        cwd: rawCwd ? path.resolve(rawCwd) : process.cwd(),
        json: Boolean(values.json),
        withDiff: Boolean(values['with-diff']),
        skipGate: Boolean(values['skip-gate']),
        verify: Boolean(values.verify),
        ci: Boolean(values.ci),
        ...base,
      };
    },
    async run(opts) {
      return runCheck(opts.cwd, {
        withDiff: opts.withDiff,
        skipGate: opts.skipGate,
        verify: opts.verify,
        ci: opts.ci,
      });
    },
  },
  audit: {
    options: {
      ...GLOBAL_OPTIONS,
      cwd: { type: 'string' },
      json: { type: 'boolean', default: false },
      'stale-days': { type: 'string' },
    },
    parse(values, base) {
      const rawCwd = requireNonEmptyFlag(values, 'cwd');
      const rawStaleDays = requireNonEmptyFlag(values, 'stale-days');
      let staleDays;
      if (rawStaleDays !== undefined) {
        if (!/^\d+$/.test(rawStaleDays) || Number.parseInt(rawStaleDays, 10) <= 0) {
          throw new CliUsageError(`Invalid --stale-days value "${rawStaleDays}" (expected positive integer)`);
        }
        staleDays = Number.parseInt(rawStaleDays, 10);
      }
      return {
        cwd: rawCwd ? path.resolve(rawCwd) : process.cwd(),
        json: Boolean(values.json),
        staleDays,
        ...base,
      };
    },
    async run(opts) {
      const repoRoot = await requireRepoRoot(opts.cwd, 'audit');
      return auditRepository(repoRoot, { staleDays: opts.staleDays });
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
      const { adapters, detectedHosts } = resolveHostTargets({
        host: opts.host,
        env: process.env,
        opts,
        requireDetected: true,
        createError: makeUsageError,
      });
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
      const { adapters, detectedHosts } = resolveHostTargets({
        host: opts.host,
        env: process.env,
        opts,
        requireDetected: false,
        createError: makeUsageError,
      });
      if (adapters.length === 0) {
        return { ok: true, detectedHosts: [], results: [] };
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
      const report = { repoRoot: REPO_ROOT, healthy: hosts.every((h) => Boolean(h.healthy)), hosts };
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
  if (cmd === 'audit') {
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    } else {
      process.stdout.write(formatAuditReport(output));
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
