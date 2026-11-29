#!/usr/bin/env node
// sdd-forge zero-dep ESM CLI: init, install, doctor.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getUpdateCachePath } from '../adapters/antigravity/lib/paths.mjs';
import { runGit } from '../core/lib/git-status.mjs';
import { installAntigravityHost } from './hosts/antigravity.mjs';
import { installDshHost, resolveDshPluginDir } from './hosts/dsh.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function scaffoldWorkspace(cwd = process.cwd(), { dryRun = false } = {}) {
  const top = runGit(cwd, ['rev-parse', '--show-toplevel']);
  if (top.error || top.status !== 0 || !top.stdout?.trim()) {
    throw new Error('init 需要在 Git 仓库内运行');
  }
  const repoRoot = top.stdout.trim();
  const tplDir = path.join(REPO_ROOT, 'shared', 'templates');
  const targets = ['constitution.md', 'architecture.md', 'coding-standards.md'];
  const actions = [];

  for (const name of targets) {
    const src = path.join(tplDir, name);
    const dest = path.join(repoRoot, 'docs', name);
    if (fs.existsSync(dest)) {
      actions.push({ file: dest, status: 'skip' });
      continue;
    }
    if (!dryRun) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(src, dest);
    }
    actions.push({ file: dest, status: dryRun ? 'would-add' : 'add' });
  }
  return { repoRoot, actions };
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
    const hosts = opts.host === 'all' ? ['antigravity', 'dsh'] : [opts.host];
    const results = [];
    for (const h of hosts) {
      if (h === 'antigravity') {
        results.push(installAntigravityHost(REPO_ROOT, opts));
      } else if (h === 'dsh') {
        results.push(installDshHost(REPO_ROOT, opts));
      } else {
        throw new Error(`Unsupported host "${h}". Supported: antigravity, dsh, all`);
      }
    }
    if (!opts.dryRun) {
      const cachePath = getUpdateCachePath();
      if (cachePath) fs.rmSync(cachePath, { force: true });
    }
    if (opts.init) {
      results.push({ init: scaffoldWorkspace(opts.cwd, { dryRun: opts.dryRun }) });
    }
    process.stdout.write(`${JSON.stringify({ ok: true, results }, null, 2)}\n`);
    return;
  }

  if (cmd === 'doctor') {
    const dshDir = resolveDshPluginDir();
    process.stdout.write(
      `${JSON.stringify(
        {
          repoRoot: REPO_ROOT,
          dshPluginDir: dshDir,
          dshInstalled: fs.existsSync(path.join(dshDir, 'adapters', 'dsh', 'index.mjs')),
        },
        null,
        2
      )}\n`
    );
    return;
  }

  process.stdout.write(
    'Usage:\n' +
      '  sdd-forge init [--cwd <dir>] [--dry-run]\n' +
      '  sdd-forge install --host antigravity|dsh|all [--with-deep-modules] [--with-fast] [--init] [--dry-run]\n' +
      '  sdd-forge doctor\n'
  );
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`✗ ${err.message}\n`);
    process.exit(1);
  }
}
