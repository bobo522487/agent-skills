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
  '  sdd-forge install [--host antigravity|dsh|all] [--profile <name>] [--with-deep-modules] [--with-fast] [--init] [--dry-run]\n' +
  '  sdd-forge doctor [--host antigravity|dsh|all] [--profile <name>]\n' +
  '  sdd-forge --version | --help\n';

const CLI_OPTIONS = {
  help: { type: 'boolean', short: 'h', default: false },
  version: { type: 'boolean', short: 'v', default: false },
  host: { type: 'string' },
  profile: { type: 'string' },
  cwd: { type: 'string' },
  'with-deep-modules': { type: 'boolean', default: false },
  'with-fast': { type: 'boolean', default: false },
  init: { type: 'boolean', default: false },
  'dry-run': { type: 'boolean', default: false },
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
  if (!values[key] || values[key].startsWith('-')) {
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
  if (!['init', 'install', 'doctor'].includes(rawCmd)) {
    throw new CliUsageError(`Unknown command "${rawCmd}"`);
  }

  let values;
  try {
    ({ values } = nodeParseArgs({
      args: rest,
      strict: true,
      allowPositionals: false,
      options: CLI_OPTIONS,
    }));
  } catch (err) {
    const unknownMatch = err?.message?.match(/Unknown option '([^']+)'/);
    if (unknownMatch) {
      throw new CliUsageError(`Unknown argument "${unknownMatch[1]}"`);
    }
    throw new CliUsageError(err.message);
  }

  const host = requireNonEmptyFlag(values, 'host');
  const profile = requireNonEmptyFlag(values, 'profile');
  const rawCwd = requireNonEmptyFlag(values, 'cwd');

  return {
    cmd: rawCmd,
    opts: {
      host,
      withDeepModules: values['with-deep-modules'],
      withFast: values['with-fast'],
      init: values.init,
      dryRun: values['dry-run'],
      cwd: rawCwd ? path.resolve(rawCwd) : process.cwd(),
      profile,
      help: values.help,
      version: values.version,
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
    if (!opts.dryRun) clearUpdateCache(process.env);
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
