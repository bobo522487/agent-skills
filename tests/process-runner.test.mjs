import assert from 'node:assert/strict';
import test from 'node:test';
import * as commandRunnerMod from '../core/lib/process-runner.mjs';
import { createCommandRunner } from '../core/lib/process-runner.mjs';

test('process-runner exposes minimal 2-export seam, enforces positive default timeout, resolves Windows shims, and classifies outcomes', () => {
  assert.deepEqual(Object.keys(commandRunnerMod).sort(), [
    'createCommandRunner',
    'execFileAsync',
  ]);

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
  assert.equal(recordedOpts[0].windowsHide, true);

  // Input validation & maxBuffer protection on createCommandRunner.
  let guardSpawnCalls = 0;
  const guardedOpts = [];
  const guardedRunner = createCommandRunner({
    platform: 'linux',
    spawn: (_cmd, _args, opts) => {
      guardSpawnCalls += 1;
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
    assert.equal(guardSpawnCalls, before);
  }

  for (const badArgs of [null, '--help', 123, {}]) {
    const before = guardSpawnCalls;
    assert.throws(
      () => guardedRunner('agy', badArgs),
      (err) => err instanceof TypeError && /args/i.test(err.message)
    );
    assert.equal(guardSpawnCalls, before);
  }

  const omittedRunnerRes = guardedRunner('agy');
  assert.equal(omittedRunnerRes.ok, true);
  assert.deepEqual(omittedRunnerRes.args, []);

  for (const maxBuffer of [undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, '1024']) {
    guardedRunner('agy', ['status'], maxBuffer === undefined ? {} : { maxBuffer });
  }
  guardedRunner('agy', ['status'], { maxBuffer: 4096 });
  const defaultMaxBuffer = 10 * 1024 * 1024;
  assert.deepEqual(
    guardedOpts.map((o) => o.maxBuffer),
    [...new Array(7).fill(defaultMaxBuffer), 4096]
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
    winCalls.map((c) => [c.cmd, c.args, c.opts.shell, Boolean(c.opts.windowsVerbatimArguments), c.opts.windowsHide]),
    [
      ['cmd.exe', ['/d', '/s', '/c', '"agy.cmd --help"'], false, true, true],
      ['cmd.exe', ['/d', '/s', '/c', '"dsh.cmd --help"'], false, true, true],
      ['cmd.exe', ['/d', '/s', '/c', '"npx.cmd --help"'], false, true, true],
      ['cmd.exe', ['/d', '/s', '/c', '"npm.cmd --help"'], false, true, true],
      ['cmd.exe', ['/d', '/s', '/c', '"pnpm.cmd --help"'], false, true, true],
      ['cmd.exe', ['/d', '/s', '/c', '"yarn.cmd --help"'], false, true, true],
      ['cmd.exe', ['/d', '/s', '/c', '"dsh.cmd status"'], false, true, true],
      ['bun.exe', ['--version'], false, false, true],
      ['node', ['--version'], false, false, true],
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
  const timedOutByKill = createCommandRunner({
    spawn: () => ({ status: null, signal: 'SIGTERM', killed: true, stdout: '', stderr: 'hanging' }),
  })('agy', ['plugin', 'enable'], { timeoutMs: 500 });
  assert.equal(timedOutByKill.ok, false);
  assert.equal(timedOutByKill.kind, 'timeout');
  assert.equal(timedOutByKill.timedOut, true);
  assert.match(timedOutByKill.summary, /timed out after 500ms.*hanging/);

  const timedOutByCode = createCommandRunner({
    spawn: () => ({
      status: null,
      signal: 'SIGTERM',
      error: Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }),
      stdout: '',
      stderr: '',
    }),
  })('agy', ['plugin', 'enable'], { timeoutMs: 250 });
  assert.equal(timedOutByCode.ok, false);
  assert.equal(timedOutByCode.kind, 'timeout');
  assert.equal(timedOutByCode.timedOut, true);
  assert.match(timedOutByCode.summary, /timed out after 250ms/);

  const signaled = createCommandRunner({
    spawn: () => ({ status: null, signal: 'SIGKILL', stdout: '', stderr: 'oom killed' }),
  })('agy', ['plugin', 'install']);
  assert.equal(signaled.ok, false);
  assert.equal(signaled.kind, 'signal');
  assert.equal(signaled.signal, 'SIGKILL');
  assert.match(signaled.summary, /terminated by signal SIGKILL.*oom killed/);

  const spawnThrows = createCommandRunner({
    spawn: () => {
      const err = new Error('permission denied');
      err.code = 'EACCES';
      throw err;
    },
  })('agy', ['plugin', 'validate']);
  assert.equal(spawnThrows.ok, false);
  assert.equal(spawnThrows.kind, 'spawn-error');
  assert.match(spawnThrows.summary, /EACCES: permission denied/);

  // Real subprocess classifications (success, non-zero, ENOENT, timeout).
  const realRunner = createCommandRunner();
  const okRes = realRunner(process.execPath, ['-e', "process.stdout.write('ok')"]);
  assert.equal(okRes.ok, true);
  assert.equal(okRes.kind, 'ok');
  assert.equal(okRes.status, 0);
  assert.equal(okRes.stdout, 'ok');
  assert.equal(okRes.summary, '');

  const nonZeroRes = realRunner(process.execPath, ['-e', "process.stderr.write('boom'); process.exit(3)"]);
  assert.equal(nonZeroRes.ok, false);
  assert.equal(nonZeroRes.kind, 'non-zero');
  assert.equal(nonZeroRes.status, 3);
  assert.match(nonZeroRes.summary, /exit 3.*boom/);

  const enoentRes = realRunner('definitely-nonexistent-sdd-forge-bin-xyz-99999', []);
  assert.equal(enoentRes.ok, false);
  assert.equal(enoentRes.kind, 'enoent');
  assert.match(enoentRes.summary, /ENOENT/);

  const timeoutRes = realRunner(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { timeoutMs: 100 });
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.kind, 'timeout');
  assert.equal(timeoutRes.timedOut, true);
  assert.equal(timeoutRes.timeoutMs, 100);
  assert.match(timeoutRes.summary, /timed out after 100ms/);
});
