import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as envProbeMod from '../cli/hosts/env-probe.mjs';
import { antigravityAdapter } from '../cli/hosts/antigravity.mjs';
import { dshAdapter } from '../cli/hosts/dsh.mjs';
import { geminiAdapter } from '../cli/hosts/gemini.mjs';
import * as hostRegistryMod from '../cli/hosts/index.mjs';
const {
  claude: claudeAdapter,
  codex: codexAdapter,
  workbuddy: workbuddyAdapter,
  codebuddy: codebuddyAdapter,
  cursor: cursorAdapter,
} = hostRegistryMod.HOST_ADAPTERS;
import * as skillHostMod from '../cli/hosts/skill-host.mjs';
import { CliUsageError, detectAvailableHosts, parseCliArgs } from '../cli/index.mjs';
import { auditUpstreamSkills } from '../cli/upstream-skills.mjs';
import { AUTO_INVOKE_SKILLS, CORE_SKILLS } from '../core/contract.mjs';
import { hasFrontmatterKey } from '../core/lib/frontmatter.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { hasCommandOnPath } = envProbeMod;

test('hasCommandOnPath exposes 1-export seam and detects POSIX and Windows executables without spawning', () => {
  assert.deepEqual(Object.keys(envProbeMod), ['hasCommandOnPath']);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-env-probe-'));
  try {
    const posixBin = path.join(tmp, 'posix-bin');
    const winBin = path.join(tmp, 'win-bin');
    fs.mkdirSync(posixBin, { recursive: true });
    fs.mkdirSync(winBin, { recursive: true });

    const agyPosix = path.join(posixBin, 'agy');
    fs.writeFileSync(agyPosix, '#!/bin/sh\n', { mode: 0o755 });
    const agyWin = path.join(winBin, 'agy.cmd');
    fs.writeFileSync(agyWin, '@echo off\r\n', 'utf8');

    // Native platform check works on both POSIX and Windows (avoids splitting Windows drive letters on ':').
    assert.equal(hasCommandOnPath('agy', { PATH: posixBin }, process.platform), true);
    assert.equal(hasCommandOnPath('dsh', { PATH: posixBin }, process.platform), false);
    assert.equal(hasCommandOnPath('agy', { PATH: '' }, process.platform), false);
    if (process.platform !== 'win32') {
      assert.equal(hasCommandOnPath('agy', { PATH: `${tmp}:${posixBin}` }, 'linux'), true);
    }

    assert.equal(hasCommandOnPath('agy', { Path: winBin, PATHEXT: '.EXE;.CMD' }, 'win32'), true);
    assert.equal(hasCommandOnPath('gemini', { Path: winBin, PATHEXT: '.EXE;.CMD' }, 'win32'), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('detectAvailableHosts isolates env, detects configured hosts, and powers zero-arg CLI install', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-detect-'));
  try {
    // Completely empty env detects zero hosts.
    assert.deepEqual(detectAvailableHosts({}), []);

    // Gemini skills dir detection.
    const gemSkills = path.join(tmp, 'gem-skills');
    fs.mkdirSync(gemSkills, { recursive: true });
    const gemDetected = detectAvailableHosts({ GEMINI_SKILLS_DIR: gemSkills });
    assert.deepEqual(
      gemDetected.map((d) => [d.adapter.name, d.probe.reason]),
      [['gemini', 'env-configured']]
    );

    // Multi-host detection (Antigravity config dir + DSH home + Gemini skills dir).
    const fakeHome = path.join(tmp, 'home');
    fs.mkdirSync(path.join(fakeHome, '.gemini', 'config', 'plugins'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.gemini', 'skills'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.dsh'), { recursive: true });
    const multi = detectAvailableHosts({ HOME: fakeHome, USERPROFILE: fakeHome });
    assert.deepEqual(
      multi.map((d) => d.adapter.name),
      ['antigravity', 'dsh', 'gemini']
    );

    // Subprocess zero-arg `sdd-forge install --dry-run` auto-detects gemini only.
    const autoDry = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'cli', 'index.mjs'), 'install', '--dry-run', '--json'],
      {
        encoding: 'utf8',
        env: {
          PATH: '',
          HOME: path.join(tmp, 'empty-home'),
          USERPROFILE: path.join(tmp, 'empty-home'),
          GEMINI_SKILLS_DIR: gemSkills,
        },
      }
    );
    assert.equal(autoDry.status, 0, autoDry.stderr);
    const parsedAuto = JSON.parse(autoDry.stdout);
    assert.equal(parsedAuto.ok, true);
    assert.deepEqual(parsedAuto.detectedHosts, ['gemini']);
    assert.equal(parsedAuto.results.length, 1);
    assert.equal(parsedAuto.results[0].host, 'gemini');
    assert.equal(parsedAuto.results[0].dryRun, true);

    // Subprocess zero-arg `sdd-forge install --dry-run` with zero hosts exits 2 with usage guidance.
    const noneDetected = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'cli', 'index.mjs'), 'install', '--dry-run'],
      {
        encoding: 'utf8',
        env: {
          PATH: '',
          HOME: path.join(tmp, 'empty-home'),
          USERPROFILE: path.join(tmp, 'empty-home'),
        },
      }
    );
    assert.equal(noneDetected.status, 2);
    assert.match(noneDetected.stderr, /No supported host auto-detected/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('uninstall works across all 3 host adapters and CLI enforces strict uninstall/doctor --fix option contracts', () => {
  // Option contract checks.
  const uninstallParsed = parseCliArgs(['uninstall', '--host', 'gemini', '--dry-run']);
  assert.equal(uninstallParsed.cmd, 'uninstall');
  assert.equal(uninstallParsed.opts.host, 'gemini');
  assert.equal(uninstallParsed.opts.dryRun, true);

  assert.equal(parseCliArgs(['doctor', '--fix']).opts.fix, true);
  assert.equal(parseCliArgs(['doctor']).opts.fix, false);
  for (const args of [
    ['init', '--fix'],
    ['install', '--fix'],
    ['uninstall', '--fix'],
    ['uninstall', '--with-fast'],
    ['uninstall', '--host', 'bogus'],
  ]) {
    assert.throws(() => parseCliArgs(args), CliUsageError, `Expected CliUsageError for ${args.join(' ')}`);
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-uninstall-'));
  try {
    // 1. Gemini install (skipUpstream) -> dry-run uninstall -> real uninstall -> idempotent 2nd uninstall.
    const gemSkills = path.join(tmp, 'gemini-skills');
    geminiAdapter.install(REPO_ROOT, { env: { GEMINI_SKILLS_DIR: gemSkills }, skipUpstream: true });
    assert.equal(fs.existsSync(path.join(gemSkills, 'sdd', 'SKILL.md')), true);

    const gemDry = geminiAdapter.uninstall({ env: { GEMINI_SKILLS_DIR: gemSkills }, dryRun: true });
    assert.equal(gemDry.dryRun, true);
    assert.equal(gemDry.wasInstalled, true);
    assert.equal(fs.existsSync(path.join(gemSkills, 'sdd')), true);

    const gemRemoved = geminiAdapter.uninstall({ env: { GEMINI_SKILLS_DIR: gemSkills } });
    assert.equal(gemRemoved.uninstalled, true);
    assert.equal(gemRemoved.wasInstalled, true);
    assert.equal(fs.existsSync(path.join(gemSkills, 'sdd')), false);

    const gemIdempotent = geminiAdapter.uninstall({ env: { GEMINI_SKILLS_DIR: gemSkills } });
    assert.equal(gemIdempotent.uninstalled, true);
    assert.equal(gemIdempotent.wasInstalled, false);

    // 2. Antigravity uninstall: idempotent when absent, invokes `agy plugin uninstall` when present.
    const agyHome = path.join(tmp, 'agy-home');
    const agyNoop = antigravityAdapter.uninstall({ env: { GEMINI_HOME: agyHome } });
    assert.equal(agyNoop.wasInstalled, false);
    assert.equal(agyNoop.uninstalled, true);

    const pluginDir = path.join(agyHome, 'config', 'plugins', 'sdd-forge');
    fs.mkdirSync(path.join(pluginDir, '.antigravity-plugin'), { recursive: true });
    fs.writeFileSync(path.join(pluginDir, '.antigravity-plugin', 'plugin.json'), '{}', 'utf8');
    const agyCalls = [];
    const agyRes = antigravityAdapter.uninstall({
      env: { GEMINI_HOME: agyHome },
      spawn: (cmd, args) => {
        agyCalls.push({ cmd, args });
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(agyRes.wasInstalled, true);
    assert.equal(agyRes.uninstalled, true);
    assert.equal(agyCalls.length, 1);
    assert.match(agyCalls[0].cmd, /^agy(\.cmd)?$/i);
    assert.deepEqual(agyCalls[0].args, ['plugin', 'uninstall', 'sdd-forge']);

    // 3. DSH uninstall: removes registered profile entry via `dsh plugin remove` and deletes bundle dir.
    const dshHome = path.join(tmp, 'dsh-home');
    const dshPlugins = path.join(dshHome, 'plugins');
    const dshTarget = path.join(dshPlugins, 'sdd-forge');
    const profileDir = path.join(dshHome, 'profiles', 'web');
    fs.mkdirSync(dshTarget, { recursive: true });
    fs.mkdirSync(path.join(profileDir, 'node_modules'), { recursive: true });
    fs.symlinkSync(dshTarget, path.join(profileDir, 'node_modules', 'sdd-forge'), 'junction');
    fs.writeFileSync(
      path.join(profileDir, 'package.json'),
      JSON.stringify({
        dependencies: { 'sdd-forge': `link:${dshTarget}` },
        dsh: { profile: { bundles: ['sdd-forge'] } },
      }),
      'utf8'
    );
    const dshCalls = [];
    const dshRes = dshAdapter.uninstall({
      env: { DSH_HOME: dshHome, DSH_PLUGINS_DIR: dshPlugins },
      profile: 'web',
      spawn: (cmd, args) => {
        dshCalls.push({ cmd, args });
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(dshRes.wasInstalled, true);
    assert.equal(dshRes.uninstalled, true);
    assert.equal(fs.existsSync(dshTarget), false);
    assert.equal(dshCalls.length, 1);
    assert.match(dshCalls[0].cmd, /^dsh(\.cmd)?$/i);
    assert.deepEqual(dshCalls[0].args, ['plugin', '--profile', 'web', 'remove', 'sdd-forge']);

    // 4. Zero-arg CLI uninstall when nothing is detected returns clean idempotent ok:true.
    const cliUninstallNoop = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'cli', 'index.mjs'), 'uninstall', '--json'],
      {
        encoding: 'utf8',
        env: {
          PATH: '',
          HOME: path.join(tmp, 'empty-home'),
          USERPROFILE: path.join(tmp, 'empty-home'),
        },
      }
    );
    assert.equal(cliUninstallNoop.status, 0, cliUninstallNoop.stderr);
    assert.deepEqual(JSON.parse(cliUninstallNoop.stdout), {
      ok: true,
      detectedHosts: [],
      results: [],
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('doctor --fix repairs unpatched upstream skills and broken Gemini bundle offline', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-doctor-fix-'));
  const coreAutoInvoke = CORE_SKILLS.filter((s) => AUTO_INVOKE_SKILLS.includes(s));
  const [skillA, skillB] = coreAutoInvoke;
  assert.ok(skillA && skillB, 'Expected at least 2 core auto-invoke skills');
  try {
    // 1. auditUpstreamSkills({ fix: true }) repairs unpatched skills offline.
    const agyHome = path.join(tmp, 'agy-home');
    for (const skill of CORE_SKILLS) {
      const dir = path.join(agyHome, 'config', 'skills', skill);
      fs.mkdirSync(dir, { recursive: true });
      const body =
        skill === skillA || skill === skillB
          ? `---\nname: ${skill}\ndisable-model-invocation: true\n---\n# ${skill}\n`
          : `---\nname: ${skill}\n---\n# ${skill}\n`;
      fs.writeFileSync(path.join(dir, 'SKILL.md'), body, 'utf8');
    }

    const beforeAgy = antigravityAdapter.doctor({ GEMINI_HOME: agyHome });
    assert.equal(beforeAgy.autoInvokeHealthy, false);
    assert.equal(beforeAgy.skillIssues.length, 2);

    const fixedAgy = antigravityAdapter.doctor({ GEMINI_HOME: agyHome }, { fix: true });
    assert.equal(fixedAgy.autoInvokeHealthy, true);
    assert.deepEqual(fixedAgy.skillIssues, []);
    assert.equal(fixedAgy.fixed.length, 2);
    assert.equal(
      hasFrontmatterKey(
        fs.readFileSync(path.join(agyHome, 'config', 'skills', skillA, 'SKILL.md'), 'utf8'),
        'disable-model-invocation'
      ),
      false
    );

    // 2. Gemini doctor --fix rebuilds broken sdd-forge bundle AND patches unpatched upstream skills offline.
    const gemSkills = path.join(tmp, 'gem-skills');
    fs.mkdirSync(path.join(gemSkills, 'sdd'), { recursive: true });
    fs.writeFileSync(path.join(gemSkills, 'sdd', 'stray.mjs'), 'export {};\n', 'utf8');
    for (const skill of CORE_SKILLS) {
      const dir = path.join(gemSkills, skill);
      fs.mkdirSync(dir, { recursive: true });
      const body =
        skill === skillA
          ? `---\nname: ${skill}\ndisable-model-invocation: true\n---\n`
          : `---\nname: ${skill}\n---\n`;
      fs.writeFileSync(path.join(dir, 'SKILL.md'), body, 'utf8');
    }

    const beforeGem = geminiAdapter.doctor({ GEMINI_SKILLS_DIR: gemSkills });
    assert.equal(beforeGem.healthy, false);
    assert.equal(beforeGem.skillInstalled, false);
    assert.equal(beforeGem.upstreamSkillsInstalled, false);

    const fixedGem = geminiAdapter.doctor({ GEMINI_SKILLS_DIR: gemSkills }, { fix: true, repoRoot: REPO_ROOT });
    assert.equal(fixedGem.healthy, true);
    assert.equal(fixedGem.skillInstalled, true);
    assert.equal(fixedGem.upstreamSkillsInstalled, true);
    assert.deepEqual(fixedGem.missingFiles, []);
    assert.deepEqual(fixedGem.disallowedMjsFiles, []);
    assert.deepEqual(fixedGem.upstreamSkillIssues, []);
    assert.equal(fixedGem.fixed.some((item) => item.target === 'sdd' && item.status === 'rebuilt'), true);
    assert.equal(fixedGem.fixed.some((item) => item.skill === skillA && item.status === 'patched'), true);

    // 3. CLI subprocess `sdd-forge doctor --host gemini --fix` works end-to-end.
    fs.writeFileSync(
      path.join(gemSkills, skillB, 'SKILL.md'),
      `---\nname: ${skillB}\ndisable-model-invocation: true\n---\n`,
      'utf8'
    );
    const cliFix = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'cli', 'index.mjs'), 'doctor', '--host', 'gemini', '--fix', '--json'],
      { encoding: 'utf8', env: { ...process.env, GEMINI_SKILLS_DIR: gemSkills } }
    );
    assert.equal(cliFix.status, 0, cliFix.stderr);
    const parsedFix = JSON.parse(cliFix.stdout);
    assert.equal(parsedFix.hosts[0].healthy, true);
    assert.equal(parsedFix.hosts[0].fixed.length, 1);
    assert.equal(parsedFix.hosts[0].fixed[0].skill, skillB);

    // Verify auditUpstreamSkills without fix still returns exact 2-key shape.
    const plainAudit = auditUpstreamSkills({ env: { GEMINI_HOME: agyHome } });
    assert.deepEqual(Object.keys(plainAudit).sort(), ['healthy', 'issues']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('skill-host factory powers claude, cursor, and codex adapters with detect, install, doctor --fix, and uninstall', () => {
  assert.deepEqual(Object.keys(skillHostMod), ['createSkillHostAdapter']);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-mainstream-hosts-'));
  try {
    const fakeHome = path.join(tmp, 'home');
    fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.cursor'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.codex'), { recursive: true });

    const detected = detectAvailableHosts({ HOME: fakeHome, USERPROFILE: fakeHome });
    assert.deepEqual(
      detected.map((d) => [d.adapter.name, d.probe.reason]),
      [
        ['claude', 'config-dir'],
        ['cursor', 'config-dir'],
        ['codex', 'config-dir'],
      ]
    );

    const cases = [
      { adapter: claudeAdapter, env: { CLAUDE_CONFIG_DIR: path.join(tmp, 'claude-cfg') }, expectedRoot: path.join(tmp, 'claude-cfg', 'skills') },
      { adapter: cursorAdapter, env: { CURSOR_SKILLS_DIR: path.join(tmp, 'cursor-skills') }, expectedRoot: path.join(tmp, 'cursor-skills') },
      { adapter: codexAdapter, env: { CODEX_HOME: path.join(tmp, 'codex-home') }, expectedRoot: path.join(tmp, 'codex-home', 'skills') },
    ];

    for (const { adapter, env, expectedRoot } of cases) {
      const installed = adapter.install(REPO_ROOT, { env, skipUpstream: true });
      assert.equal(installed.host, adapter.name);
      assert.equal(installed.installed, true);
      assert.equal(installed.skillsRoot, expectedRoot);
      assert.equal(fs.existsSync(path.join(expectedRoot, 'sdd', 'SKILL.md')), true);
      assert.equal(fs.existsSync(path.join(expectedRoot, 'sdd', 'scripts', 'review-scope.js')), true);

      // Remove SKILL.md and verify doctor --fix repairs the bundle offline.
      fs.rmSync(path.join(expectedRoot, 'sdd', 'SKILL.md'));
      assert.equal(adapter.doctor(env).skillInstalled, false);
      const fixed = adapter.doctor(env, { fix: true, repoRoot: REPO_ROOT });
      assert.equal(fixed.skillInstalled, true);
      assert.equal(fixed.fixed.some((f) => f.target === 'sdd' && f.status === 'rebuilt'), true);

      // Uninstall removes sdd-forge cleanly.
      const removed = adapter.uninstall({ env });
      assert.equal(removed.uninstalled, true);
      assert.equal(removed.wasInstalled, true);
      assert.equal(fs.existsSync(path.join(expectedRoot, 'sdd')), false);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('cli/hosts/index exposes unified host registry seam and all 8 host adapters return uniform doctor().healthy', () => {
  assert.deepEqual(Object.keys(hostRegistryMod).sort(), [
    'HOST_ADAPTERS',
    'HOST_NAMES',
    'detectAvailableHosts',
    'resolveHostTargets',
    'resolveSelectedHosts',
  ]);
  assert.deepEqual(hostRegistryMod.HOST_NAMES, [
    'antigravity',
    'dsh',
    'gemini',
    'claude',
    'cursor',
    'codex',
    'workbuddy',
    'codebuddy',
  ]);

  // Every registered host adapter returns a boolean healthy flag from doctor().
  // Pass an explicit isolated HOME so doctor() never falls back to the real
  // host home (which may hold a locally installed DSH profile / plugin).
  const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-doctor-empty-'));
  const emptyEnv = { PATH: '', HOME: emptyHome, USERPROFILE: emptyHome };
  try {
    for (const adapter of Object.values(hostRegistryMod.HOST_ADAPTERS)) {
      const report = adapter.doctor(emptyEnv);
      assert.equal(report.host, adapter.name);
      assert.equal(typeof report.healthy, 'boolean', `${adapter.name}.doctor() must return boolean healthy`);
      assert.equal(report.healthy, false);
    }
  } finally {
    fs.rmSync(emptyHome, { recursive: true, force: true });
  }

  // CLI doctor report includes aggregate top-level healthy boolean and keeps exit 0
  const docCli = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'cli', 'index.mjs'), 'doctor', '--host', 'antigravity', '--json'],
    { encoding: 'utf8', env: { PATH: '', HOME: os.tmpdir(), USERPROFILE: os.tmpdir() } }
  );
  assert.equal(docCli.status, 0, docCli.stderr);
  const parsed = JSON.parse(docCli.stdout);
  assert.equal(typeof parsed.healthy, 'boolean');
  assert.equal(parsed.hosts.length, 1);
  assert.equal(typeof parsed.hosts[0].healthy, 'boolean');
  assert.equal(parsed.healthy, parsed.hosts[0].healthy);
});

test('workbuddyAdapter resolves WORKBUDDY_SKILLS_DIR > WORKBUDDY_HOME > ~/.workbuddy-ai > ~/.workbuddy and closes full lifecycle', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-workbuddy-host-'));
  try {
    // 1. Empty home falls back to ~/.workbuddy/skills and detect() is false
    const emptyHome = path.join(tmp, 'empty-home');
    fs.mkdirSync(emptyHome, { recursive: true });
    const emptyEnv = { PATH: '', HOME: emptyHome, USERPROFILE: emptyHome };
    assert.deepEqual(workbuddyAdapter.detect(emptyEnv), { host: 'workbuddy', detected: false, reason: null });
    assert.equal(workbuddyAdapter.install(REPO_ROOT, { dryRun: true, env: emptyEnv }).skillsRoot, path.join(emptyHome, '.workbuddy', 'skills'));

    // 2. Domestic ~/.workbuddy detected and selected when ~/.workbuddy-ai is absent
    const cnHome = path.join(tmp, 'cn-home');
    fs.mkdirSync(path.join(cnHome, '.workbuddy'), { recursive: true });
    const cnEnv = { PATH: '', HOME: cnHome, USERPROFILE: cnHome };
    assert.deepEqual(workbuddyAdapter.detect(cnEnv), { host: 'workbuddy', detected: true, reason: 'config-dir' });
    assert.equal(workbuddyAdapter.install(REPO_ROOT, { dryRun: true, env: cnEnv }).skillsRoot, path.join(cnHome, '.workbuddy', 'skills'));

    // 3. When both ~/.workbuddy and ~/.workbuddy-ai exist, 5.7+/intl ~/.workbuddy-ai takes priority
    const dualHome = path.join(tmp, 'dual-home');
    fs.mkdirSync(path.join(dualHome, '.workbuddy'), { recursive: true });
    fs.mkdirSync(path.join(dualHome, '.workbuddy-ai'), { recursive: true });
    const dualEnv = { PATH: '', HOME: dualHome, USERPROFILE: dualHome };
    assert.deepEqual(workbuddyAdapter.detect(dualEnv), { host: 'workbuddy', detected: true, reason: 'config-dir' });
    const installed = workbuddyAdapter.install(REPO_ROOT, { env: dualEnv, skipUpstream: true });
    assert.equal(installed.host, 'workbuddy');
    assert.equal(installed.installed, true);
    assert.equal(installed.skillsRoot, path.join(dualHome, '.workbuddy-ai', 'skills'));
    assert.equal(fs.existsSync(path.join(dualHome, '.workbuddy-ai', 'skills', 'sdd', 'SKILL.md')), true);
    assert.equal(fs.existsSync(path.join(dualHome, '.workbuddy-ai', 'skills', 'no-prose', 'SKILL.md')), true);
    assert.equal(
      hasFrontmatterKey(
        fs.readFileSync(path.join(dualHome, '.workbuddy-ai', 'skills', 'no-prose', 'SKILL.md'), 'utf8'),
        'disable-model-invocation'
      ),
      true
    );

    // 4. doctor --fix repairs missing native skill and uninstall cleans up
    fs.rmSync(path.join(dualHome, '.workbuddy-ai', 'skills', 'no-prose', 'SKILL.md'));
    assert.equal(workbuddyAdapter.doctor(dualEnv).nativeSkillsHealthy, false);
    const fixed = workbuddyAdapter.doctor(dualEnv, { fix: true, repoRoot: REPO_ROOT });
    assert.equal(fixed.skillInstalled, true);
    assert.equal(fixed.nativeSkillsHealthy, true);

    const removed = workbuddyAdapter.uninstall({ env: dualEnv });
    assert.equal(removed.uninstalled, true);
    assert.equal(removed.wasInstalled, true);
    assert.equal(fs.existsSync(path.join(dualHome, '.workbuddy-ai', 'skills', 'sdd')), false);
    assert.equal(fs.existsSync(path.join(dualHome, '.workbuddy-ai', 'skills', 'no-prose')), false);

    // 5. Explicit WORKBUDDY_HOME & WORKBUDDY_SKILLS_DIR override home auto-detection
    const customHome = path.join(tmp, 'custom-wb-home');
    assert.equal(
      workbuddyAdapter.install(REPO_ROOT, { dryRun: true, env: { ...dualEnv, WORKBUDDY_HOME: customHome } }).skillsRoot,
      path.join(customHome, 'skills')
    );
    const customSkills = path.join(tmp, 'custom-wb-skills');
    assert.equal(
      workbuddyAdapter.install(REPO_ROOT, { dryRun: true, env: { ...dualEnv, WORKBUDDY_HOME: customHome, WORKBUDDY_SKILLS_DIR: customSkills } }).skillsRoot,
      customSkills
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('codebuddyAdapter resolves CODEBUDDY_SKILLS_DIR > CODEBUDDY_HOME > ~/.codebuddy and closes full lifecycle', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-codebuddy-host-'));
  try {
    const emptyHome = path.join(tmp, 'empty-home');
    fs.mkdirSync(emptyHome, { recursive: true });
    const emptyEnv = { PATH: '', HOME: emptyHome, USERPROFILE: emptyHome };
    assert.deepEqual(codebuddyAdapter.detect(emptyEnv), { host: 'codebuddy', detected: false, reason: null });
    assert.equal(
      codebuddyAdapter.install(REPO_ROOT, { dryRun: true, env: emptyEnv }).skillsRoot,
      path.join(emptyHome, '.codebuddy', 'skills')
    );

    const cbHome = path.join(tmp, 'cb-home');
    fs.mkdirSync(path.join(cbHome, '.codebuddy'), { recursive: true });
    const cbEnv = { PATH: '', HOME: cbHome, USERPROFILE: cbHome };
    assert.deepEqual(codebuddyAdapter.detect(cbEnv), { host: 'codebuddy', detected: true, reason: 'config-dir' });
    // Seed legacy sdd-forge dir to verify install() cleans it up and exposes only /sdd
    fs.mkdirSync(path.join(cbHome, '.codebuddy', 'skills', 'sdd-forge'), { recursive: true });
    const installed = codebuddyAdapter.install(REPO_ROOT, { env: cbEnv, skipUpstream: true });
    assert.equal(installed.host, 'codebuddy');
    assert.equal(installed.installed, true);
    assert.equal(installed.skillName, 'sdd');
    assert.equal(installed.skillsRoot, path.join(cbHome, '.codebuddy', 'skills'));
    assert.equal(fs.existsSync(path.join(cbHome, '.codebuddy', 'skills', 'sdd-forge')), false);
    assert.equal(fs.existsSync(path.join(cbHome, '.codebuddy', 'skills', 'sdd', 'SKILL.md')), true);
    assert.equal(fs.existsSync(path.join(cbHome, '.codebuddy', 'skills', 'sdd', 'scripts', 'review-scope.js')), true);
    assert.equal(fs.existsSync(path.join(cbHome, '.codebuddy', 'skills', 'sdd', 'references', 'review-router.md')), true);
    assert.equal(fs.existsSync(path.join(cbHome, '.codebuddy', 'skills', 'sdd', 'assets', 'templates', 'constitution.md')), true);
    assert.equal(fs.existsSync(path.join(cbHome, '.codebuddy', 'skills', 'no-prose', 'SKILL.md')), true);

    // Re-seed legacy sdd-forge dir and break sdd + native skill to verify doctor --fix repairs and removes legacy
    fs.mkdirSync(path.join(cbHome, '.codebuddy', 'skills', 'sdd-forge'), { recursive: true });
    fs.rmSync(path.join(cbHome, '.codebuddy', 'skills', 'sdd', 'SKILL.md'));
    fs.rmSync(path.join(cbHome, '.codebuddy', 'skills', 'no-prose', 'SKILL.md'));
    const broken = codebuddyAdapter.doctor(cbEnv);
    assert.equal(broken.skillInstalled, false);
    assert.equal(broken.nativeSkillsHealthy, false);
    const fixed = codebuddyAdapter.doctor(cbEnv, { fix: true, repoRoot: REPO_ROOT });
    assert.equal(fixed.skillInstalled, true);
    assert.equal(fixed.nativeSkillsHealthy, true);
    assert.equal(fs.existsSync(path.join(cbHome, '.codebuddy', 'skills', 'sdd-forge')), false);

    const removed = codebuddyAdapter.uninstall({ env: cbEnv });
    assert.equal(removed.uninstalled, true);
    assert.equal(removed.wasInstalled, true);
    assert.equal(fs.existsSync(path.join(cbHome, '.codebuddy', 'skills', 'sdd')), false);

    const customHome = path.join(tmp, 'custom-cb-home');
    assert.equal(
      codebuddyAdapter.install(REPO_ROOT, { dryRun: true, env: { ...cbEnv, CODEBUDDY_HOME: customHome } }).skillsRoot,
      path.join(customHome, 'skills')
    );
    const customSkills = path.join(tmp, 'custom-cb-skills');
    assert.equal(
      codebuddyAdapter.install(REPO_ROOT, { dryRun: true, env: { ...cbEnv, CODEBUDDY_HOME: customHome, CODEBUDDY_SKILLS_DIR: customSkills } }).skillsRoot,
      customSkills
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
