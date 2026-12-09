import assert from 'node:assert/strict';
import test from 'node:test';
import * as commandRunnerMod from '../core/lib/process-runner.mjs';
import { DEFAULT_COMMAND_TIMEOUT_MS, createCommandRunner, runCommand } from '../core/lib/process-runner.mjs';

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
