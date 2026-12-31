import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { antigravityAdapter } from '../cli/hosts/antigravity.mjs';
import { AUTO_INVOKE_SKILLS, CORE_SKILLS } from '../core/contract.mjs';
import { hasFrontmatterKey } from '../core/lib/frontmatter.mjs';
import * as fsAtomicMod from '../core/lib/fs-atomic.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('antigravityAdapter.install assembles a self-contained plugin bundle with valid hooks.json before strict validation', () => {
  let inspected = false;
  assert.throws(
    () =>
      antigravityAdapter.install(REPO_ROOT, {
        spawn: (cmd, args) => {
          assert.match(cmd, /^agy(\.cmd)?$/i);
          assert.deepEqual(args.slice(0, 3), ['plugin', 'validate', '--strict']);
          const out = args[3];
          assert.equal(fs.existsSync(path.join(out, '.antigravity-plugin', 'plugin.json')), true);
          assert.equal(fs.existsSync(path.join(out, 'hooks.json')), true);
          assert.equal(fs.existsSync(path.join(out, 'core', 'stop-gate.mjs')), true);
          assert.equal(fs.existsSync(path.join(out, 'rules', 'AGENTS.md')), true);
          assert.equal(fs.existsSync(path.join(out, 'adapters', 'dsh')), false);
          inspected = true;
          return { status: 1, stdout: '', stderr: 'stop-after-bundle-inspection' };
        },
      }),
    /stop-after-bundle-inspection/
  );
  assert.equal(inspected, true);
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
        antigravityAdapter.install(REPO_ROOT, {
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
        antigravityAdapter.install(REPO_ROOT, {
          strictUpstream: true,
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
        antigravityAdapter.install(REPO_ROOT, {
          strictUpstream: true,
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
        antigravityAdapter.install(REPO_ROOT, {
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
        antigravityAdapter.install(REPO_ROOT, {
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
        antigravityAdapter.install(REPO_ROOT, {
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
          antigravityAdapter.install(REPO_ROOT, {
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
          antigravityAdapter.install(REPO_ROOT, {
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
          antigravityAdapter.install(REPO_ROOT, {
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
          antigravityAdapter.install(REPO_ROOT, {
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
            antigravityAdapter.install(REPO_ROOT, {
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
        const res = antigravityAdapter.install(REPO_ROOT, {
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

        for (const skill of CORE_SKILLS.filter((s) => AUTO_INVOKE_SKILLS.includes(s))) {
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
