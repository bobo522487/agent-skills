import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseCliArgs } from '../cli/index.mjs';
import { installUpstreamSkills } from '../cli/upstream-skills.mjs';
import { CORE_SKILLS } from '../core/contract.mjs';
import { createCommandRunner } from '../core/lib/process-runner.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(REPO_ROOT, 'cli', 'index.mjs');

test('package.json exposes sdd as primary bin alongside sdd-forge compat alias and USAGE uses sdd', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.bin.sdd, './cli/index.mjs');
  assert.equal(pkg.bin['sdd-forge'], './cli/index.mjs');

  const help = spawnSync(process.execPath, [CLI_PATH, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /sdd init /);
  assert.match(help.stdout, /sdd update /);
  assert.match(help.stdout, /--strict-upstream/);
  assert.match(help.stdout, /--json/);
});

test('installUpstreamSkills auto-falls-back to bundled offline skills when fallbackOnError is true (git & npx)', () => {
  const tmpGit = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-fallback-git-'));
  const tmpNpx = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-fallback-npx-'));
  try {
    // 1. git transport network failure -> auto-fallback to bundled CORE_SKILLS
    const gitRes = installUpstreamSkills({
      transport: 'git',
      skillsRoot: tmpGit,
      withPlanning: true, // optional skill not in bundled fallback should be reported in skippedOptional
      fallbackOnError: true,
      spawn: () => ({ status: 128, stdout: '', stderr: 'fatal: unable to access github.com' }),
    });
    assert.equal(gitRes.fallback, 'offline');
    assert.equal(gitRes.fallbackFrom, 'git');
    assert.equal(gitRes.offline, true);
    assert.deepEqual(gitRes.installed, [...CORE_SKILLS]);
    assert.ok(Array.isArray(gitRes.skippedOptional) && gitRes.skippedOptional.length > 0);
    for (const skill of CORE_SKILLS) {
      assert.equal(fs.existsSync(path.join(tmpGit, skill, 'SKILL.md')), true);
    }

    // 2. npx transport timeout -> auto-fallback to bundled CORE_SKILLS
    const npxRes = installUpstreamSkills({
      transport: 'npx',
      targetAgent: 'antigravity',
      skillsRoot: tmpNpx,
      fallbackOnError: true,
      runner: createCommandRunner({
        platform: 'linux',
        spawn: () => ({
          status: null,
          signal: 'SIGTERM',
          error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }),
          stdout: '',
          stderr: '',
        }),
      }),
    });
    assert.equal(npxRes.fallback, 'offline');
    assert.equal(npxRes.fallbackFrom, 'npx');
    assert.deepEqual(npxRes.installed, [...CORE_SKILLS]);

    // 3. parseCliArgs parses --strict-upstream on install
    const parsed = parseCliArgs(['install', '--host', 'claude', '--strict-upstream', '--json']);
    assert.equal(parsed.opts.strictUpstream, true);
    assert.equal(parsed.opts.json, true);
  } finally {
    fs.rmSync(tmpGit, { recursive: true, force: true });
    fs.rmSync(tmpNpx, { recursive: true, force: true });
  }
});

test('CLI defaults to concise human-readable output for init, change, doctor, and supports --json uniformly', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-ux-repo-'));
  try {
    spawnSync('git', ['init'], { cwd: repo, stdio: 'ignore' });

    const initHuman = spawnSync(process.execPath, [CLI_PATH, 'init', '--cwd', repo], {
      encoding: 'utf8',
    });
    assert.equal(initHuman.status, 0);
    assert.match(initHuman.stdout, /✓ sdd init 完成/);
    assert.match(initHuman.stdout, /下一步：运行 sdd check/);

    const changeNewHuman = spawnSync(
      process.execPath,
      [CLI_PATH, 'change', 'new', 'ux-demo', '--cwd', repo],
      { encoding: 'utf8' }
    );
    assert.equal(changeNewHuman.status, 0);
    assert.match(changeNewHuman.stdout, /✓ 已创建变更包：ux-demo/);

    const changeStatusHuman = spawnSync(
      process.execPath,
      [CLI_PATH, 'change', 'status', '--cwd', repo],
      { encoding: 'utf8' }
    );
    assert.equal(changeStatusHuman.status, 0);
    assert.match(changeStatusHuman.stdout, /sdd change status：活跃 1 个/);

    const initJson = spawnSync(process.execPath, [CLI_PATH, 'init', '--cwd', repo, '--dry-run', '--json'], {
      encoding: 'utf8',
    });
    assert.equal(initJson.status, 0);
    const parsed = JSON.parse(initJson.stdout);
    assert.equal(parsed.agentsGuide.status, 'skip');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('sdd update --check-only queries GitHub releases statelessly and prints pinned upgrade command', async () => {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ tag_name: 'v9.9.9' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const mockPreload = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-update-preload-'));
  const preloadFile = path.join(mockPreload, 'redirect-fetch.mjs');
  fs.writeFileSync(
    preloadFile,
    `const origFetch = globalThis.fetch;\nglobalThis.fetch = (url, init) => origFetch(String(url).replace('https://api.github.com', 'http://127.0.0.1:${port}'), init);\n`,
    'utf8'
  );

  try {
    const runAsync = (args) =>
      new Promise((resolve) => {
        execFile(
          process.execPath,
          ['--import', pathToFileURL(preloadFile).href, CLI_PATH, ...args],
          { encoding: 'utf8', env: { ...process.env, SDD_FORGE_NO_UPDATE_CHECK: '' } },
          (error, stdout, stderr) => resolve({ status: error ? 1 : 0, stdout, stderr })
        );
      });

    const humanRes = await runAsync(['update', '--check-only']);
    assert.equal(humanRes.status, 0, humanRes.stderr);
    assert.match(humanRes.stdout, /v9\.9\.9/);
    assert.match(humanRes.stdout, /npx --yes github:bobo522487\/agent-skills#v9\.9\.9 install/);

    const jsonRes = await runAsync(['update', '--check-only', '--json']);
    assert.equal(jsonRes.status, 0, jsonRes.stderr);
    const parsed = JSON.parse(jsonRes.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.checkOnly, true);
    assert.equal(parsed.update.hasUpdate, true);
    assert.equal(parsed.upgradeCommand, 'npx --yes github:bobo522487/agent-skills#v9.9.9 install');
    assert.equal(hits, 2);
  } finally {
    server.close();
    fs.rmSync(mockPreload, { recursive: true, force: true });
  }
});

test('release workflow exists and enforces tag/package/plugin version parity', () => {
  const wfPath = path.join(REPO_ROOT, '.github', 'workflows', 'release.yml');
  assert.equal(fs.existsSync(wfPath), true);
  const yml = fs.readFileSync(wfPath, 'utf8');
  assert.match(yml, /v\*\.\*\.\*/);
  assert.match(yml, /plugin\.json/);
  assert.match(yml, /npm run verify/);
  assert.match(yml, /gh release create/);
});
