#!/usr/bin/env node
// sdd zero-dep ESM CLI (compat alias: sdd-forge):
// init, change, check, audit, install, uninstall, doctor, update.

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
  formatChangeReport,
  formatDoctorReport,
  formatInitReport,
  formatInstallReport,
  formatUninstallReport,
  formatUpdateReport,
} from './formatters.mjs';
import {
  HOST_ADAPTERS,
  HOST_NAMES,
  detectAvailableHosts,
  resolveHostTargets,
  resolveSelectedHosts as resolveRegistryHosts,
} from './hosts/index.mjs';
import { ensureInitHosts } from './init-hosts.mjs';
import { checkForUpdate } from './update-check.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const HOST_UNION = [...HOST_NAMES, 'all'].join('|');

const USAGE =
  'Usage:\n' +
  `  sdd init [--cwd <dir>] [--host ${HOST_UNION}] [--yes|-y] [--no-install] [--offline] [--dry-run] [--json]\n` +
  '  sdd change <new <name> [--bugfix|--skip-specs]|status|archive <name> [--force] [--allow-stale-spec]> [--cwd <dir>] [--json]\n' +
  '  sdd check [--cwd <dir>] [--json] [--with-diff] [--skip-gate] [--verify] [--ci]\n' +
  '  sdd audit [--cwd <dir>] [--json] [--stale-days <days>]\n' +
  `  sdd install [--host ${HOST_UNION}] [--profile <name>] [--upstream-ref <ref>] [--upstream-dir <dir>] [--offline] [--strict-upstream] [--with-planning] [--with-extras] [--with-deep-modules] [--with-fast] [--init [--cwd <dir>]] [--dry-run] [--json]\n` +
  `  sdd uninstall [--host ${HOST_UNION}] [--profile <name>] [--dry-run] [--json]\n` +
  `  sdd doctor [--host ${HOST_UNION}] [--profile <name>] [--fix] [--check-update] [--json]\n` +
  `  sdd update [--host ${HOST_UNION}] [--profile <name>] [--check-only] [--dry-run] [--json]\n` +
  '  sdd --version | --help\n';

const GLOBAL_OPTIONS = {
  help: { type: 'boolean', short: 'h', default: false },
  version: { type: 'boolean', short: 'v', default: false },
  json: { type: 'boolean', default: false },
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
      'skip-specs': { type: 'boolean', default: false },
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
        if (values['skip-specs'] && subcmd !== 'new') {
          throw new CliUsageError('Option "--skip-specs" is only supported for "change new"');
        }
        if (values.bugfix && values['skip-specs']) {
          throw new CliUsageError('Options "--bugfix" and "--skip-specs" cannot be combined');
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
        skipSpecs: Boolean(values['skip-specs']),
        force: Boolean(values.force),
        allowStaleSpec: Boolean(values['allow-stale-spec']),
        ...base,
      };
    },
    async run(opts) {
      if (opts.subcmd === 'new') {
        return createChangePacket(opts.cwd, opts.name, { bugfix: opts.bugfix, skipSpecs: opts.skipSpecs });
      }
      if (opts.subcmd === 'status') {
        return listChangePackets(opts.cwd);
      }
      return archiveChangePacket(opts.cwd, opts.name, {
        force: opts.force,
        allowStaleSpec: opts.allowStaleSpec,
      });
    },
    format: (output, opts) => formatChangeReport(output, opts.subcmd),
  },
  init: {
    options: {
      ...GLOBAL_OPTIONS,
      cwd: { type: 'string' },
      host: { type: 'string' },
      yes: { type: 'boolean', short: 'y', default: false },
      'no-install': { type: 'boolean', default: false },
      offline: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
    },
    parse(values, base) {
      const rawCwd = requireNonEmptyFlag(values, 'cwd');
      const host = requireNonEmptyFlag(values, 'host');
      const noInstall = Boolean(values['no-install']);
      if (!base.help && !base.version) {
        if (host !== undefined && noInstall) {
          throw new CliUsageError('Cannot combine "--host" and "--no-install" for command "init"');
        }
        if (host !== undefined) resolveSelectedHosts(host);
      }
      return {
        cwd: rawCwd ? path.resolve(rawCwd) : process.cwd(),
        host,
        yes: Boolean(values.yes),
        noInstall,
        offline: Boolean(values.offline),
        dryRun: Boolean(values['dry-run']),
        ...base,
      };
    },
    async run(opts) {
      const report = await scaffoldWorkspace(opts.cwd, { dryRun: opts.dryRun });
      const hosts = await ensureInitHosts({
        repoRoot: REPO_ROOT,
        host: opts.host,
        offline: opts.offline,
        yes: opts.yes,
        noInstall: opts.noInstall,
        dryRun: opts.dryRun,
        json: opts.json,
        env: process.env,
        createError: makeUsageError,
      });
      return { ...report, hosts };
    },
    format: (output) => formatInitReport(output),
  },
  check: {
    options: {
      ...GLOBAL_OPTIONS,
      cwd: { type: 'string' },
      'with-diff': { type: 'boolean', default: false },
      'skip-gate': { type: 'boolean', default: false },
      verify: { type: 'boolean', default: false },
      ci: { type: 'boolean', default: false },
      fix: { type: 'boolean', default: false },
    },
    parse(values, base) {
      const rawCwd = requireNonEmptyFlag(values, 'cwd');
      return {
        cwd: rawCwd ? path.resolve(rawCwd) : process.cwd(),
        withDiff: Boolean(values['with-diff']),
        skipGate: Boolean(values['skip-gate']),
        verify: Boolean(values.verify),
        ci: Boolean(values.ci),
        fix: Boolean(values.fix),
        ...base,
      };
    },
    async run(opts) {
      return runCheck(opts.cwd, {
        withDiff: opts.withDiff,
        skipGate: opts.skipGate,
        verify: opts.verify,
        ci: opts.ci,
        fix: opts.fix,
      });
    },
    format: (output) => formatCheckReport(output),
  },
  audit: {
    options: {
      ...GLOBAL_OPTIONS,
      cwd: { type: 'string' },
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
        staleDays,
        ...base,
      };
    },
    async run(opts) {
      const repoRoot = await requireRepoRoot(opts.cwd, 'audit');
      return auditRepository(repoRoot, { staleDays: opts.staleDays });
    },
    format: (output) => formatAuditReport(output),
  },
  install: {
    options: {
      ...GLOBAL_OPTIONS,
      host: { type: 'string' },
      profile: { type: 'string' },
      'upstream-ref': { type: 'string' },
      'upstream-dir': { type: 'string' },
      offline: { type: 'boolean', default: false },
      'sync-upstream': { type: 'boolean', default: false },
      'strict-upstream': { type: 'boolean', default: false },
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
        syncUpstream: Boolean(values['sync-upstream']),
        strictUpstream: Boolean(values['strict-upstream']),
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
      const needsOnlineUpstream = Boolean(
        opts.syncUpstream ||
          opts.strictUpstream ||
          opts.withPlanning ||
          opts.withExtras ||
          opts.withDeepModules ||
          opts.upstreamRef ||
          opts.upstreamSourceDir
      );
      const installOpts = { ...opts, offline: opts.offline || !needsOnlineUpstream };
      const results = adapters.map((adapter) => adapter.install(REPO_ROOT, installOpts));
      if (opts.init) {
        results.push({ init: await scaffoldWorkspace(opts.cwd, { dryRun: opts.dryRun }) });
      }
      return { ok: true, ...(detectedHosts ? { detectedHosts } : {}), results };
    },
    format: (output) => formatInstallReport(output),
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
    format: (output) => formatUninstallReport(output),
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
    format: (output) => formatDoctorReport(output),
  },
  update: {
    options: {
      ...GLOBAL_OPTIONS,
      host: { type: 'string' },
      profile: { type: 'string' },
      'check-only': { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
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
        checkOnly: Boolean(values['check-only']),
        dryRun: Boolean(values['dry-run']),
        ...base,
      };
    },
    async run(opts) {
      const currentVersion = readPackageVersion();
      const update = await checkForUpdate({
        currentVersion,
        env: process.env,
      });
      const upgradeCommand = update.upgradeCommand ?? null;

      if (opts.checkOnly) {
        return {
          ok: true,
          currentVersion,
          checkOnly: true,
          dryRun: opts.dryRun,
          update,
          upgradeCommand,
        };
      }

      const { adapters } = resolveHostTargets({
        host: opts.host,
        env: process.env,
        opts,
        requireDetected: false,
        createError: makeUsageError,
      });
      const targetAdapters = adapters.length > 0 ? adapters : resolveSelectedHosts(opts.host ?? 'all');
      const hosts = targetAdapters.map((adapter) =>
        adapter.doctor(process.env, {
          ...opts,
          fix: !opts.dryRun,
          repoRoot: REPO_ROOT,
        })
      );
      const healthy = hosts.every((h) => Boolean(h.healthy));
      return {
        ok: healthy,
        currentVersion,
        checkOnly: false,
        dryRun: opts.dryRun,
        healthy,
        update,
        upgradeCommand,
        hosts,
      };
    },
    format: (output) => formatUpdateReport(output),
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

  const base = {
    help: Boolean(values.help),
    version: Boolean(values.version),
    json: Boolean(values.json),
  };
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

  const spec = COMMANDS[cmd];
  const output = await spec.run(opts);
  if (opts.json || typeof spec.format !== 'function') {
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
  } else {
    process.stdout.write(spec.format(output, opts));
  }

  if ((cmd === 'check' || cmd === 'audit' || cmd === 'change') && output && output.ok === false) {
    process.exitCode = 1;
  }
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
