import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { antigravityAdapter, assembleAntigravityBundle, installAntigravityHost } from '../cli/hosts/antigravity.mjs';
import { dshAdapter, installDshHost } from '../cli/hosts/dsh.mjs';
import { CliUsageError, parseCliArgs, resolveSelectedHosts, scaffoldWorkspace } from '../cli/index.mjs';
import { atomicInstallDir } from '../cli/lib/staging.mjs';
import { AUTO_INVOKE_SKILLS, patchAndVerifySkills, patchSkillFile } from '../cli/upstream-skills.mjs';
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

test('patchSkillFile & patchAndVerifySkills strip disable-model-invocation and fail loudly if missing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-cli-patch-'));
  try {
    const file = path.join(dir, 'SKILL.md');
    fs.writeFileSync(
      file,
      '---\nname: implement\ndisable-model-invocation: true\n---\n# Impl\n',
      'utf8'
    );
    const res = patchSkillFile(file);
    assert.equal(res.status, 'patched');
    const updated = fs.readFileSync(file, 'utf8');
    assert.equal(hasFrontmatterKey(updated, 'disable-model-invocation'), false);

    assert.throws(
      () => patchAndVerifySkills(['missing-skill'], () => [path.join(dir, 'nope', 'SKILL.md')]),
      /not found/
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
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

test('host adapters expose uniform install/doctor interface and detect unpatched skills', () => {
  assert.equal(resolveSelectedHosts('all').length, 2);
  assert.throws(() => resolveSelectedHosts('unknown'), /Unsupported host/);

  const gemHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-agy-doc-'));
  try {
    fs.mkdirSync(path.join(gemHome, 'config', 'plugins', 'sdd-forge', '.antigravity-plugin'), { recursive: true });
    fs.writeFileSync(path.join(gemHome, 'config', 'plugins', 'sdd-forge', '.antigravity-plugin', 'plugin.json'), '{}', 'utf8');
    for (const skill of AUTO_INVOKE_SKILLS) {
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

    const dshDoc = dshAdapter.doctor({ DSH_PLUGINS_DIR: gemHome, DSH_HOME: gemHome });
    assert.equal(dshDoc.pluginInstalled, false);
  } finally {
    fs.rmSync(gemHome, { recursive: true, force: true });
  }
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

test('atomicInstallDir rolls back previous installation when swap rename fails', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-stage-rb-'));
  const target = path.join(root, 'sdd-forge');
  try {
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'marker.txt'), 'v-old', 'utf8');

    let calls = 0;
    const failingRename = (src, dest) => {
      calls += 1;
      if (calls === 2) {
        const err = new Error('EBUSY simulated');
        err.code = 'EBUSY';
        throw err;
      }
      return fs.renameSync(src, dest);
    };

    assert.throws(
      () =>
        atomicInstallDir(
          target,
          (tmpDir) => {
            fs.mkdirSync(tmpDir, { recursive: true });
            fs.writeFileSync(path.join(tmpDir, 'marker.txt'), 'v-new', 'utf8');
          },
          { renameSync: failingRename }
        ),
      /EBUSY simulated/
    );

    assert.equal(fs.readFileSync(path.join(target, 'marker.txt'), 'utf8'), 'v-old');
    assert.equal(
      fs.readdirSync(root).some((name) => name.includes('.staging-') || name.includes('.bak-')),
      false
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('installAntigravityHost validates before mutating upstream skills, checks enable status, and restores on failure', () => {
  const gemHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-agy-rb-'));
  const existing = path.join(gemHome, 'config', 'plugins', 'sdd-forge');
  try {
    fs.mkdirSync(path.join(existing, '.antigravity-plugin'), { recursive: true });
    fs.writeFileSync(
      path.join(existing, '.antigravity-plugin', 'plugin.json'),
      JSON.stringify({ version: '0.7.0' }),
      'utf8'
    );

    // 1. Strict validation failure must abort BEFORE touching upstream skills.
    let upstreamCalled = false;
    assert.throws(
      () =>
        installAntigravityHost(REPO_ROOT, {
          env: { GEMINI_HOME: gemHome },
          spawn: () => ({ status: 1, stdout: '', stderr: 'invalid manifest' }),
          installUpstream: () => {
            upstreamCalled = true;
          },
          patchSkills: () => {
            upstreamCalled = true;
          },
        }),
      /agy plugin validate --strict failed/
    );
    assert.equal(upstreamCalled, false);

    // 2. Install failure after uninstall restores previous plugin from backup.
    const calls = [];
    const spawnFailInstall = (cmd, args) => {
      calls.push([cmd, ...args]);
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
          skipUpstream: true,
        }),
      /previous sdd-forge installation restored/
    );

    const restoreCall = calls.find((c) => c[2] === 'install' && c[3].includes('bak-'));
    assert.ok(restoreCall, 'expected rollback install from backup dir');

    // 3. Enable failure must NOT silently report installed: true.
    assert.throws(
      () =>
        installAntigravityHost(REPO_ROOT, {
          env: { GEMINI_HOME: gemHome },
          spawn: (_cmd, args) =>
            args[1] === 'enable'
              ? { status: 1, stdout: '', stderr: 'permission denied' }
              : { status: 0, stdout: '', stderr: '' },
          skipUpstream: true,
        }),
      /agy plugin enable sdd-forge failed/
    );
  } finally {
    fs.rmSync(gemHome, { recursive: true, force: true });
  }
});

test('patchAndVerifySkills is transactional and rolls back earlier files on mid-batch failure', () => {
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
        patchAndVerifySkills(['s1', 's2', 'missing'], (s) => [path.join(dir, s, 'SKILL.md')]),
      /not found/
    );
    assert.equal(fs.readFileSync(f1, 'utf8'), orig1);
    assert.equal(fs.readFileSync(f2, 'utf8'), orig2);

    // Case 2: write failure on s2 rolls back s1 to its original content.
    let writeCount = 0;
    assert.throws(
      () =>
        patchAndVerifySkills(['s1', 's2'], (s) => [path.join(dir, s, 'SKILL.md')], {
          writeFileSync: (p, data, enc) => {
            writeCount += 1;
            if (writeCount === 2) throw new Error('EACCES simulated');
            return fs.writeFileSync(p, data, enc);
          },
        }),
      /EACCES simulated/
    );
    assert.equal(fs.readFileSync(f1, 'utf8'), orig1);
    assert.equal(fs.readFileSync(f2, 'utf8'), orig2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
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
