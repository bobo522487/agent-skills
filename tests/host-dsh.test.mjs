import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as dshMod from '../cli/hosts/dsh.mjs';
import { dshAdapter } from '../cli/hosts/dsh.mjs';
import * as fsAtomicMod from '../core/lib/fs-atomic.mjs';
import { createCommandRunner } from '../core/lib/process-runner.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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
    const res = dshAdapter.install(REPO_ROOT, { env, profile: 'probe', spawn });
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
      [path.join(REPO_ROOT, 'cli', 'index.mjs'), 'doctor', '--host', 'dsh', '--profile', 'alpha', '--json'],
      { encoding: 'utf8', env: { DSH_HOME: home } }
    );
    assert.equal(r.status, 0, r.stderr);
    const parsed = JSON.parse(r.stdout);
    assert.equal(parsed.hosts[0].profile, 'alpha');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('staging module exposes only copyDir while installDshHost performs private atomic install with rollback and unified runner errors', () => {
  assert.deepEqual(Object.keys(fsAtomicMod).sort(), [
    'atomicReplaceDir',
    'atomicWriteFile',
    'copyDir',
    'resolveHostHome',
    'safeRemove',
  ]);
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
        dshAdapter.install(REPO_ROOT, {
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
    const okRes = dshAdapter.install(REPO_ROOT, {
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
        dshAdapter.install(REPO_ROOT, {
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
        dshAdapter.install(REPO_ROOT, {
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
        dshAdapter.install(REPO_ROOT, {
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
            dshAdapter.install(REPO_ROOT, {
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
            dshAdapter.install(REPO_ROOT, {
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
