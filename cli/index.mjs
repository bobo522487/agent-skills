#!/usr/bin/env node
// sdd-forge zero-dep ESM CLI: init, install, doctor.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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

export function scaffoldWorkspace(cwd = process.cwd(), opts = {}) {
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

function readFlagValue(rest, i, flagName) {
  const next = rest[i + 1];
  if (!next || next.startsWith('-')) {
    throw new CliUsageError(`Missing value for ${flagName}`);
  }
  return next;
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

  const opts = {
    host: undefined,
    withDeepModules: false,
    withFast: false,
    init: false,
    dryRun: false,
    cwd: process.cwd(),
    profile: undefined,
    help: false,
    version: false,
  };

  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (a === '--help' || a === '-h') {
      opts.help = true;
    } else if (a === '--version' || a === '-v') {
      opts.version = true;
    } else if (a === '--host') {
      opts.host = readFlagValue(rest, i, '--host');
      i += 1;
    } else if (a.startsWith('--host=')) {
      opts.host = a.slice('--host='.length);
      if (!opts.host) throw new CliUsageError('Missing value for --host');
    } else if (a === '--with-deep-modules') {
      opts.withDeepModules = true;
    } else if (a === '--with-fast') {
      opts.withFast = true;
    } else if (a === '--init') {
      opts.init = true;
    } else if (a === '--dry-run') {
      opts.dryRun = true;
    } else if (a === '--cwd') {
      opts.cwd = path.resolve(readFlagValue(rest, i, '--cwd'));
      i += 1;
    } else if (a.startsWith('--cwd=')) {
      const val = a.slice('--cwd='.length);
      if (!val) throw new CliUsageError('Missing value for --cwd');
      opts.cwd = path.resolve(val);
    } else if (a === '--profile') {
      opts.profile = readFlagValue(rest, i, '--profile');
      i += 1;
    } else if (a.startsWith('--profile=')) {
      opts.profile = a.slice('--profile='.length);
      if (!opts.profile) throw new CliUsageError('Missing value for --profile');
    } else {
      throw new CliUsageError(`Unknown argument "${a}"`);
    }
  }

  return { cmd: rawCmd, opts };
}

function main() {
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
    const res = scaffoldWorkspace(opts.cwd, { dryRun: opts.dryRun });
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return;
  }

  if (cmd === 'install') {
    const adapters = resolveSelectedHosts(opts.host ?? 'antigravity');
    const results = adapters.map((adapter) => adapter.install(REPO_ROOT, opts));
    if (!opts.dryRun) clearUpdateCache();
    if (opts.init) {
      results.push({ init: scaffoldWorkspace(opts.cwd, { dryRun: opts.dryRun }) });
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
    main();
  } catch (err) {
    process.stderr.write(`✗ ${err.message}\n`);
    if (err instanceof CliUsageError) {
      process.stderr.write(`\n${USAGE}`);
      process.exit(err.exitCode);
    }
    process.exit(1);
  }
}
