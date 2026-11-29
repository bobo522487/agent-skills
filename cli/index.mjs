#!/usr/bin/env node
// sdd-forge zero-dep ESM CLI: init, install, doctor.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scaffoldDocs } from '../core/doc-contract.mjs';
import { isMainModule } from '../core/lib/entrypoint.mjs';
import { clearUpdateCache } from '../core/update-check.mjs';
import { antigravityAdapter } from './hosts/antigravity.mjs';
import { dshAdapter } from './hosts/dsh.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const HOST_ADAPTERS = {
  antigravity: antigravityAdapter,
  dsh: dshAdapter,
};

export function resolveSelectedHosts(hostArg) {
  if (hostArg === 'all') return Object.values(HOST_ADAPTERS);
  const adapter = HOST_ADAPTERS[hostArg];
  if (!adapter) {
    const supported = [...Object.keys(HOST_ADAPTERS), 'all'].join(', ');
    throw new Error(`Unsupported host "${hostArg}". Supported: ${supported}`);
  }
  return [adapter];
}

export function scaffoldWorkspace(cwd = process.cwd(), opts = {}) {
  return scaffoldDocs(cwd, path.join(REPO_ROOT, 'shared', 'templates'), opts);
}

function parseCliArgs(argv) {
  const [cmd = 'help', ...rest] = argv;
  const opts = {
    host: 'antigravity',
    withDeepModules: false,
    withFast: false,
    init: false,
    dryRun: false,
    cwd: process.cwd(),
    profile: undefined,
  };
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (a === '--host' && rest[i + 1]) {
      opts.host = rest[++i];
    } else if (a.startsWith('--host=')) {
      opts.host = a.slice('--host='.length);
    } else if (a === '--with-deep-modules') {
      opts.withDeepModules = true;
    } else if (a === '--with-fast') {
      opts.withFast = true;
    } else if (a === '--init') {
      opts.init = true;
    } else if (a === '--dry-run') {
      opts.dryRun = true;
    } else if (a === '--cwd' && rest[i + 1]) {
      opts.cwd = path.resolve(rest[++i]);
    } else if (a === '--profile' && rest[i + 1]) {
      opts.profile = rest[++i];
    } else if (a.startsWith('--profile=')) {
      opts.profile = a.slice('--profile='.length);
    }
  }
  return { cmd, opts };
}

function main() {
  const { cmd, opts } = parseCliArgs(process.argv.slice(2));

  if (cmd === 'init') {
    const res = scaffoldWorkspace(opts.cwd, { dryRun: opts.dryRun });
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return;
  }

  if (cmd === 'install') {
    const adapters = resolveSelectedHosts(opts.host);
    const results = adapters.map((adapter) => adapter.install(REPO_ROOT, opts));
    if (!opts.dryRun) clearUpdateCache();
    if (opts.init) {
      results.push({ init: scaffoldWorkspace(opts.cwd, { dryRun: opts.dryRun }) });
    }
    process.stdout.write(`${JSON.stringify({ ok: true, results }, null, 2)}\n`);
    return;
  }

  if (cmd === 'doctor') {
    const adapters = resolveSelectedHosts(opts.host === 'antigravity' && !process.argv.includes('--host') ? 'all' : opts.host);
    const hosts = adapters.map((adapter) => adapter.doctor(process.env, opts));
    process.stdout.write(`${JSON.stringify({ repoRoot: REPO_ROOT, hosts }, null, 2)}\n`);
    return;
  }

  process.stdout.write(
    'Usage:\n' +
      '  sdd-forge init [--cwd <dir>] [--dry-run]\n' +
      '  sdd-forge install --host antigravity|dsh|all [--profile <name>] [--with-deep-modules] [--with-fast] [--init] [--dry-run]\n' +
      '  sdd-forge doctor [--host antigravity|dsh|all] [--profile <name>]\n'
  );
}

if (isMainModule(import.meta.url)) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`✗ ${err.message}\n`);
    process.exit(1);
  }
}
