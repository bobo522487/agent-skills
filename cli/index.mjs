#!/usr/bin/env node
// sdd-forge zero-dep ESM CLI: init, install, doctor.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs as nodeParseArgs } from 'node:util';
import { scaffoldDocs } from '../core/doc-contract.mjs';
import { isMainModule } from '../core/lib/entrypoint.mjs';
import { clearUpdateCache } from '../core/update-check.mjs';
import { antigravityAdapter } from './hosts/antigravity.mjs';
import { dshAdapter } from './hosts/dsh.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const USAGE =
  'Usage:\n' +
  '  sdd-forge init [--cwd <dir>] [--dry-run]\n' +
  '  sdd-forge install [--host antigravity|dsh|all] [--profile <name>] [--with-deep-modules] [--with-fast] [--init [--cwd <dir>]] [--dry-run]\n' +
  '  sdd-forge doctor [--host antigravity|dsh|all] [--profile <name>]\n' +
  '  sdd-forge --version | --help\n';

const GLOBAL_OPTIONS = {
  help: { type: 'boolean', short: 'h', default: false },
  version: { type: 'boolean', short: 'v', default: false },
};

const COMMAND_OPTIONS = {
  init: {
    ...GLOBAL_OPTIONS,
    cwd: { type: 'string' },
    'dry-run': { type: 'boolean', default: false },
  },
  install: {
    ...GLOBAL_OPTIONS,
    host: { type: 'string' },
    profile: { type: 'string' },
    'with-deep-modules': { type: 'boolean', default: false },
    'with-fast': { type: 'boolean', default: false },
    init: { type: 'boolean', default: false },
    cwd: { type: 'string' },
    'dry-run': { type: 'boolean', default: false },
  },
  doctor: {
    ...GLOBAL_OPTIONS,
    host: { type: 'string' },
    profile: { type: 'string' },
  },
};

const KNOWN_OPTION_FLAGS = new Set(
  Object.values(COMMAND_OPTIONS).flatMap((opts) => Object.keys(opts).map((key) => `--${key}`))
);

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

export function parseCliArgs(argv) {
  const [rawCmd, ...rest] = argv;
  if (!rawCmd || rawCmd === 'help' || rawCmd === '--help' || rawCmd === '-h') {
    return { cmd: 'help', opts: {} };
  }
  if (rawCmd === '--version' || rawCmd === '-v') {
    return { cmd: 'version', opts: {} };
  }
  const commandOptions = COMMAND_OPTIONS[rawCmd];
  if (!commandOptions) {
    throw new CliUsageError(`Unknown command "${rawCmd}"`);
  }

  let values;
  try {
    ({ values } = nodeParseArgs({
      args: rest,
      strict: true,
      allowPositionals: false,
      options: commandOptions,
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

  const help = Boolean(values.help);
  const version = Boolean(values.version);

  if (rawCmd === 'init') {
    const rawCwd = requireNonEmptyFlag(values, 'cwd');
    return {
      cmd: rawCmd,
      opts: {
        cwd: rawCwd ? path.resolve(rawCwd) : process.cwd(),
        dryRun: Boolean(values['dry-run']),
        help,
        version,
      },
    };
  }

  if (rawCmd === 'install') {
    const host = requireNonEmptyFlag(values, 'host');
    const profile = requireNonEmptyFlag(values, 'profile');
    const rawCwd = requireNonEmptyFlag(values, 'cwd');
    const init = Boolean(values.init);

    if (!help && !version) {
      if (rawCwd !== undefined && !init) {
        throw new CliUsageError('Option "--cwd" requires "--init" for command "install"');
      }
      if (host !== undefined) {
        resolveSelectedHosts(host);
      }
    }

    return {
      cmd: rawCmd,
      opts: {
        host,
        profile,
        withDeepModules: Boolean(values['with-deep-modules']),
        withFast: Boolean(values['with-fast']),
        init,
        cwd: rawCwd ? path.resolve(rawCwd) : process.cwd(),
        dryRun: Boolean(values['dry-run']),
        help,
        version,
      },
    };
  }

  const host = requireNonEmptyFlag(values, 'host');
  const profile = requireNonEmptyFlag(values, 'profile');
  if (!help && !version && host !== undefined) {
    resolveSelectedHosts(host);
  }

  return {
    cmd: rawCmd,
    opts: {
      host,
      profile,
      help,
      version,
    },
  };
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

  if (cmd === 'init') {
    const res = await scaffoldWorkspace(opts.cwd, { dryRun: opts.dryRun });
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return;
  }

  if (cmd === 'install') {
    const adapters = resolveSelectedHosts(opts.host ?? 'antigravity');
    const results = adapters.map((adapter) => adapter.install(REPO_ROOT, opts));
    if (!opts.dryRun) clearUpdateCache({ env: process.env });
    if (opts.init) {
      results.push({ init: await scaffoldWorkspace(opts.cwd, { dryRun: opts.dryRun }) });
    }
    process.stdout.write(`${JSON.stringify({ ok: true, results }, null, 2)}\n`);
    return;
  }

  if (cmd === 'doctor') {
    const adapters = resolveSelectedHosts(opts.host ?? 'all');
    const hosts = adapters.map((adapter) => adapter.doctor(process.env, opts));
    process.stdout.write(`${JSON.stringify({ repoRoot: REPO_ROOT, hosts }, null, 2)}\n`);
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
