import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HOST_ADAPTERS } from '../cli/hosts/index.mjs';
import { CliUsageError, parseCliArgs } from '../cli/index.mjs';
import * as upstreamSkillsMod from '../cli/upstream-skills.mjs';
import {
  auditUpstreamSkills,
  installUpstreamSkills,
} from '../cli/upstream-skills.mjs';
import {
  AUTO_INVOKE_SKILLS,
  CORE_SKILLS,
  EXTRA_SKILLS,
  PLANNING_SKILLS,
  UPSTREAM_REF,
  UPSTREAM_REPO,
} from '../core/contract.mjs';
import { hasFrontmatterKey } from '../core/lib/frontmatter.mjs';
import { createCommandRunner } from '../core/lib/process-runner.mjs';

test('upstream-skills exposes 2-export lifecycle seam, resolves tiers via dryRun, and installs+patches via command-runner', () => {
  assert.deepEqual(Object.keys(upstreamSkillsMod).sort(), [
    'auditUpstreamSkills',
    'installUpstreamSkills',
  ]);
  assert.equal(CORE_SKILLS.length, 7);
  assert.equal(CORE_SKILLS.includes('grilling'), true);
  assert.equal(CORE_SKILLS.includes('code-review'), true);
  assert.equal(PLANNING_SKILLS.length, 5);
  assert.equal(PLANNING_SKILLS.includes('wayfinder'), true);
  assert.equal(PLANNING_SKILLS.includes('implement-spec'), true);
  assert.equal(EXTRA_SKILLS.length, 8);
  assert.equal(EXTRA_SKILLS.includes('handoff'), true);
  assert.equal(EXTRA_SKILLS.includes('pr'), true);
  assert.equal(EXTRA_SKILLS.includes('prototype'), true);
  assert.equal(EXTRA_SKILLS.includes('research'), true);
  assert.equal(AUTO_INVOKE_SKILLS.length, 2);

  // Tier resolution through both install seams in dryRun mode.
  let called = false;
  const dryCore = installUpstreamSkills({
    dryRun: true,
    runner: () => {
      called = true;
      return { ok: true, summary: '' };
    },
  });
  assert.equal(called, false);
  assert.deepEqual(dryCore, {
    expected: [...CORE_SKILLS],
    installed: [],
    patched: [],
    transport: 'npx',
    dryRun: true,
    offline: false,
  });
  assert.deepEqual(installUpstreamSkills({ withPlanning: true, dryRun: true }).expected, [
    ...CORE_SKILLS,
    ...PLANNING_SKILLS,
  ]);
  assert.deepEqual(installUpstreamSkills({ withExtras: true, dryRun: true }).expected, [
    ...CORE_SKILLS,
    ...EXTRA_SKILLS,
  ]);
  assert.deepEqual(
    installUpstreamSkills({
      transport: 'git',
      skillsRoot: '/unused',
      withPlanning: true,
      withExtras: true,
      withDeepModules: true,
      dryRun: true,
    }),
    {
      expected: [...CORE_SKILLS, ...PLANNING_SKILLS, ...EXTRA_SKILLS, 'setup-ts-deep-modules'],
      installed: [],
      patched: [],
      transport: 'git',
      dryRun: true,
      offline: false,
    }
  );

  // Empty isolated env does not leak host os.homedir() during auditUpstreamSkills.
  const isolatedAudit = auditUpstreamSkills({ env: {} });
  assert.equal(isolatedAudit.healthy, false);
  assert.equal(isolatedAudit.issues.length, CORE_SKILLS.length);
  assert.equal(isolatedAudit.issues.every((i) => i.status === 'missing'), true);

  // Success path via createCommandRunner passes env, timeout 120_000, stdio inherit, Windows/POSIX shims, and patches auto-invoke skills.
  const makeCleanVirtualFs = (skills) => {
    const map = new Map();
    for (const s of skills) {
      map.set(`/virtual/${s}/SKILL.md`, `---\nname: ${s}\ndisable-model-invocation: true\n---\n# ${s}\n`);
    }
    return {
      map,
      getCandidates: (s) => [`/virtual/${s}/SKILL.md`],
      fsImpl: {
        existsSync: (p) => map.has(p),
        readFileSync: (p) => map.get(p),
        writeFileSync: (p, data) => { map.set(p, data); },
      },
    };
  };

  const customEnv = { GEMINI_HOME: '/tmp/custom-gem', PATH: process.env.PATH || '' };
  const posixCalls = [];
  const posixRunner = createCommandRunner({
    platform: 'linux',
    spawn: (cmd, args, opts) => {
      posixCalls.push({ cmd, args, opts });
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  const posixVfs = makeCleanVirtualFs(CORE_SKILLS);
  const okRes = installUpstreamSkills({
    targetAgent: 'antigravity',
    withDeepModules: true,
    env: customEnv,
    runner: posixRunner,
    getCandidates: posixVfs.getCandidates,
    fsImpl: posixVfs.fsImpl,
  });
  assert.equal(okRes.dryRun, false);
  assert.equal(okRes.expected.length, CORE_SKILLS.length + 1);
  assert.equal(okRes.patched.every((r) => r.status === 'patched'), true);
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
  const winVfs = makeCleanVirtualFs(CORE_SKILLS);
  installUpstreamSkills({
    targetAgent: 'dsh',
    env: customEnv,
    runner: winRunner,
    getCandidates: winVfs.getCandidates,
    fsImpl: winVfs.fsImpl,
  });
  assert.equal(winCalls[0].cmd, 'cmd.exe');
  assert.equal(winCalls[0].opts.shell, false);
  assert.equal(winCalls[0].opts.windowsVerbatimArguments, true);
  assert.match(winCalls[0].args[3], /npx\.cmd/);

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

test('installUpstreamSkills patches auto-invoke skills transactionally across real and virtual fsImpl and auditUpstreamSkills diagnoses issues', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-patch-tx-'));
  const okRunner = () => ({ ok: true, summary: '' });
  const coreAutoInvoke = CORE_SKILLS.filter((s) => AUTO_INVOKE_SKILLS.includes(s));
  const [firstSkill, secondSkill, ...restSkills] = coreAutoInvoke;
  try {
    const originals = new Map();
    for (const s of coreAutoInvoke) {
      const f = path.join(dir, s, 'SKILL.md');
      fs.mkdirSync(path.dirname(f), { recursive: true });
      const content = `---\nname: ${s}\ndisable-model-invocation: true\n---\n# ${s}\n`;
      originals.set(s, { file: f, content });
      fs.writeFileSync(f, content, 'utf8');
    }

    // Case 1: missing auto-invoke skill aborts in Phase 1 before touching any file.
    const missingSkill = restSkills[0] || secondSkill;
    fs.rmSync(originals.get(missingSkill).file);
    assert.throws(
      () =>
        installUpstreamSkills({
          runner: okRunner,
          getCandidates: (s) => [path.join(dir, s, 'SKILL.md')],
        }),
      /not found/
    );
    assert.equal(fs.readFileSync(originals.get(firstSkill).file, 'utf8'), originals.get(firstSkill).content);
    fs.writeFileSync(originals.get(missingSkill).file, originals.get(missingSkill).content, 'utf8');

    // Case 2: write failure on 2nd skill rolls back 1st skill through injected fsImpl.writeFileSync.
    let writeCount = 0;
    const writeLog = [];
    assert.throws(
      () =>
        installUpstreamSkills({
          runner: okRunner,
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
    assert.equal(writeLog[2], originals.get(firstSkill).file);
    assert.equal(fs.readFileSync(originals.get(firstSkill).file, 'utf8'), originals.get(firstSkill).content);
    assert.equal(fs.readFileSync(originals.get(secondSkill).file, 'utf8'), originals.get(secondSkill).content);

    // Case 3: successful install strips key and second run reports already-clean.
    const patched = installUpstreamSkills({
      runner: okRunner,
      getCandidates: (s) => [path.join(dir, s, 'SKILL.md')],
    }).patched;
    assert.equal(patched.every((r) => r.status === 'patched'), true);
    for (const s of coreAutoInvoke) {
      assert.equal(hasFrontmatterKey(fs.readFileSync(originals.get(s).file, 'utf8'), 'disable-model-invocation'), false);
    }
    const cleanAgain = installUpstreamSkills({
      runner: okRunner,
      getCandidates: (s) => [path.join(dir, s, 'SKILL.md')],
    }).patched;
    assert.equal(cleanAgain.every((r) => r.status === 'already-clean'), true);

    // Case 4: pure virtual in-memory fsImpl on non-existent paths proves zero bare fs.*Sync bypass.
    const createVirtualFs = ({ failOnWriteCount = 0, ignoreWriteFor = new Set() } = {}) => {
      const files = new Map();
      for (const s of coreAutoInvoke) {
        files.set(`/virtual-only/skills/${s}/SKILL.md`, originals.get(s).content);
      }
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

    const vf1 = `/virtual-only/skills/${firstSkill}/SKILL.md`;
    const vf2 = `/virtual-only/skills/${secondSkill}/SKILL.md`;

    // 4a. Virtual happy path succeeds with zero real filesystem entries.
    const vOk = createVirtualFs();
    const vOkRes = installUpstreamSkills({
      runner: okRunner,
      getCandidates: (s) => [`/virtual-only/skills/${s}/SKILL.md`],
      fsImpl: vOk.fsImpl,
    }).patched;
    assert.equal(vOkRes.every((r) => r.status === 'patched'), true);
    assert.equal(hasFrontmatterKey(vOk.files.get(vf1), 'disable-model-invocation'), false);
    assert.equal(hasFrontmatterKey(vOk.files.get(vf2), 'disable-model-invocation'), false);

    // 4b. Virtual write failure on 2nd write rolls back vf1 in virtual map.
    const vFailWrite = createVirtualFs({ failOnWriteCount: 2 });
    assert.throws(
      () =>
        installUpstreamSkills({
          runner: okRunner,
          getCandidates: (s) => [`/virtual-only/skills/${s}/SKILL.md`],
          fsImpl: vFailWrite.fsImpl,
        }),
      /virtual write error/
    );
    assert.equal(vFailWrite.files.get(vf1), originals.get(firstSkill).content);
    assert.equal(vFailWrite.files.get(vf2), originals.get(secondSkill).content);
    assert.equal(vFailWrite.writes[2].p, vf1);
    assert.equal(vFailWrite.writes[2].data, originals.get(firstSkill).content);

    // 4c. Post-write verification failure on vf2 rolls back BOTH vf2 and vf1 in reverse order via fsImpl.
    const vFailVerify = createVirtualFs({ ignoreWriteFor: new Set([vf2]) });
    assert.throws(
      () =>
        installUpstreamSkills({
          runner: okRunner,
          getCandidates: (s) => [`/virtual-only/skills/${s}/SKILL.md`],
          fsImpl: vFailVerify.fsImpl,
        }),
      /Post-write verification failed/
    );
    assert.equal(vFailVerify.files.get(vf1), originals.get(firstSkill).content);
    assert.equal(vFailVerify.files.get(vf2), originals.get(secondSkill).content);
    assert.deepEqual(
      vFailVerify.writes.slice(2).map((w) => [w.p, w.data]),
      [
        [vf2, originals.get(secondSkill).content],
        [vf1, originals.get(firstSkill).content],
      ]
    );

    // 4d. Partial custom fsImpl missing writeFileSync throws TypeError rather than falling back to real fs.
    assert.throws(
      () =>
        installUpstreamSkills({
          runner: okRunner,
          getCandidates: () => [vf1],
          fsImpl: { existsSync: () => true, readFileSync: () => originals.get(firstSkill).content },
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
    fs.rmSync(path.join(gemHome, 'config', 'skills', 'tdd'), { recursive: true, force: true });
    // Optional skill (to-spec) keeps disable-model-invocation: true under ADR-0007 and must NOT be flagged unpatched.
    const optFile = path.join(gemHome, 'config', 'skills', 'to-spec', 'SKILL.md');
    fs.mkdirSync(path.dirname(optFile), { recursive: true });
    fs.writeFileSync(optFile, '---\nname: to-spec\ndisable-model-invocation: true\n---\n', 'utf8');
    const unhealthy = auditUpstreamSkills({ env: { GEMINI_HOME: gemHome } });
    assert.equal(unhealthy.healthy, false);
    assert.deepEqual(unhealthy.issues, [
      { skill: 'implement', status: 'unpatched', file: implFile },
      { skill: 'tdd', status: 'missing' },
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

test('installUpstreamSkills(transport=git) pins fetch to UPSTREAM_REF by default and honors --upstream-ref override', () => {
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

    const pinRes = installUpstreamSkills({ transport: 'git', skillsRoot, spawn: fakeSpawn });
    assert.equal(pinRes.transport, 'git');
    assert.deepEqual(pinRes.installed, [...CORE_SKILLS]);
    assert.equal(calls.length, 4);
    assert.equal(calls[0].cmd, 'git');
    assert.deepEqual(calls[0].args.slice(0, 2), ['init', '-q']);
    assert.deepEqual(calls[2].args.slice(2), ['fetch', '--depth', '1', 'origin', UPSTREAM_REF]);
    assert.deepEqual(calls[3].args.slice(2), ['checkout', '--quiet', 'FETCH_HEAD']);

    const overrideCalls = [];
    installUpstreamSkills({
      transport: 'git',
      skillsRoot,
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
        installUpstreamSkills({
          transport: 'git',
          skillsRoot,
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

test('offline fallback installs all 5 CORE_SKILLS with zero git/npx calls and CLI --offline works end-to-end', () => {
  assert.equal(parseCliArgs(['install', '--offline']).opts.offline, true);
  assert.equal(parseCliArgs(['install']).opts.offline, false);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-offline-'));
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  try {
    // 1. installUpstreamSkills({ transport: 'git', offline: true }) installs all 5 CORE_SKILLS without calling spawn.
    const gitSkillsRoot = path.join(tmp, 'git-skills');
    const installedGit = installUpstreamSkills({
      transport: 'git',
      skillsRoot: gitSkillsRoot,
      offline: true,
      spawn: () => {
        throw new Error('git should not be called in offline mode');
      },
    });
    assert.equal(installedGit.transport, 'local');
    assert.equal(installedGit.offline, true);
    assert.deepEqual(installedGit.installed, [...CORE_SKILLS]);
    for (const skill of CORE_SKILLS) {
      assert.equal(fs.existsSync(path.join(gitSkillsRoot, skill, 'SKILL.md')), true);
    }

    // 2. installUpstreamSkills({ offline: true }) installs all 5 CORE_SKILLS without calling npx.
    const agySkillsRoot = path.join(tmp, 'agy-skills');
    const installedAgy = installUpstreamSkills({
      offline: true,
      skillsRoot: agySkillsRoot,
      runner: () => {
        throw new Error('npx should not be called in offline mode');
      },
    });
    assert.equal(installedAgy.offline, true);
    assert.deepEqual(installedAgy.expected, [...CORE_SKILLS]);
    for (const skill of CORE_SKILLS) {
      assert.equal(fs.existsSync(path.join(agySkillsRoot, skill, 'SKILL.md')), true);
    }

    // 3. CLI `sdd-forge install --host claude --offline` succeeds with empty PATH (zero network / zero git).
    const claudeCfg = path.join(tmp, 'claude-cfg');
    const cliRes = spawnSync(
      process.execPath,
      [path.join(repoRoot, 'cli', 'index.mjs'), 'install', '--host', 'claude', '--offline', '--json'],
      {
        encoding: 'utf8',
        env: { PATH: '', CLAUDE_CONFIG_DIR: claudeCfg },
      }
    );
    assert.equal(cliRes.status, 0, cliRes.stderr);
    const parsed = JSON.parse(cliRes.stdout);
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.results[0].upstreamSkills, [...CORE_SKILLS]);
    assert.equal(fs.existsSync(path.join(claudeCfg, 'skills', 'sdd', 'SKILL.md')), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('installUpstreamSkills validates transport, infers git/npx/local cleanly, and rejects invalid transport', () => {
  assert.throws(
    () => installUpstreamSkills({ transport: 'ftp', dryRun: true }),
    (err) => err instanceof TypeError && /Unsupported upstream skills transport: ftp/.test(err.message)
  );
  assert.equal(installUpstreamSkills({ skillsRoot: '/tmp/skills', dryRun: true }).transport, 'git');
  assert.equal(installUpstreamSkills({ targetAgent: 'antigravity', dryRun: true }).transport, 'npx');
  assert.deepEqual(installUpstreamSkills({ offline: true, dryRun: true }), {
    expected: [...CORE_SKILLS],
    installed: [],
    patched: [],
    transport: 'local',
    dryRun: true,
    offline: true,
  });
});

test('codex host preserves and patches agents/openai.yaml for AUTO_INVOKE_SKILLS only, while doctor --fix repairs drift', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-forge-codex-yaml-'));
  try {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const codexHome = path.join(tmp, 'codex-home');
    const claudeHome = path.join(tmp, 'claude-home');
    const codexEnv = { CODEX_HOME: codexHome };
    const claudeEnv = { CLAUDE_CONFIG_DIR: claudeHome };

    // 1. Non-Codex host continues skipping agents/openai.yaml
    HOST_ADAPTERS.claude.install(repoRoot, { offline: true, env: claudeEnv });
    assert.equal(
      fs.existsSync(path.join(claudeHome, 'skills', 'grill-with-docs', 'agents', 'openai.yaml')),
      false
    );

    // 2. Codex host preserves agents/openai.yaml and enables allow_implicit_invocation only on AUTO_INVOKE_SKILLS
    HOST_ADAPTERS.codex.install(repoRoot, { offline: true, env: codexEnv });
    for (const skill of CORE_SKILLS) {
      const yamlPath = path.join(codexHome, 'skills', skill, 'agents', 'openai.yaml');
      assert.equal(fs.existsSync(yamlPath), true, `expected ${skill} openai.yaml to exist`);
      const yaml = fs.readFileSync(yamlPath, 'utf8');
      if (AUTO_INVOKE_SKILLS.includes(skill)) {
        assert.match(yaml, /allow_implicit_invocation:\s*true/);
        assert.doesNotMatch(yaml, /allow_implicit_invocation:\s*false/);
      } else {
        const srcYaml = fs.readFileSync(
          path.join(repoRoot, 'cli', 'fallback-skills', skill, 'agents', 'openai.yaml'),
          'utf8'
        );
        assert.equal(yaml, srcYaml, `expected non-auto-invoke ${skill} openai.yaml to remain verbatim`);
      }
    }

    const healthyReport = HOST_ADAPTERS.codex.doctor(codexEnv);
    assert.equal(healthyReport.healthy, true);

    // 3. Simulate upstream drift reverting grill-with-docs/agents/openai.yaml to false -> doctor detects & --fix repairs
    const grillYamlPath = path.join(codexHome, 'skills', 'grill-with-docs', 'agents', 'openai.yaml');
    fs.writeFileSync(
      grillYamlPath,
      fs.readFileSync(grillYamlPath, 'utf8').replace('allow_implicit_invocation: true', 'allow_implicit_invocation: false'),
      'utf8'
    );
    const drifted = HOST_ADAPTERS.codex.doctor(codexEnv);
    assert.equal(drifted.healthy, false);
    assert.equal(
      drifted.upstreamSkillIssues.some((i) => i.skill === 'grill-with-docs' && i.status === 'unpatched-codex'),
      true
    );

    const repaired = HOST_ADAPTERS.codex.doctor(codexEnv, { fix: true, repoRoot });
    assert.equal(repaired.healthy, true);
    assert.match(fs.readFileSync(grillYamlPath, 'utf8'), /allow_implicit_invocation:\s*true/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
