import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as antigravityRuntimeMod from '../adapters/antigravity/lib/runtime.mjs';
import { antigravityAdapter, assembleAntigravityBundle, installAntigravityHost } from '../cli/hosts/antigravity.mjs';
import * as dshMod from '../cli/hosts/dsh.mjs';
import { dshAdapter, installDshHost } from '../cli/hosts/dsh.mjs';
import { doctorGeminiHost, geminiAdapter, installGeminiHost } from '../cli/hosts/gemini.mjs';
import { CliUsageError, parseCliArgs, resolveSelectedHosts, scaffoldWorkspace } from '../cli/index.mjs';
import * as fsAtomicMod from '../core/lib/fs-atomic.mjs';
import * as commandRunnerMod from '../core/lib/process-runner.mjs';
import { DEFAULT_COMMAND_TIMEOUT_MS, createCommandRunner, runCommand } from '../core/lib/process-runner.mjs';
import * as upstreamSkillsMod from '../cli/upstream-skills.mjs';
import {
  AUTO_INVOKE_SKILLS,
  CORE_SKILLS,
  UPSTREAM_REF,
  UPSTREAM_REPO,
  auditUpstreamSkills,
  getSkillCandidateFiles,
  installUpstreamSkills,
  installUpstreamSkillsFromGit,
  patchAndVerifySkills,
} from '../cli/upstream-skills.mjs';
import { hasFrontmatterKey } from '../core/lib/frontmatter.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('scaffoldWorkspace writes 3 templates to git root from nested subdir and is idempotent', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-cli-init-'));
  try {
    spawnSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
    const sub = path.join(dir, 'packages', 'app');
    fs.mkdirSync(sub, { recursive: true });

    const r1 = await scaffoldWorkspace(sub);
    assert.equal(r1.actions.filter((a) => a.status === 'add').length, 3);
    assert.equal(fs.existsSync(path.join(dir, 'docs', 'constitution.md')), true);

    fs.writeFileSync(path.join(dir, 'docs', 'architecture.md'), 'CUSTOM\n', 'utf8');
    const r2 = await scaffoldWorkspace(sub);
    assert.equal(r2.actions.every((a) => a.status === 'skip'), true);
    assert.equal(fs.readFileSync(path.join(dir, 'docs', 'architecture.md'), 'utf8'), 'CUSTOM\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('upstream-skills export surface, candidate resolution, and installUpstreamSkills via command-runner', () => {
  assert.equal('patchSkillFile' in upstreamSkillsMod, false);
  assert.deepEqual(Object.keys(upstreamSkillsMod).sort(), [
    'AUTO_INVOKE_SKILLS',
    'CORE_SKILLS',
    'UPSTREAM_REF',
    'UPSTREAM_REPO',
    'auditUpstreamSkills',
    'getSkillCandidateFiles',
    'installUpstreamSkills',
    'installUpstreamSkillsFromGit',
    'patchAndVerifySkills',
    'resolveHostHome',
  ]);
  assert.equal(CORE_SKILLS.length, 12);
  assert.equal(AUTO_INVOKE_SKILLS.length, 6);

  // Candidate resolution isolates explicit env (including empty {}) without leaking host os.homedir(), and deduplicates paths.
  assert.deepEqual(getSkillCandidateFiles('', { GEMINI_HOME: '/tmp/gem' }), []);
  assert.deepEqual(getSkillCandidateFiles('implement', {}), []);
  assert.deepEqual(getSkillCandidateFiles('implement', { GEMINI_HOME: '/tmp/gem' }), [
    path.join('/tmp/gem', 'config', 'skills', 'implement', 'SKILL.md'),
  ]);
  assert.deepEqual(
    getSkillCandidateFiles('implement', {
      HOME: '/tmp/h',
      USERPROFILE: '/tmp/h',
      GEMINI_HOME: path.join('/tmp/h', '.gemini'),
    }),
    [
      path.join('/tmp/h', '.gemini', 'config', 'skills', 'implement', 'SKILL.md'),
      path.join('/tmp/h', '.agents', 'skills', 'implement', 'SKILL.md'),
    ]
  );

  // dryRun does not invoke runner and returns expected skill list.
  let called = false;
  const dryRes = installUpstreamSkills({
    dryRun: true,
    runner: () => {
      called = true;
      return { ok: true, summary: '' };
    },
  });
  assert.equal(called, false);
  assert.deepEqual(dryRes, { expected: CORE_SKILLS, dryRun: true });

  const dryDeep = installUpstreamSkills({ withDeepModules: true, dryRun: true });
  assert.equal(dryDeep.expected.length, 13);
  assert.equal(dryDeep.expected.includes('setup-ts-deep-modules'), true);

  // Success path via createCommandRunner passes env, timeout 120_000, stdio inherit, and Windows/POSIX shims.
  const customEnv = { GEMINI_HOME: '/tmp/custom-gem', PATH: process.env.PATH || '' };
  const posixCalls = [];
  const posixRunner = createCommandRunner({
    platform: 'linux',
    spawn: (cmd, args, opts) => {
      posixCalls.push({ cmd, args, opts });
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  const okRes = installUpstreamSkills({
    targetAgent: 'antigravity',
    withDeepModules: true,
    env: customEnv,
    runner: posixRunner,
  });
  assert.equal(okRes.dryRun, false);
  assert.equal(okRes.expected.length, 13);
  assert.equal(posixCalls.length, 1);
  assert.equal(posixCalls[0].cmd, 'npx');
  assert.equal(posixCalls[0].opts.shell, false);
  assert.equal(posixCalls[0].opts.windowsHide, true);
  assert.equal(posixCalls[0].opts.timeout, 120_000);
  assert.equal(posixCalls[0].opts.stdio, 'inherit');
  assert.equal(posixCalls[0].opts.env, customEnv);
  assert.deepEqual(posixCalls[0].args, [
    '-y',
    'skills@latest',
    'add',
    UPSTREAM_REPO,
    ...okRes.expected.map((s) => `--skill=${s}`),
    '-g',
    '-a',
    'antigravity',
    '-y',
  ]);

  const winCalls = [];
  const winRunner = createCommandRunner({
    platform: 'win32',
    spawn: (cmd, args, opts) => {
      winCalls.push({ cmd, args, opts });
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  installUpstreamSkills({ targetAgent: 'dsh', env: customEnv, runner: winRunner });
  assert.equal(winCalls[0].cmd, 'npx.cmd');
  assert.equal(winCalls[0].opts.shell, true);

  // Timeout, non-zero exit, and ENOENT errors surface unified runner summary.
  assert.throws(
    () =>
      installUpstreamSkills({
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
      }),
    /Failed to install upstream skills.*timed out/
  );
  assert.throws(
    () =>
      installUpstreamSkills({
        runner: createCommandRunner({
          platform: 'linux',
          spawn: () => ({ status: 1, stdout: '', stderr: 'registry unavailable' }),
        }),
      }),
    /Failed to install upstream skills.*exit 1.*registry unavailable/
  );
  assert.throws(
    () =>
      installUpstreamSkills({
        runner: createCommandRunner({
          platform: 'linux',
          spawn: () => ({
            status: null,
            signal: null,
            error: Object.assign(new Error('spawn npx ENOENT'), { code: 'ENOENT' }),
            stdout: '',
            stderr: '',
          }),
        }),
      }),
    /Failed to install upstream skills.*ENOENT/
  );
});

test('assembleAntigravityBundle creates self-contained plugin bundle with valid hooks.json', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-bundle-'));
  try {
    assembleAntigravityBundle(REPO_ROOT, out);
    assert.equal(fs.existsSync(path.join(out, '.antigravity-plugin', 'plugin.json')), true);
    assert.equal(fs.existsSync(path.join(out, 'hooks.json')), true);
    assert.equal(fs.existsSync(path.join(out, 'core', 'stop-gate.mjs')), true);
    assert.equal(fs.existsSync(path.join(out, 'rules', 'AGENTS.md')), true);
    assert.equal(fs.existsSync(path.join(out, 'adapters', 'dsh')), false);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test('installDshHost stages a valid DSH bundle, handles symlinked plugin dirs, and registers it in the selected profile', () => {
  const realRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-dsh-inst-'));
  const linkBase = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-dsh-link-'));
  const dshRoot = path.join(linkBase, 'plugins-link');
  fs.symlinkSync(realRoot, dshRoot, 'dir');

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-dsh-home-'));
  const env = { DSH_PLUGINS_DIR: dshRoot, DSH_HOME: home };
  const calls = [];
  const spawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const profileDir = path.join(home, 'profiles', args[2]);
    fs.mkdirSync(path.join(profileDir, 'node_modules'), { recursive: true });
    fs.writeFileSync(
      path.join(profileDir, 'package.json'),
      JSON.stringify({
        name: `dsh-profile-${args[2]}`,
        private: true,
        dependencies: { 'sdd-forge': args[4] },
        dsh: { profile: { bundles: ['sdd-forge'] } },
      }),
      'utf8'
    );
    fs.symlinkSync(args[4], path.join(profileDir, 'node_modules', 'sdd-forge'), 'dir');
    return { status: 0, stdout: '', stderr: '' };
  };
  try {
    const res = installDshHost(REPO_ROOT, { env, profile: 'probe', spawn });
    assert.equal(res.installed, true);
    assert.equal(res.registered, true);
    assert.equal(res.profile, 'probe');
    assert.deepEqual(calls[0].args, ['plugin', '--profile', 'probe', 'add', res.targetDir]);
    assert.equal(calls[0].opts.shell, process.platform === 'win32');
    assert.equal(fs.existsSync(path.join(res.targetDir, 'adapters', 'dsh', 'index.mjs')), true);
    assert.equal(fs.existsSync(path.join(res.targetDir, 'core', 'review-scope.mjs')), true);
    assert.equal(fs.existsSync(path.join(res.targetDir, 'cordis.patch.yml')), true);
    assert.equal(fs.existsSync(path.join(res.targetDir, 'locale', 'en.json')), true);
    assert.equal(fs.existsSync(path.join(res.targetDir, 'icon.svg')), true);
    const manifest = JSON.parse(fs.readFileSync(path.join(res.targetDir, 'package.json'), 'utf8'));
    assert.equal(manifest.exports['.'], './adapters/dsh/index.mjs');
    assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml');
  } finally {
    fs.rmSync(realRoot, { recursive: true, force: true });
    fs.rmSync(linkBase, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('doctorDshHost reports registration only for the selected profile', () => {
  const dshRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-dsh-doc-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-dsh-home-'));
  try {
    fs.mkdirSync(path.join(dshRoot, 'sdd-forge', 'adapters', 'dsh'), { recursive: true });
    fs.writeFileSync(path.join(dshRoot, 'sdd-forge', 'adapters', 'dsh', 'index.mjs'), '', 'utf8');
    fs.writeFileSync(path.join(dshRoot, 'sdd-forge', 'cordis.patch.yml'), '', 'utf8');
    const env = { DSH_PLUGINS_DIR: dshRoot, DSH_HOME: home };
    const unregistered = dshAdapter.doctor(env, { profile: 'probe' });
    assert.equal(unregistered.pluginInstalled, true);
    assert.equal(unregistered.registered, false);

    const profileDir = path.join(home, 'profiles', 'probe');
    fs.mkdirSync(path.join(profileDir, 'node_modules'), { recursive: true });
    fs.writeFileSync(
      path.join(profileDir, 'package.json'),
      JSON.stringify({
        dependencies: { 'sdd-forge': path.join(dshRoot, 'sdd-forge') },
        dsh: { profile: { bundles: ['sdd-forge'] } },
      }),
      'utf8'
    );
    fs.symlinkSync(path.join(dshRoot, 'sdd-forge'), path.join(profileDir, 'node_modules', 'sdd-forge'), 'dir');
    const registered = dshAdapter.doctor(env, { profile: 'probe' });
    assert.equal(registered.registered, true);
    assert.equal(registered.profile, 'probe');
  } finally {
    fs.rmSync(dshRoot, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('cli doctor accepts --profile for DSH host', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-dsh-cli-'));
  try {
    const r = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'cli', 'index.mjs'), 'doctor', '--host', 'dsh', '--profile', 'alpha'],
      { encoding: 'utf8', env: { DSH_HOME: home } }
    );
    assert.equal(r.status, 0, r.stderr);
    const parsed = JSON.parse(r.stdout);
    assert.equal(parsed.hosts[0].profile, 'alpha');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('host adapters expose uniform install/doctor interface and detect unpatched or missing skills', () => {
  assert.equal(resolveSelectedHosts('all').length, 3);
  assert.throws(() => resolveSelectedHosts('unknown'), /Unsupported host/);

  const gemHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-agy-doc-'));
  const emptyGemHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-agy-doc-empty-'));
  try {
    fs.mkdirSync(path.join(gemHome, 'config', 'plugins', 'sdd-forge', '.antigravity-plugin'), { recursive: true });
    fs.writeFileSync(path.join(gemHome, 'config', 'plugins', 'sdd-forge', '.antigravity-plugin', 'plugin.json'), '{}', 'utf8');
    for (const skill of CORE_SKILLS) {
      const dir = path.join(gemHome, 'config', 'skills', skill);
      fs.mkdirSync(dir, { recursive: true });
      const body = skill === 'implement' ? '---\nname: implement\ndisable-model-invocation: true\n---\n' : '---\nname: ok\n---\n';
      fs.writeFileSync(path.join(dir, 'SKILL.md'), body, 'utf8');
    }
    const agyDoc = antigravityAdapter.doctor({ GEMINI_HOME: gemHome });
    assert.equal(agyDoc.pluginInstalled, true);
    assert.equal(agyDoc.autoInvokeHealthy, false);
    assert.equal(agyDoc.skillIssues[0].skill, 'implement');
    assert.equal(agyDoc.skillIssues[0].status, 'unpatched');

    const emptyDoc = antigravityAdapter.doctor({ GEMINI_HOME: emptyGemHome });
    assert.equal(emptyDoc.pluginInstalled, false);
    assert.equal(emptyDoc.autoInvokeHealthy, false);
    assert.deepEqual(
      emptyDoc.skillIssues,
      CORE_SKILLS.map((skill) => ({ skill, status: 'missing' }))
    );

    const dshDoc = dshAdapter.doctor({ DSH_PLUGINS_DIR: gemHome, DSH_HOME: gemHome });
    assert.equal(dshDoc.pluginInstalled, false);
  } finally {
    fs.rmSync(gemHome, { recursive: true, force: true });
    fs.rmSync(emptyGemHome, { recursive: true, force: true });
  }
});

test('cli layer has zero imports from adapters/, antigravity host avoids frontmatter direct import, and runtime drops getSkillCandidateFiles', () => {
  const collectMjsFiles = (dir) => {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...collectMjsFiles(full));
      else if (entry.isFile() && entry.name.endsWith('.mjs')) out.push(full);
    }
    return out;
  };

  const cliFiles = collectMjsFiles(path.join(REPO_ROOT, 'cli'));
  assert.ok(cliFiles.length > 0);
  const adapterImportPatterns = [
    /\b(?:import|export)\b[^;\n]*\bfrom\s*['"][^'"]*adapters\//,
    /\bimport\s*['"][^'"]*adapters\//,
    /\bimport\s*\(\s*['"][^'"]*adapters\//,
  ];
  for (const file of cliFiles) {
    const src = fs.readFileSync(file, 'utf8');
    for (const re of adapterImportPatterns) {
      assert.equal(re.test(src), false, `${path.relative(REPO_ROOT, file)} must not import from adapters/`);
    }
  }

  const agyHostSrc = fs.readFileSync(path.join(REPO_ROOT, 'cli', 'hosts', 'antigravity.mjs'), 'utf8');
  assert.equal(/core\/lib\/frontmatter\.mjs/.test(agyHostSrc), false);
  const geminiHostSrc = fs.readFileSync(path.join(REPO_ROOT, 'cli', 'hosts', 'gemini.mjs'), 'utf8');
  assert.equal(/core\/lib\/frontmatter\.mjs/.test(geminiHostSrc), false);
  assert.equal('getSkillCandidateFiles' in antigravityRuntimeMod, false);
});

// Regression: npm/pnpm install `bin` entries as symlinks (node_modules/.bin/<name>),
// so argv[1] is the link path while import.meta.url is the real path. Comparing them
// with plain path.resolve() returned false and the CLI exited 0 without running.
test('cli runs when invoked through a symlinked bin entry', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-forge-binlink-'));
  try {
    const real = path.join(REPO_ROOT, 'cli', 'index.mjs');
    const link = path.join(tmp, 'sdd-forge');
    fs.symlinkSync(real, link);

    const viaLink = spawnSync(process.execPath, [link, 'install', '--host', 'antigravity', '--dry-run'], {
      encoding: 'utf8',
      env: { ...process.env, SDD_FORGE_NO_UPDATE_CHECK: '1' },
    });
    assert.equal(viaLink.status, 0);
    const parsed = JSON.parse(viaLink.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.results[0].host, 'antigravity');
    assert.equal(parsed.results[0].dryRun, true);
    assert.equal('bundleDir' in parsed.results[0], false);

    const viaReal = spawnSync(process.execPath, [real, 'install', '--host', 'antigravity', '--dry-run'], {
      encoding: 'utf8',
      env: { ...process.env, SDD_FORGE_NO_UPDATE_CHECK: '1' },
    });
    assert.equal(viaReal.status, 0);
    const viaRealParsed = JSON.parse(viaReal.stdout);
    assert.equal(viaRealParsed.ok, true);
    assert.equal(viaRealParsed.results[0].host, parsed.results[0].host);
    assert.equal(viaRealParsed.results[0].dryRun, parsed.results[0].dryRun);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('staging module exposes only copyDir while installDshHost performs private atomic install with rollback and unified runner errors', () => {
  assert.deepEqual(Object.keys(fsAtomicMod), ['atomicReplaceDir', 'atomicWriteFile', 'copyDir', 'safeRemove']);
  assert.equal('atomicInstallDir' in dshMod, false);

  const dshRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-dsh-atomic-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-dsh-atomic-home-'));
  const target = path.join(dshRoot, 'sdd-forge');
  const env = { DSH_PLUGINS_DIR: dshRoot, DSH_HOME: home };
  try {
    // 1. Swap rename failure rolls back previous DSH plugin dir, cleans staging/bak, and skips CLI spawn.
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'marker.txt'), 'v-old', 'utf8');

    let renameCalls = 0;
    let spawnCalled = false;
    assert.throws(
      () =>
        installDshHost(REPO_ROOT, {
          env,
          profile: 'probe',
          renameSync: (src, dest) => {
            renameCalls += 1;
            if (renameCalls === 2) {
              const err = new Error('EBUSY simulated');
              err.code = 'EBUSY';
              throw err;
            }
            return fs.renameSync(src, dest);
          },
          spawn: () => {
            spawnCalled = true;
            return { status: 0, stdout: '', stderr: '' };
          },
        }),
      /EBUSY simulated/
    );
    assert.equal(spawnCalled, false);
    assert.equal(fs.readFileSync(path.join(target, 'marker.txt'), 'utf8'), 'v-old');
    assert.equal(
      fs.readdirSync(dshRoot).some((name) => name.includes('.staging-') || name.includes('.bak-')),
      false
    );

    // 2. Atomic upgrade replaces stale files cleanly and passes unified runner options.
    fs.writeFileSync(path.join(target, 'stale.txt'), 'old', 'utf8');
    const seenCalls = [];
    const okRes = installDshHost(REPO_ROOT, {
      env,
      profile: 'probe',
      spawn: (cmd, args, opts) => {
        seenCalls.push({ cmd, args, opts });
        const profileDir = path.join(home, 'profiles', 'probe');
        fs.mkdirSync(path.join(profileDir, 'node_modules'), { recursive: true });
        fs.writeFileSync(
          path.join(profileDir, 'package.json'),
          JSON.stringify({
            name: 'dsh-profile-probe',
            private: true,
            dependencies: { 'sdd-forge': target },
            dsh: { profile: { bundles: ['sdd-forge'] } },
          }),
          'utf8'
        );
        fs.symlinkSync(target, path.join(profileDir, 'node_modules', 'sdd-forge'), 'dir');
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(okRes.installed, true);
    assert.equal(fs.existsSync(path.join(target, 'stale.txt')), false);
    assert.equal(fs.existsSync(path.join(target, 'adapters', 'dsh', 'index.mjs')), true);
    assert.equal(
      fs.readdirSync(dshRoot).some((name) => name.includes('.staging-') || name.includes('.bak-')),
      false
    );
    assert.equal(seenCalls[0].opts.timeout, 120_000);
    assert.equal(seenCalls[0].opts.windowsHide, true);

    // 3. Unified runner error classification for dsh: ENOENT, ETIMEDOUT, non-zero exit.
    assert.throws(
      () =>
        installDshHost(REPO_ROOT, {
          env,
          profile: 'probe',
          spawn: () => ({
            status: null,
            signal: null,
            error: Object.assign(new Error('spawn dsh ENOENT'), { code: 'ENOENT' }),
            stdout: '',
            stderr: '',
          }),
        }),
      /dsh CLI 无法执行.*ENOENT/
    );

    assert.throws(
      () =>
        installDshHost(REPO_ROOT, {
          env,
          profile: 'probe',
          spawn: () => ({
            status: null,
            signal: 'SIGTERM',
            error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }),
            stdout: '',
            stderr: '',
          }),
        }),
      /dsh plugin add 超时.*timed out/
    );

    assert.throws(
      () =>
        installDshHost(REPO_ROOT, {
          env,
          profile: 'probe',
          spawn: () => ({ status: 1, stdout: '', stderr: 'pnpm install failed' }),
        }),
      /dsh plugin add 失败.*exit 1/
    );

    // 4. finally cleanup failure (rmSync EPERM) never masks primary swap error or rollback error.
    {
      // 4a. Swap fails, rollback succeeds, finally rmSync throws EPERM -> primary error surfaces.
      const cleanRootA = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-dsh-rm-a-'));
      const targetA = path.join(cleanRootA, 'sdd-forge');
      try {
        fs.mkdirSync(targetA, { recursive: true });
        fs.writeFileSync(path.join(targetA, 'marker.txt'), 'v-old', 'utf8');

        let renameCountA = 0;
        let swapFailedA = false;
        let spawnCalledA = false;
        const finallyRmDirsA = [];
        assert.throws(
          () =>
            installDshHost(REPO_ROOT, {
              env: { DSH_PLUGINS_DIR: cleanRootA, DSH_HOME: home },
              profile: 'probe',
              renameSync: (src, dest) => {
                renameCountA += 1;
                if (renameCountA === 2) {
                  swapFailedA = true;
                  const err = new Error('swap EBUSY primary');
                  err.code = 'EBUSY';
                  throw err;
                }
                return fs.renameSync(src, dest);
              },
              rmSync: (dirPath) => {
                if (swapFailedA) finallyRmDirsA.push(dirPath);
                throw Object.assign(new Error('cleanup EPERM'), { code: 'EPERM' });
              },
              spawn: () => {
                spawnCalledA = true;
                return { status: 0, stdout: '', stderr: '' };
              },
            }),
          /swap EBUSY primary/
        );
        assert.equal(spawnCalledA, false);
        assert.equal(fs.readFileSync(path.join(targetA, 'marker.txt'), 'utf8'), 'v-old');
        assert.equal(finallyRmDirsA.some((d) => d.includes('.staging-')), true);
        assert.equal(finallyRmDirsA.some((d) => d.includes('.bak-')), true);
      } finally {
        fs.rmSync(cleanRootA, { recursive: true, force: true });
      }

      // 4b. Swap fails AND rollback fails, finally rmSync throws EPERM -> combined primary+rollback error surfaces and backup is kept.
      const cleanRootB = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-dsh-rm-b-'));
      const targetB = path.join(cleanRootB, 'sdd-forge');
      try {
        fs.mkdirSync(targetB, { recursive: true });
        fs.writeFileSync(path.join(targetB, 'marker.txt'), 'v-old', 'utf8');

        let renameCountB = 0;
        let swapFailedB = false;
        const finallyRmDirsB = [];
        assert.throws(
          () =>
            installDshHost(REPO_ROOT, {
              env: { DSH_PLUGINS_DIR: cleanRootB, DSH_HOME: home },
              profile: 'probe',
              renameSync: (src, dest) => {
                renameCountB += 1;
                if (renameCountB === 2) {
                  swapFailedB = true;
                  throw Object.assign(new Error('swap EBUSY primary'), { code: 'EBUSY' });
                }
                if (renameCountB === 3) {
                  throw Object.assign(new Error('rollback EACCES'), { code: 'EACCES' });
                }
                return fs.renameSync(src, dest);
              },
              rmSync: (dirPath) => {
                if (swapFailedB) finallyRmDirsB.push(dirPath);
                throw Object.assign(new Error('cleanup EPERM'), { code: 'EPERM' });
              },
            }),
          (err) => /swap EBUSY primary/.test(err.message) && /rollback failed: rollback EACCES/.test(err.message)
        );
        assert.equal(finallyRmDirsB.some((d) => d.includes('.staging-')), true);
        assert.equal(finallyRmDirsB.some((d) => d.includes('.bak-')), false);
        const bakDirName = fs.readdirSync(cleanRootB).find((name) => name.includes('.bak-'));
        assert.ok(bakDirName, 'expected backup dir to be preserved when rollback fails');
        assert.equal(fs.readFileSync(path.join(cleanRootB, bakDirName, 'marker.txt'), 'utf8'), 'v-old');
      } finally {
        fs.rmSync(cleanRootB, { recursive: true, force: true });
      }
    }
  } finally {
    fs.rmSync(dshRoot, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

function seedAutoInvokeSkills(gemHome, { unpatched = true } = {}) {
  for (const skill of CORE_SKILLS) {
    const dir = path.join(gemHome, 'config', 'skills', skill);
    fs.mkdirSync(dir, { recursive: true });
    const lines = ['---', `name: ${skill}`];
    if (unpatched) lines.push('disable-model-invocation: true');
    lines.push('---', `# ${skill}`, '');
    fs.writeFileSync(path.join(dir, 'SKILL.md'), lines.join('\n'), 'utf8');
  }
}

test('installAntigravityHost validates before mutating upstream skills, aborts on upstream failures, checks enable status, and restores on failure', () => {
  const gemHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-agy-rb-'));
  const existing = path.join(gemHome, 'config', 'plugins', 'sdd-forge');
  try {
    fs.mkdirSync(path.join(existing, '.antigravity-plugin'), { recursive: true });
    fs.writeFileSync(
      path.join(existing, '.antigravity-plugin', 'plugin.json'),
      JSON.stringify({ version: '0.7.0' }),
      'utf8'
    );

    // 1. Strict validation failure must abort BEFORE invoking npx skills@latest or patching existing skills.
    seedAutoInvokeSkills(gemHome, { unpatched: true });
    const implementSkillPath = path.join(gemHome, 'config', 'skills', 'implement', 'SKILL.md');
    const preExistingSkill = fs.readFileSync(implementSkillPath, 'utf8');
    const validateFailCalls = [];
    assert.throws(
      () =>
        installAntigravityHost(REPO_ROOT, {
          env: { GEMINI_HOME: gemHome },
          spawn: (cmd, args) => {
            validateFailCalls.push({ cmd, args });
            return { status: 1, stdout: '', stderr: 'invalid manifest' };
          },
        }),
      /agy plugin validate --strict failed/
    );
    assert.equal(validateFailCalls.length, 1);
    assert.equal(validateFailCalls[0].args[1], 'validate');
    assert.equal(fs.readFileSync(implementSkillPath, 'utf8'), preExistingSkill);

    // 2. Upstream install failure (non-zero, timeout, or missing skill) aborts BEFORE plugin uninstall.
    const upstreamFailCalls = [];
    assert.throws(
      () =>
        installAntigravityHost(REPO_ROOT, {
          env: { GEMINI_HOME: gemHome },
          spawn: (cmd, args) => {
            upstreamFailCalls.push({ cmd, args });
            if (args.includes('skills@latest')) {
              return { status: 1, stdout: '', stderr: 'upstream registry down' };
            }
            return { status: 0, stdout: '', stderr: '' };
          },
        }),
      /Failed to install upstream skills.*upstream registry down/
    );
    assert.equal(upstreamFailCalls.some((c) => c.args[1] === 'uninstall'), false);

    const upstreamTimeoutCalls = [];
    assert.throws(
      () =>
        installAntigravityHost(REPO_ROOT, {
          env: { GEMINI_HOME: gemHome },
          spawn: (cmd, args) => {
            upstreamTimeoutCalls.push({ cmd, args });
            if (args.includes('skills@latest')) {
              return {
                status: null,
                signal: 'SIGTERM',
                error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }),
                stdout: '',
                stderr: '',
              };
            }
            return { status: 0, stdout: '', stderr: '' };
          },
        }),
      /Failed to install upstream skills.*timed out/
    );
    assert.equal(upstreamTimeoutCalls.some((c) => c.args[1] === 'uninstall'), false);

    // Missing expected skill after npx skills@latest returns 0 aborts before uninstalling plugin.
    fs.rmSync(path.join(gemHome, 'config', 'skills'), { recursive: true, force: true });
    const missingSkillCalls = [];
    assert.throws(
      () =>
        installAntigravityHost(REPO_ROOT, {
          env: { GEMINI_HOME: gemHome },
          spawn: (cmd, args) => {
            missingSkillCalls.push({ cmd, args });
            return { status: 0, stdout: '', stderr: '' };
          },
        }),
      /not found/
    );
    assert.equal(missingSkillCalls.some((c) => c.args[1] === 'uninstall'), false);
    assert.equal(fs.existsSync(path.join(existing, '.antigravity-plugin', 'plugin.json')), true);

    // 3. Install failure after uninstall restores previous plugin from backup via unified runner.
    const calls = [];
    const spawnFailInstall = (cmd, args) => {
      calls.push([cmd, ...args]);
      if (args.includes('skills@latest')) {
        seedAutoInvokeSkills(gemHome, { unpatched: true });
        return { status: 0, stdout: '', stderr: '' };
      }
      if (args[1] === 'install' && !args[2].includes('bak-')) {
        return { status: 1, stdout: '', stderr: 'disk full' };
      }
      return { status: 0, stdout: '', stderr: '' };
    };

    assert.throws(
      () =>
        installAntigravityHost(REPO_ROOT, {
          env: { GEMINI_HOME: gemHome },
          spawn: spawnFailInstall,
        }),
      /previous sdd-forge installation restored/
    );

    const restoreCall = calls.find((c) => c[2] === 'install' && c[3].includes('bak-'));
    assert.ok(restoreCall, 'expected rollback install from backup dir');

    // 4. Enable failure must NOT silently report installed: true.
    assert.throws(
      () =>
        installAntigravityHost(REPO_ROOT, {
          env: { GEMINI_HOME: gemHome },
          spawn: (_cmd, args) => {
            if (args.includes('skills@latest')) {
              seedAutoInvokeSkills(gemHome, { unpatched: true });
            }
            return args[1] === 'enable'
              ? { status: 1, stdout: '', stderr: 'permission denied' }
              : { status: 0, stdout: '', stderr: '' };
          },
        }),
      /agy plugin enable sdd-forge failed/
    );
  } finally {
    fs.rmSync(gemHome, { recursive: true, force: true });
  }
});

test('patchAndVerifySkills is transactional across real and virtual fsImpl handles and auditUpstreamSkills diagnoses issues', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-patch-tx-'));
  try {
    const f1 = path.join(dir, 's1', 'SKILL.md');
    const f2 = path.join(dir, 's2', 'SKILL.md');
    fs.mkdirSync(path.dirname(f1), { recursive: true });
    fs.mkdirSync(path.dirname(f2), { recursive: true });
    const orig1 = '---\nname: s1\ndisable-model-invocation: true\n---\n# S1\n';
    const orig2 = '---\nname: s2\ndisable-model-invocation: true\n---\n# S2\n';
    fs.writeFileSync(f1, orig1, 'utf8');
    fs.writeFileSync(f2, orig2, 'utf8');

    // Case 1: missing third skill aborts in Phase 1 before touching f1/f2.
    assert.throws(
      () =>
        patchAndVerifySkills({
          skillNames: ['s1', 's2', 'missing'],
          getCandidates: (s) => [path.join(dir, s, 'SKILL.md')],
        }),
      /not found/
    );
    assert.equal(fs.readFileSync(f1, 'utf8'), orig1);
    assert.equal(fs.readFileSync(f2, 'utf8'), orig2);

    // Case 2: dryRun reports would-patch without touching disk.
    const dryPlan = patchAndVerifySkills({
      skillNames: ['s1', 's2'],
      getCandidates: (s) => [path.join(dir, s, 'SKILL.md')],
      dryRun: true,
    });
    assert.deepEqual(
      dryPlan.map((r) => r.status),
      ['would-patch', 'would-patch']
    );
    assert.equal(fs.readFileSync(f1, 'utf8'), orig1);

    // Case 3: write failure on s2 rolls back s1 through injected fsImpl.writeFileSync.
    let writeCount = 0;
    const writeLog = [];
    assert.throws(
      () =>
        patchAndVerifySkills({
          skillNames: ['s1', 's2'],
          getCandidates: (s) => [path.join(dir, s, 'SKILL.md')],
          fsImpl: {
            existsSync: fs.existsSync,
            readFileSync: fs.readFileSync,
            writeFileSync: (p, data, enc) => {
              writeCount += 1;
              writeLog.push(p);
              if (writeCount === 2) throw new Error('EACCES simulated');
              return fs.writeFileSync(p, data, enc);
            },
          },
        }),
      /EACCES simulated/
    );
    assert.equal(writeLog.length, 3);
    assert.equal(writeLog[2], f1);
    assert.equal(fs.readFileSync(f1, 'utf8'), orig1);
    assert.equal(fs.readFileSync(f2, 'utf8'), orig2);

    // Case 4: successful patch strips key and second run reports already-clean.
    const patched = patchAndVerifySkills({
      skillNames: ['s1', 's2'],
      getCandidates: (s) => [path.join(dir, s, 'SKILL.md')],
    });
    assert.deepEqual(
      patched.map((r) => r.status),
      ['patched', 'patched']
    );
    assert.equal(hasFrontmatterKey(fs.readFileSync(f1, 'utf8'), 'disable-model-invocation'), false);
    assert.equal(hasFrontmatterKey(fs.readFileSync(f2, 'utf8'), 'disable-model-invocation'), false);
    const cleanAgain = patchAndVerifySkills({
      skillNames: ['s1', 's2'],
      getCandidates: (s) => [path.join(dir, s, 'SKILL.md')],
    });
    assert.deepEqual(
      cleanAgain.map((r) => r.status),
      ['already-clean', 'already-clean']
    );

    // Case 5: pure virtual in-memory fsImpl on non-existent paths proves zero bare fs.*Sync bypass.
    const createVirtualFs = (initialFiles, { failOnWriteCount = 0, ignoreWriteFor = new Set() } = {}) => {
      const files = new Map(Object.entries(initialFiles));
      const writes = [];
      let count = 0;
      return {
        files,
        writes,
        fsImpl: {
          existsSync: (p) => files.has(p),
          readFileSync: (p) => {
            if (!files.has(p)) throw new Error(`ENOENT: ${p}`);
            return files.get(p);
          },
          writeFileSync: (p, data) => {
            count += 1;
            writes.push({ p, data });
            if (failOnWriteCount && count === failOnWriteCount) {
              throw new Error('virtual write error');
            }
            if (!ignoreWriteFor.has(p)) {
              files.set(p, data);
            }
          },
        },
      };
    };

    const vf1 = '/virtual-only/skills/s1/SKILL.md';
    const vf2 = '/virtual-only/skills/s2/SKILL.md';

    // 5a. Virtual happy path succeeds with zero real filesystem entries.
    const vOk = createVirtualFs({ [vf1]: orig1, [vf2]: orig2 });
    const vOkRes = patchAndVerifySkills({
      skillNames: ['s1', 's2'],
      getCandidates: (s) => [`/virtual-only/skills/${s}/SKILL.md`],
      fsImpl: vOk.fsImpl,
    });
    assert.deepEqual(
      vOkRes.map((r) => r.status),
      ['patched', 'patched']
    );
    assert.equal(hasFrontmatterKey(vOk.files.get(vf1), 'disable-model-invocation'), false);
    assert.equal(hasFrontmatterKey(vOk.files.get(vf2), 'disable-model-invocation'), false);

    // 5b. Virtual write failure on 2nd write rolls back vf1 in virtual map.
    const vFailWrite = createVirtualFs({ [vf1]: orig1, [vf2]: orig2 }, { failOnWriteCount: 2 });
    assert.throws(
      () =>
        patchAndVerifySkills({
          skillNames: ['s1', 's2'],
          getCandidates: (s) => [`/virtual-only/skills/${s}/SKILL.md`],
          fsImpl: vFailWrite.fsImpl,
        }),
      /virtual write error/
    );
    assert.equal(vFailWrite.files.get(vf1), orig1);
    assert.equal(vFailWrite.files.get(vf2), orig2);
    assert.equal(vFailWrite.writes[2].p, vf1);
    assert.equal(vFailWrite.writes[2].data, orig1);

    // 5c. Post-write verification failure on vf2 rolls back BOTH vf2 and vf1 in reverse order via fsImpl.
    const vFailVerify = createVirtualFs({ [vf1]: orig1, [vf2]: orig2 }, { ignoreWriteFor: new Set([vf2]) });
    assert.throws(
      () =>
        patchAndVerifySkills({
          skillNames: ['s1', 's2'],
          getCandidates: (s) => [`/virtual-only/skills/${s}/SKILL.md`],
          fsImpl: vFailVerify.fsImpl,
        }),
      /Post-write verification failed/
    );
    assert.equal(vFailVerify.files.get(vf1), orig1);
    assert.equal(vFailVerify.files.get(vf2), orig2);
    assert.deepEqual(
      vFailVerify.writes.slice(2).map((w) => [w.p, w.data]),
      [
        [vf2, orig2],
        [vf1, orig1],
      ]
    );

    // 5d. Partial custom fsImpl missing writeFileSync throws TypeError rather than falling back to real fs.
    assert.throws(
      () =>
        patchAndVerifySkills({
          skillNames: ['s1'],
          getCandidates: () => [vf1],
          fsImpl: { existsSync: () => true, readFileSync: () => orig1 },
        }),
      (err) => err instanceof TypeError && /writeFileSync/.test(err.message)
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // auditUpstreamSkills via isolated GEMINI_HOME and virtual fsImpl.
  const gemHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-audit-'));
  try {
    for (const skill of CORE_SKILLS) {
      const skillDir = path.join(gemHome, 'config', 'skills', skill);
      fs.mkdirSync(skillDir, { recursive: true });
      fs.writeFileSync(path.join(skillDir, 'SKILL.md'), `---\nname: ${skill}\n---\n`, 'utf8');
    }
    assert.deepEqual(auditUpstreamSkills({ env: { GEMINI_HOME: gemHome } }), {
      healthy: true,
      issues: [],
    });

    const implFile = path.join(gemHome, 'config', 'skills', 'implement', 'SKILL.md');
    fs.writeFileSync(implFile, '---\nname: implement\ndisable-model-invocation: true\n---\n', 'utf8');
    fs.rmSync(path.join(gemHome, 'config', 'skills', 'to-spec'), { recursive: true, force: true });
    const unhealthy = auditUpstreamSkills({ env: { GEMINI_HOME: gemHome } });
    assert.equal(unhealthy.healthy, false);
    assert.deepEqual(unhealthy.issues, [
      { skill: 'to-spec', status: 'missing' },
      { skill: 'implement', status: 'unpatched', file: implFile },
    ]);

    const unreadableAudit = auditUpstreamSkills({
      skillNames: ['s1'],
      getCandidates: () => ['/virtual-only/s1/SKILL.md'],
      fsImpl: {
        existsSync: () => true,
        readFileSync: () => {
          throw new Error('EACCES read denied');
        },
      },
    });
    assert.equal(unreadableAudit.healthy, false);
    assert.deepEqual(unreadableAudit.issues, [
      {
        skill: 's1',
        status: 'unreadable',
        file: '/virtual-only/s1/SKILL.md',
        error: 'EACCES read denied',
      },
    ]);
  } finally {
    fs.rmSync(gemHome, { recursive: true, force: true });
  }
});

test('CLI honors --host=antigravity in doctor, supports --help/--version, and rejects unknown flags with exit 2', () => {
  assert.throws(() => parseCliArgs(['install', '--hosst', 'dsh']), CliUsageError);

  const doc = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'cli', 'index.mjs'), 'doctor', '--host=antigravity'],
    { encoding: 'utf8' }
  );
  assert.equal(doc.status, 0, doc.stderr);
  const parsedDoc = JSON.parse(doc.stdout);
  assert.equal(parsedDoc.hosts.length, 1);
  assert.equal(parsedDoc.hosts[0].host, 'antigravity');

  const help = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'cli', 'index.mjs'), 'install', '--help'],
    { encoding: 'utf8' }
  );
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^Usage:/);

  const ver = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'cli', 'index.mjs'), '--version'],
    { encoding: 'utf8' }
  );
  assert.equal(ver.status, 0);
  assert.match(ver.stdout.trim(), /^\d+\.\d+\.\d+$/);

  const bad = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'cli', 'index.mjs'), 'install', '--hosst', 'dsh'],
    { encoding: 'utf8' }
  );
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /Unknown argument "--hosst"/);
});

test('parseCliArgs enforces strict per-command option contracts and rejects cross-command flags with exit 2', () => {
  // Valid per-command combinations and command-scoped opts shapes.
  const initDefault = parseCliArgs(['init']);
  assert.equal(initDefault.cmd, 'init');
  assert.equal(initDefault.opts.dryRun, false);
  assert.equal('withFast' in initDefault.opts, false);
  assert.equal('host' in initDefault.opts, false);
  assert.equal('profile' in initDefault.opts, false);

  const tmpCwd = path.join(os.tmpdir(), 'sdd-cli-cwd-check');
  const initCwd = parseCliArgs(['init', '--cwd', tmpCwd, '--dry-run']);
  assert.equal(initCwd.opts.cwd, path.resolve(tmpCwd));
  assert.equal(initCwd.opts.dryRun, true);
  assert.equal(parseCliArgs(['init', `--cwd=${tmpCwd}`, '--dry-run']).opts.cwd, path.resolve(tmpCwd));
  assert.equal(parseCliArgs(['init', '--help']).opts.help, true);
  assert.equal(parseCliArgs(['init', '-h']).opts.help, true);
  assert.equal(parseCliArgs(['init', '--version']).opts.version, true);
  assert.equal(parseCliArgs(['init', '-v']).opts.version, true);

  const installFull = parseCliArgs([
    'install',
    '--host',
    'all',
    '--profile',
    'web',
    '--with-deep-modules',
    '--with-fast',
    '--init',
    '--cwd',
    tmpCwd,
    '--dry-run',
  ]);
  assert.equal(installFull.cmd, 'install');
  assert.equal(installFull.opts.host, 'all');
  assert.equal(installFull.opts.profile, 'web');
  assert.equal(installFull.opts.withDeepModules, true);
  assert.equal(installFull.opts.withFast, true);
  assert.equal(installFull.opts.init, true);
  assert.equal(installFull.opts.cwd, path.resolve(tmpCwd));
  assert.equal(installFull.opts.dryRun, true);
  assert.equal(parseCliArgs(['install', '--host', 'antigravity']).opts.host, 'antigravity');
  assert.equal(parseCliArgs(['install', '--host', 'dsh']).opts.host, 'dsh');
  assert.equal(parseCliArgs(['install', '--help']).opts.help, true);
  assert.equal(parseCliArgs(['install', '--version']).opts.version, true);

  const doctorOpts = parseCliArgs(['doctor', '--host', 'dsh', '--profile', 'alpha']);
  assert.equal(doctorOpts.cmd, 'doctor');
  assert.equal(doctorOpts.opts.host, 'dsh');
  assert.equal(doctorOpts.opts.profile, 'alpha');
  assert.equal('dryRun' in doctorOpts.opts, false);
  assert.equal('init' in doctorOpts.opts, false);
  assert.equal('withFast' in doctorOpts.opts, false);
  assert.equal('cwd' in doctorOpts.opts, false);
  assert.equal(parseCliArgs(['doctor', '--host=antigravity']).opts.host, 'antigravity');
  assert.equal(parseCliArgs(['doctor', '--profile', 'alpha']).opts.profile, 'alpha');
  assert.equal(parseCliArgs(['doctor', '--help']).opts.help, true);
  assert.equal(parseCliArgs(['doctor', '--version']).opts.version, true);

  // Cross-command illegal flags.
  for (const args of [
    ['init', '--with-fast'],
    ['init', '--host', 'dsh'],
    ['init', '--host=dsh'],
    ['init', '--profile', 'foo'],
    ['init', '--with-deep-modules'],
    ['init', '--init'],
  ]) {
    assert.throws(
      () => parseCliArgs(args),
      (err) => err instanceof CliUsageError && err.exitCode === 2 && /not supported for command "init"/.test(err.message),
      `Expected init to reject ${args.join(' ')}`
    );
  }

  for (const args of [
    ['doctor', '--dry-run'],
    ['doctor', '--init'],
    ['doctor', '--with-fast'],
    ['doctor', '--with-deep-modules'],
    ['doctor', '--cwd', '/tmp'],
  ]) {
    assert.throws(
      () => parseCliArgs(args),
      (err) => err instanceof CliUsageError && err.exitCode === 2 && /not supported for command "doctor"/.test(err.message),
      `Expected doctor to reject ${args.join(' ')}`
    );
  }

  // install --cwd requires --init.
  assert.throws(
    () => parseCliArgs(['install', '--cwd', '/tmp']),
    (err) => err instanceof CliUsageError && err.exitCode === 2 && /requires "--init"/.test(err.message)
  );

  // Invalid host values rejected eagerly at CLI contract seam.
  for (const args of [
    ['install', '--host', 'bogus'],
    ['doctor', '--host', 'bogus'],
  ]) {
    assert.throws(
      () => parseCliArgs(args),
      (err) => err instanceof CliUsageError && err.exitCode === 2 && /Unsupported host/.test(err.message)
    );
  }

  // Truly unknown flags, missing/empty values, and unexpected positionals.
  assert.throws(
    () => parseCliArgs(['install', '--hosst', 'dsh']),
    (err) => err instanceof CliUsageError && /Unknown argument "--hosst"/.test(err.message)
  );
  for (const args of [
    ['init', '--cwd'],
    ['init', '--cwd='],
    ['doctor', '--profile', '--host'],
    ['init', 'extra'],
  ]) {
    assert.throws(() => parseCliArgs(args), CliUsageError, `Expected CliUsageError for ${args.join(' ')}`);
  }

  // Real subprocess exit 2 verification.
  for (const [args, pattern] of [
    [['init', '--with-fast'], /not supported for command "init"/],
    [['init', '--host', 'dsh'], /not supported for command "init"/],
    [['doctor', '--dry-run'], /not supported for command "doctor"/],
    [['doctor', '--init'], /not supported for command "doctor"/],
    [['install', '--cwd', '/tmp'], /requires "--init"/],
  ]) {
    const res = spawnSync(process.execPath, [path.join(REPO_ROOT, 'cli', 'index.mjs'), ...args], {
      encoding: 'utf8',
    });
    assert.equal(res.status, 2, `Expected exit 2 for ${args.join(' ')}, got ${res.status}`);
    assert.match(res.stderr, pattern);
    assert.match(res.stderr, /Usage:/);
  }
});

test('command-runner enforces positive default timeout, resolves Windows shims, and classifies outcomes', () => {
  assert.deepEqual(Object.keys(commandRunnerMod).sort(), [
    'DEFAULT_COMMAND_TIMEOUT_MS',
    'createCommandRunner',
    'execFileAsync',
    'resolvePlatformCommand',
    'runCommand',
  ]);
  assert.equal(DEFAULT_COMMAND_TIMEOUT_MS, 30_000);

  // Timeout protection: omit / 0 / negative / NaN / Infinity always fall back to 30_000ms.
  const recordedOpts = [];
  const spyRunner = createCommandRunner({
    platform: 'linux',
    defaultTimeoutMs: 0,
    spawn: (_cmd, _args, opts) => {
      recordedOpts.push(opts);
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  for (const timeoutMs of [undefined, 0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
    spyRunner('agy', ['status'], timeoutMs === undefined ? {} : { timeoutMs });
  }
  spyRunner('agy', ['plugin', 'install', 'dir'], { timeoutMs: 120_000 });
  assert.deepEqual(
    recordedOpts.map((o) => o.timeout),
    [30_000, 30_000, 30_000, 30_000, 30_000, 120_000]
  );
  assert.equal('cwd' in recordedOpts[0], false);
  assert.equal('env' in recordedOpts[0], false);

  // Direct runCommand also guards invalid timeoutMs and exposes minimal export contract.
  const directOpts = [];
  runCommand('node', ['-v'], {
    timeoutMs: 0,
    platform: 'linux',
    spawn: (_cmd, _args, opts) => {
      directOpts.push(opts);
      return { status: 0, stdout: 'v22.0.0', stderr: '' };
    },
  });
  assert.equal(directOpts[0].timeout, 30_000);
  assert.equal(directOpts[0].windowsHide, true);

  // Input validation & maxBuffer protection on both createCommandRunner and runCommand.
  let guardSpawnCalls = 0;
  const guardedOpts = [];
  const guardedArgs = [];
  const guardedRunner = createCommandRunner({
    platform: 'linux',
    spawn: (_cmd, args, opts) => {
      guardSpawnCalls += 1;
      guardedArgs.push(args);
      guardedOpts.push(opts);
      return { status: 0, stdout: '', stderr: '' };
    },
  });

  for (const badCmd of ['', '   ', null, undefined, 123, {}]) {
    const before = guardSpawnCalls;
    assert.throws(
      () => guardedRunner(badCmd, []),
      (err) => err instanceof TypeError && /command/i.test(err.message)
    );
    assert.throws(
      () =>
        runCommand(badCmd, [], {
          spawn: () => {
            guardSpawnCalls += 1;
            return { status: 0, stdout: '', stderr: '' };
          },
        }),
      (err) => err instanceof TypeError && /command/i.test(err.message)
    );
    assert.equal(guardSpawnCalls, before);
  }

  for (const badArgs of [null, '--help', 123, {}]) {
    const before = guardSpawnCalls;
    assert.throws(
      () => guardedRunner('agy', badArgs),
      (err) => err instanceof TypeError && /args/i.test(err.message)
    );
    assert.throws(
      () =>
        runCommand('agy', badArgs, {
          spawn: () => {
            guardSpawnCalls += 1;
            return { status: 0, stdout: '', stderr: '' };
          },
        }),
      (err) => err instanceof TypeError && /args/i.test(err.message)
    );
    assert.equal(guardSpawnCalls, before);
  }

  const omittedRunnerRes = guardedRunner('agy');
  assert.equal(omittedRunnerRes.ok, true);
  assert.deepEqual(omittedRunnerRes.args, []);
  const omittedDirectRes = runCommand('agy', undefined, {
    platform: 'linux',
    spawn: (_cmd, args, opts) => {
      guardedArgs.push(args);
      guardedOpts.push(opts);
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(omittedDirectRes.ok, true);
  assert.deepEqual(omittedDirectRes.args, []);

  for (const maxBuffer of [undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, '1024']) {
    guardedRunner('agy', ['status'], maxBuffer === undefined ? {} : { maxBuffer });
    runCommand('agy', ['status'], {
      platform: 'linux',
      ...(maxBuffer === undefined ? {} : { maxBuffer }),
      spawn: (_cmd, args, opts) => {
        guardedArgs.push(args);
        guardedOpts.push(opts);
        return { status: 0, stdout: '', stderr: '' };
      },
    });
  }
  guardedRunner('agy', ['status'], { maxBuffer: 4096 });
  runCommand('agy', ['status'], {
    platform: 'linux',
    maxBuffer: 4096,
    spawn: (_cmd, args, opts) => {
      guardedArgs.push(args);
      guardedOpts.push(opts);
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  const defaultMaxBuffer = 10 * 1024 * 1024;
  assert.deepEqual(
    guardedOpts.map((o) => o.maxBuffer),
    [...new Array(14).fill(defaultMaxBuffer), 4096, 4096]
  );

  // Windows shim resolution vs POSIX.
  const winCalls = [];
  const winRunner = createCommandRunner({
    platform: 'win32',
    spawn: (cmd, args, opts) => {
      winCalls.push({ cmd, args, opts });
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  for (const cmd of ['agy', 'dsh', 'npx', 'npm', 'pnpm', 'yarn']) {
    winRunner(cmd, ['--help']);
  }
  winRunner('dsh.cmd', ['status']);
  winRunner('bun', ['--version']);
  winRunner('node', ['--version']);

  assert.deepEqual(
    winCalls.map((c) => [c.cmd, c.opts.shell, c.opts.windowsHide]),
    [
      ['agy.cmd', true, true],
      ['dsh.cmd', true, true],
      ['npx.cmd', true, true],
      ['npm.cmd', true, true],
      ['pnpm.cmd', true, true],
      ['yarn.cmd', true, true],
      ['dsh.cmd', true, true],
      ['bun.exe', false, true],
      ['node', false, true],
    ]
  );

  const posixCalls = [];
  const posixRunner = createCommandRunner({
    platform: 'linux',
    spawn: (cmd, args, opts) => {
      posixCalls.push({ cmd, args, opts });
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  for (const cmd of ['agy', 'dsh', 'npx']) {
    posixRunner(cmd, ['--help']);
  }
  assert.deepEqual(
    posixCalls.map((c) => [c.cmd, c.opts.shell, c.opts.windowsHide]),
    [
      ['agy', false, true],
      ['dsh', false, true],
      ['npx', false, true],
    ]
  );

  // Mocked timeout (killed / ETIMEDOUT), signal, and throwing spawn error classifications.
  const timedOutByKill = runCommand('agy', ['plugin', 'enable'], {
    timeoutMs: 500,
    spawn: () => ({ status: null, signal: 'SIGTERM', killed: true, stdout: '', stderr: 'hanging' }),
  });
  assert.equal(timedOutByKill.ok, false);
  assert.equal(timedOutByKill.kind, 'timeout');
  assert.equal(timedOutByKill.timedOut, true);
  assert.match(timedOutByKill.summary, /timed out after 500ms.*hanging/);

  const timedOutByCode = runCommand('agy', ['plugin', 'enable'], {
    timeoutMs: 250,
    spawn: () => ({
      status: null,
      signal: 'SIGTERM',
      error: Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }),
      stdout: '',
      stderr: '',
    }),
  });
  assert.equal(timedOutByCode.ok, false);
  assert.equal(timedOutByCode.kind, 'timeout');
  assert.equal(timedOutByCode.timedOut, true);
  assert.match(timedOutByCode.summary, /timed out after 250ms/);

  const signaled = runCommand('agy', ['plugin', 'install'], {
    spawn: () => ({ status: null, signal: 'SIGKILL', stdout: '', stderr: 'oom killed' }),
  });
  assert.equal(signaled.ok, false);
  assert.equal(signaled.kind, 'signal');
  assert.equal(signaled.signal, 'SIGKILL');
  assert.match(signaled.summary, /terminated by signal SIGKILL.*oom killed/);

  const spawnThrows = runCommand('agy', ['plugin', 'validate'], {
    spawn: () => {
      const err = new Error('permission denied');
      err.code = 'EACCES';
      throw err;
    },
  });
  assert.equal(spawnThrows.ok, false);
  assert.equal(spawnThrows.kind, 'spawn-error');
  assert.match(spawnThrows.summary, /EACCES: permission denied/);

  // Real subprocess classifications (success, non-zero, ENOENT, timeout).
  const okRes = runCommand(process.execPath, ['-e', "process.stdout.write('ok')"]);
  assert.equal(okRes.ok, true);
  assert.equal(okRes.kind, 'ok');
  assert.equal(okRes.status, 0);
  assert.equal(okRes.stdout, 'ok');
  assert.equal(okRes.summary, '');

  const nonZeroRes = runCommand(process.execPath, ['-e', "process.stderr.write('boom'); process.exit(3)"]);
  assert.equal(nonZeroRes.ok, false);
  assert.equal(nonZeroRes.kind, 'non-zero');
  assert.equal(nonZeroRes.status, 3);
  assert.match(nonZeroRes.summary, /exit 3.*boom/);

  const enoentRes = runCommand('definitely-nonexistent-sdd-forge-bin-xyz-99999', []);
  assert.equal(enoentRes.ok, false);
  assert.equal(enoentRes.kind, 'enoent');
  assert.match(enoentRes.summary, /ENOENT/);

  const timeoutRes = runCommand(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { timeoutMs: 100 });
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.kind, 'timeout');
  assert.equal(timeoutRes.timedOut, true);
  assert.equal(timeoutRes.timeoutMs, 100);
  assert.match(timeoutRes.summary, /timed out after 100ms/);
});

test('installAntigravityHost rolls back on enable failure/timeout, cleans temp dirs, ignores legacy backdoors, and closes install-to-doctor loop', () => {
  const gemHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-agy-enable-rb-'));
  const existing = path.join(gemHome, 'config', 'plugins', 'sdd-forge');
  try {
    fs.mkdirSync(path.join(existing, '.antigravity-plugin'), { recursive: true });
    fs.writeFileSync(
      path.join(existing, '.antigravity-plugin', 'plugin.json'),
      JSON.stringify({ version: '0.7.0' }),
      'utf8'
    );

    // 1. Enable non-zero failure restores previous installation from backup and cleans temp/backup dirs.
    {
      const calls = [];
      const seenTempDirs = new Set();
      let enableCalls = 0;
      let backupPluginSeen = false;
      assert.throws(
        () =>
          installAntigravityHost(REPO_ROOT, {
            env: { GEMINI_HOME: gemHome },
            spawn: (cmd, args, opts) => {
              calls.push({ cmd, args, opts });
              if (args.includes('skills@latest')) {
                seedAutoInvokeSkills(gemHome, { unpatched: true });
              }
              for (const arg of args) {
                if (typeof arg === 'string' && arg.includes('sdd-forge-agy-')) {
                  seenTempDirs.add(arg);
                }
              }
              if (args[1] === 'install' && args[2].includes('sdd-forge-agy-bak-')) {
                backupPluginSeen = fs.existsSync(path.join(args[2], '.antigravity-plugin', 'plugin.json'));
              }
              if (args[1] === 'enable') {
                enableCalls += 1;
                if (enableCalls === 1) {
                  return { status: 1, stdout: '', stderr: 'permission denied' };
                }
              }
              return { status: 0, stdout: '', stderr: '' };
            },
          }),
        (err) =>
          /agy plugin enable sdd-forge failed/.test(err.message) &&
          /previous sdd-forge installation restored/.test(err.message)
      );
      assert.equal(backupPluginSeen, true, 'expected backupDir passed to rollback install to contain plugin.json');
      const enableIdx = calls.findIndex((c) => c.args[1] === 'enable');
      const afterEnable = calls.slice(enableIdx + 1).map((c) => c.args);
      assert.equal(afterEnable[0][1], 'uninstall');
      assert.equal(afterEnable[1][1], 'install');
      assert.match(afterEnable[1][2], /sdd-forge-agy-bak-/);
      assert.deepEqual(afterEnable[2], ['plugin', 'enable', 'sdd-forge']);
      assert.ok(seenTempDirs.size >= 2, 'expected both tmpDir and backupDir to be created');
      for (const dir of seenTempDirs) {
        assert.equal(fs.existsSync(dir), false, `expected temp dir cleaned up: ${dir}`);
      }
    }

    // 2. Enable timeout (ETIMEDOUT) triggers same rollback and temp dir cleanup.
    {
      const seenTempDirs = new Set();
      let enableCalls = 0;
      assert.throws(
        () =>
          installAntigravityHost(REPO_ROOT, {
            env: { GEMINI_HOME: gemHome },
            spawn: (_cmd, args) => {
              if (args.includes('skills@latest')) {
                seedAutoInvokeSkills(gemHome, { unpatched: true });
              }
              for (const arg of args) {
                if (typeof arg === 'string' && arg.includes('sdd-forge-agy-')) {
                  seenTempDirs.add(arg);
                }
              }
              if (args[1] === 'enable') {
                enableCalls += 1;
                if (enableCalls === 1) {
                  return {
                    status: null,
                    signal: 'SIGTERM',
                    error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }),
                    stdout: '',
                    stderr: '',
                  };
                }
              }
              return { status: 0, stdout: '', stderr: '' };
            },
          }),
        (err) =>
          /agy plugin enable sdd-forge failed.*timed out/.test(err.message) &&
          /previous sdd-forge installation restored/.test(err.message)
      );
      for (const dir of seenTempDirs) {
        assert.equal(fs.existsSync(dir), false, `expected temp dir cleaned up after timeout: ${dir}`);
      }
    }

    // 3. Enable failure where rollback install <backupDir> also fails reports both errors and cleans temp dirs.
    {
      const seenTempDirs = new Set();
      assert.throws(
        () =>
          installAntigravityHost(REPO_ROOT, {
            env: { GEMINI_HOME: gemHome },
            spawn: (_cmd, args) => {
              if (args.includes('skills@latest')) {
                seedAutoInvokeSkills(gemHome, { unpatched: true });
              }
              for (const arg of args) {
                if (typeof arg === 'string' && arg.includes('sdd-forge-agy-')) {
                  seenTempDirs.add(arg);
                }
              }
              if (args[1] === 'enable') return { status: 1, stdout: '', stderr: 'enable blocked' };
              if (args[1] === 'install' && args[2].includes('sdd-forge-agy-bak-')) {
                return { status: 1, stdout: '', stderr: 'restore io error' };
              }
              return { status: 0, stdout: '', stderr: '' };
            },
          }),
        (err) =>
          /agy plugin enable sdd-forge failed/.test(err.message) &&
          /rollback restore also failed/.test(err.message)
      );
      for (const dir of seenTempDirs) {
        assert.equal(fs.existsSync(dir), false, `expected temp dir cleaned up on rollback failure: ${dir}`);
      }
    }

    // 4. Enable failure where rollback re-enable fails reports partial restore and cleans temp dirs.
    {
      const seenTempDirs = new Set();
      assert.throws(
        () =>
          installAntigravityHost(REPO_ROOT, {
            env: { GEMINI_HOME: gemHome },
            spawn: (_cmd, args) => {
              if (args.includes('skills@latest')) {
                seedAutoInvokeSkills(gemHome, { unpatched: true });
              }
              for (const arg of args) {
                if (typeof arg === 'string' && arg.includes('sdd-forge-agy-')) {
                  seenTempDirs.add(arg);
                }
              }
              if (args[1] === 'enable') return { status: 1, stdout: '', stderr: 'enable denied' };
              return { status: 0, stdout: '', stderr: '' };
            },
          }),
        (err) =>
          /agy plugin enable sdd-forge failed/.test(err.message) &&
          /failed to re-enable/.test(err.message)
      );
      for (const dir of seenTempDirs) {
        assert.equal(fs.existsSync(dir), false, `expected temp dir cleaned up on re-enable failure: ${dir}`);
      }
    }

    // 5. Fresh install (no existing plugin / no backup) isolates env without mutating process.env.HOME and cleans incomplete install.
    {
      const emptyGemHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-agy-fresh-rb-'));
      const calls = [];
      const seenTempDirs = new Set();
      try {
        assert.throws(
          () =>
            installAntigravityHost(REPO_ROOT, {
              env: { GEMINI_HOME: emptyGemHome },
              spawn: (cmd, args) => {
                calls.push([cmd, ...args]);
                if (args.includes('skills@latest')) {
                  seedAutoInvokeSkills(emptyGemHome, { unpatched: true });
                }
                for (const arg of args) {
                  if (typeof arg === 'string' && arg.includes('sdd-forge-agy-')) {
                    seenTempDirs.add(arg);
                  }
                }
                if (args[1] === 'enable') return { status: 1, stdout: '', stderr: 'enable broken' };
                return { status: 0, stdout: '', stderr: '' };
              },
            }),
          (err) =>
            /agy plugin enable sdd-forge failed/.test(err.message) &&
            /incomplete installation cleaned up/.test(err.message)
        );
        const enableIdx = calls.findIndex((c) => c[2] === 'enable');
        const afterEnable = calls.slice(enableIdx + 1);
        assert.equal(afterEnable.length, 1);
        assert.deepEqual(afterEnable[0].slice(1), ['plugin', 'uninstall', 'sdd-forge']);
        for (const dir of seenTempDirs) {
          assert.equal(fs.existsSync(dir), false);
        }
      } finally {
        fs.rmSync(emptyGemHome, { recursive: true, force: true });
      }
    }

    // 6. Full happy path with withFast=true ignores legacy backdoors, verifies runner options, patches skills, and closes doctor loop.
    {
      const freshGemHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-agy-e2e-'));
      const customEnv = { GEMINI_HOME: freshGemHome };
      const calls = [];
      let legacyCallbackCalled = false;
      try {
        const res = installAntigravityHost(REPO_ROOT, {
          env: customEnv,
          withFast: true,
          skipUpstream: true,
          installUpstream: () => {
            legacyCallbackCalled = true;
          },
          patchSkills: () => {
            legacyCallbackCalled = true;
          },
          spawn: (cmd, args, opts) => {
            calls.push({ cmd, args, opts });
            if (args.includes('skills@latest')) {
              seedAutoInvokeSkills(freshGemHome, { unpatched: true });
            }
            if (args[1] === 'install') {
              fsAtomicMod.copyDir(args[2], path.join(freshGemHome, 'config', 'plugins', 'sdd-forge'));
            }
            return { status: 0, stdout: '', stderr: '' };
          },
        });
        assert.equal(res.installed, true);
        assert.equal(legacyCallbackCalled, false);

        const validateCall = calls.find((c) => c.args[1] === 'validate');
        const upstreamCall = calls.find((c) => c.args.includes('skills@latest'));
        const installCall = calls.find((c) => c.args[1] === 'install');
        const enableCall = calls.find((c) => c.args[1] === 'enable');
        const fastCall = calls.find((c) => c.args.includes('agy-fast'));

        assert.ok(upstreamCall, 'expected npx skills@latest call via unified command runner');
        assert.equal(upstreamCall.opts.env, customEnv);
        assert.equal(upstreamCall.opts.windowsHide, true);
        assert.equal(upstreamCall.opts.timeout, 120_000);
        assert.equal(validateCall.opts.windowsHide, true);
        assert.equal(validateCall.opts.timeout, 30_000);
        assert.equal(installCall.opts.windowsHide, true);
        assert.equal(installCall.opts.timeout, 120_000);
        assert.equal(enableCall.opts.windowsHide, true);
        assert.equal(enableCall.opts.timeout, 30_000);
        assert.equal(fastCall.opts.windowsHide, true);
        assert.equal(fastCall.opts.timeout, 120_000);

        assert.deepEqual(
          calls.map((c) => (c.args.includes('skills@latest') ? 'skills' : c.args.includes('agy-fast') ? 'agy-fast' : c.args[1])),
          ['validate', 'skills', 'uninstall', 'install', 'enable', 'agy-fast']
        );

        for (const skill of AUTO_INVOKE_SKILLS) {
          const skillPath = path.join(freshGemHome, 'config', 'skills', skill, 'SKILL.md');
          assert.equal(hasFrontmatterKey(fs.readFileSync(skillPath, 'utf8'), 'disable-model-invocation'), false);
        }

        const doctorRes = antigravityAdapter.doctor({ GEMINI_HOME: freshGemHome });
        assert.equal(doctorRes.pluginInstalled, true);
        assert.equal(doctorRes.autoInvokeHealthy, true);
        assert.deepEqual(doctorRes.skillIssues, []);
      } finally {
        fs.rmSync(freshGemHome, { recursive: true, force: true });
      }
    }
  } finally {
    fs.rmSync(gemHome, { recursive: true, force: true });
  }
});

test('geminiAdapter installs sdd-forge + all 12 upstream CORE_SKILLS atomically and doctor verifies health', () => {
  const skillsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-gemini-skills-'));
  const fakeUpstream = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-gemini-upstream-'));
  try {
    const env = { GEMINI_SKILLS_DIR: skillsRoot };

    // Build a deterministic offline fixture of mattpocock/skills layout
    for (const skill of CORE_SKILLS) {
      const cat = skill === 'writing-for-agents' ? 'productivity' : 'engineering';
      const dir = path.join(fakeUpstream, 'skills', cat, skill);
      fs.mkdirSync(path.join(dir, 'agents'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'agents', 'openai.yaml'), 'name: ignored\n', 'utf8');
      const extraFrontmatter = skill === 'implement' ? 'disable-model-invocation: true\n' : '';
      fs.writeFileSync(
        path.join(dir, 'SKILL.md'),
        `---\nname: ${skill}\ndescription: test ${skill}\n${extraFrontmatter}---\n# ${skill}\n`,
        'utf8'
      );
    }
    const grillingDir = path.join(fakeUpstream, 'skills', 'productivity', 'grilling');
    fs.mkdirSync(grillingDir, { recursive: true });
    fs.writeFileSync(path.join(grillingDir, 'SKILL.md'), '---\nname: grilling\n---\n# Grilling\n', 'utf8');

    const dry = installGeminiHost(REPO_ROOT, { dryRun: true, env });
    assert.equal(dry.host, 'gemini');
    assert.equal(dry.dryRun, true);
    assert.deepEqual(dry.upstreamSkills, [...CORE_SKILLS]);
    assert.equal(fs.existsSync(dry.targetDir), false);

    const beforeDoc = doctorGeminiHost(env);
    assert.equal(beforeDoc.skillInstalled, false);
    assert.equal(beforeDoc.upstreamSkillsInstalled, false);
    assert.equal(beforeDoc.healthy, false);
    assert.equal(beforeDoc.upstreamSkillIssues.length, CORE_SKILLS.length);

    const res = geminiAdapter.install(REPO_ROOT, { env, upstreamSourceDir: fakeUpstream });
    assert.equal(res.host, 'gemini');
    assert.equal(res.installed, true);
    assert.equal(res.skillName, 'sdd-forge');
    assert.deepEqual(res.upstreamSkills, [...CORE_SKILLS]);

    // Verify self-contained grill-with-docs bundling and agents/openai.yaml exclusion
    assert.equal(fs.existsSync(path.join(skillsRoot, 'grill-with-docs', 'references', 'grilling.md')), true);
    assert.equal(fs.existsSync(path.join(skillsRoot, 'grill-with-docs', 'references', 'domain-modeling.md')), true);
    assert.equal(fs.existsSync(path.join(skillsRoot, 'implement', 'agents')), false);

    const healthyDoc = geminiAdapter.doctor(env);
    assert.equal(healthyDoc.skillInstalled, true);
    assert.equal(healthyDoc.upstreamSkillsInstalled, true);
    assert.equal(healthyDoc.healthy, true);
    assert.deepEqual(healthyDoc.missingFiles, []);
    assert.deepEqual(healthyDoc.disallowedMjsFiles, []);
    assert.deepEqual(healthyDoc.upstreamSkillIssues, []);

    const runScope = spawnSync(
      process.execPath,
      [path.join(res.targetDir, 'scripts', 'review-scope.js'), '--cwd', REPO_ROOT],
      { encoding: 'utf8' }
    );
    assert.equal(runScope.status, 0, runScope.stderr);
    const scopeOut = JSON.parse(runScope.stdout);
    assert.equal(typeof scopeOut.complexity, 'number');
    assert.ok(['single-axis', 'dual-axis', 'dual-axis-high-risk'].includes(scopeOut.route));

    const cliDoc = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'cli', 'index.mjs'), 'doctor', '--host', 'gemini'],
      { encoding: 'utf8', env: { ...process.env, GEMINI_SKILLS_DIR: skillsRoot } }
    );
    assert.equal(cliDoc.status, 0, cliDoc.stderr);
    const parsedDoc = JSON.parse(cliDoc.stdout);
    assert.equal(parsedDoc.hosts.length, 1);
    assert.equal(parsedDoc.hosts[0].host, 'gemini');
    assert.equal(parsedDoc.hosts[0].healthy, true);

    // Detect unpatched AUTO_INVOKE_SKILLS and leaked .mjs
    fs.writeFileSync(
      path.join(skillsRoot, 'implement', 'SKILL.md'),
      '---\nname: implement\ndisable-model-invocation: true\n---\n',
      'utf8'
    );
    fs.writeFileSync(path.join(res.targetDir, 'scripts', 'leak.mjs'), 'export {};\n', 'utf8');
    const brokenDoc = doctorGeminiHost(env);
    assert.equal(brokenDoc.skillInstalled, false);
    assert.equal(brokenDoc.upstreamSkillsInstalled, false);
    assert.equal(brokenDoc.healthy, false);
    assert.deepEqual(brokenDoc.disallowedMjsFiles, ['scripts/leak.mjs']);
    assert.equal(brokenDoc.upstreamSkillIssues.length, 1);
    assert.equal(brokenDoc.upstreamSkillIssues[0].skill, 'implement');
    assert.equal(brokenDoc.upstreamSkillIssues[0].status, 'unpatched');

    // Phase-1 pre-validation: missing upstream skill aborts before mutating any destination dir
    const partialRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-gemini-partial-'));
    const partialUpstream = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-gemini-partial-up-'));
    try {
      const onlyOne = path.join(partialUpstream, 'skills', 'engineering', CORE_SKILLS[0]);
      fs.mkdirSync(onlyOne, { recursive: true });
      fs.writeFileSync(path.join(onlyOne, 'SKILL.md'), '---\nname: x\n---\n', 'utf8');
      assert.throws(
        () => installUpstreamSkillsFromGit(partialRoot, { upstreamSourceDir: partialUpstream }),
        /Upstream skill\(s\) not found/
      );
      assert.deepEqual(fs.readdirSync(partialRoot), []);
    } finally {
      fs.rmSync(partialRoot, { recursive: true, force: true });
      fs.rmSync(partialUpstream, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(skillsRoot, { recursive: true, force: true });
    fs.rmSync(fakeUpstream, { recursive: true, force: true });
  }
});

test('installUpstreamSkillsFromGit pins fetch to UPSTREAM_REF by default and honors --upstream-ref override', () => {
  const parsedDefault = parseCliArgs(['install', '--host', 'gemini']);
  assert.equal(parsedDefault.opts.upstreamRef, undefined);
  const parsedCustom = parseCliArgs(['install', '--host', 'gemini', '--upstream-ref', 'main']);
  assert.equal(parsedCustom.opts.upstreamRef, 'main');
  assert.throws(() => parseCliArgs(['install', '--upstream-ref', '--dry-run']), CliUsageError);
  assert.throws(() => parseCliArgs(['install', '--upstream-ref=']), /Missing value for --upstream-ref/);

  const skillsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-pin-ref-'));
  try {
    const calls = [];
    const fakeSpawn = (cmd, args) => {
      calls.push({ cmd, args });
      if (args[2] === 'checkout') {
        const repoDir = args[1];
        for (const skill of CORE_SKILLS) {
          const dir = path.join(repoDir, 'skills', 'engineering', skill);
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${skill}\n---\n`, 'utf8');
        }
      }
      return { status: 0, stdout: '', stderr: '' };
    };

    installUpstreamSkillsFromGit(skillsRoot, { spawn: fakeSpawn });
    assert.equal(calls.length, 4);
    assert.equal(calls[0].cmd, 'git');
    assert.deepEqual(calls[0].args.slice(0, 2), ['init', '-q']);
    assert.deepEqual(calls[2].args.slice(2), ['fetch', '--depth', '1', 'origin', UPSTREAM_REF]);
    assert.deepEqual(calls[3].args.slice(2), ['checkout', '--quiet', 'FETCH_HEAD']);

    const overrideCalls = [];
    installUpstreamSkillsFromGit(skillsRoot, {
      upstreamRef: 'main',
      spawn: (cmd, args) => {
        overrideCalls.push({ cmd, args });
        if (args[2] === 'checkout') {
          const repoDir = args[1];
          for (const skill of CORE_SKILLS) {
            const dir = path.join(repoDir, 'skills', 'engineering', skill);
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${skill}\n---\n`, 'utf8');
          }
        }
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    assert.deepEqual(overrideCalls[2].args.slice(2), ['fetch', '--depth', '1', 'origin', 'main']);

    assert.throws(
      () =>
        installUpstreamSkillsFromGit(skillsRoot, {
          upstreamRef: 'nonexistent-ref',
          spawn: (cmd, args) =>
            args[2] === 'fetch'
              ? { status: 128, stdout: '', stderr: 'fatal: could not find ref' }
              : { status: 0, stdout: '', stderr: '' },
        }),
      /Failed to fetch upstream skills from mattpocock\/skills@nonexistent-ref/
    );
  } finally {
    fs.rmSync(skillsRoot, { recursive: true, force: true });
  }
});
