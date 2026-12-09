import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CliUsageError, parseCliArgs } from '../cli/index.mjs';
import * as upstreamSkillsMod from '../cli/upstream-skills.mjs';
import {
  AUTO_INVOKE_SKILLS,
  CORE_SKILLS,
  EXTRA_SKILLS,
  PLANNING_SKILLS,
  UPSTREAM_REF,
  UPSTREAM_REPO,
  auditUpstreamSkills,
  getSkillCandidateFiles,
  installUpstreamSkills,
  installUpstreamSkillsFromGit,
  patchAndVerifySkills,
  resolveRequestedSkills,
} from '../cli/upstream-skills.mjs';
import { hasFrontmatterKey } from '../core/lib/frontmatter.mjs';
import { createCommandRunner } from '../core/lib/process-runner.mjs';

test('upstream-skills export surface, candidate resolution, and installUpstreamSkills via command-runner', () => {
  assert.equal('patchSkillFile' in upstreamSkillsMod, false);
  assert.deepEqual(Object.keys(upstreamSkillsMod).sort(), [
    'AUTO_INVOKE_SKILLS',
    'CORE_SKILLS',
    'EXTRA_SKILLS',
    'PLANNING_SKILLS',
    'UPSTREAM_REF',
    'UPSTREAM_REPO',
    'auditUpstreamSkills',
    'getSkillCandidateFiles',
    'installUpstreamSkills',
    'installUpstreamSkillsFromGit',
    'patchAndVerifySkills',
    'resolveHostHome',
    'resolveRequestedSkills',
  ]);
  assert.equal(CORE_SKILLS.length, 5);
  assert.equal(PLANNING_SKILLS.length, 3);
  assert.equal(EXTRA_SKILLS.length, 4);
  assert.equal(AUTO_INVOKE_SKILLS.length, 6);
  assert.deepEqual(resolveRequestedSkills(), [...CORE_SKILLS]);
  assert.deepEqual(resolveRequestedSkills({ withPlanning: true }), [...CORE_SKILLS, ...PLANNING_SKILLS]);
  assert.deepEqual(resolveRequestedSkills({ withExtras: true }), [...CORE_SKILLS, ...EXTRA_SKILLS]);
  assert.deepEqual(
    resolveRequestedSkills({ withPlanning: true, withExtras: true, withDeepModules: true }),
    [...CORE_SKILLS, ...PLANNING_SKILLS, ...EXTRA_SKILLS, 'setup-ts-deep-modules']
  );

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
  assert.equal(dryDeep.expected.length, CORE_SKILLS.length + 1);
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
  assert.equal(okRes.expected.length, CORE_SKILLS.length + 1);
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
    fs.rmSync(path.join(gemHome, 'config', 'skills', 'tdd'), { recursive: true, force: true });
    // Optional skill absent on disk is ignored, but present & unpatched IS flagged.
    const optFile = path.join(gemHome, 'config', 'skills', 'to-spec', 'SKILL.md');
    fs.mkdirSync(path.dirname(optFile), { recursive: true });
    fs.writeFileSync(optFile, '---\nname: to-spec\ndisable-model-invocation: true\n---\n', 'utf8');
    const unhealthy = auditUpstreamSkills({ env: { GEMINI_HOME: gemHome } });
    assert.equal(unhealthy.healthy, false);
    assert.deepEqual(unhealthy.issues, [
      { skill: 'implement', status: 'unpatched', file: implFile },
      { skill: 'tdd', status: 'missing' },
      { skill: 'to-spec', status: 'unpatched', file: optFile },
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
