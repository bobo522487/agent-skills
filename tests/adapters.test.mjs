import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as runtimeMod from '../adapters/antigravity/lib/runtime.mjs';
import { createFileStateStore } from '../adapters/antigravity/lib/runtime.mjs';
import * as dshAdapterMod from '../adapters/dsh/index.mjs';
const { apply } = dshAdapterMod;

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function runHook(relPath, stdinObj, env = {}) {
  return spawnSync(process.execPath, [path.join(REPO_ROOT, relPath)], {
    input: typeof stdinObj === 'string' ? stdinObj : JSON.stringify(stdinObj),
    encoding: 'utf8',
    env: { ...process.env, SDD_FORGE_NO_UPDATE_CHECK: '1', ...env },
  });
}

test('antigravity session-start fails open on malformed stdin and injects workspace assets', () => {
  const bad = runHook('adapters/antigravity/hooks/session-start.mjs', '{broken-json');
  assert.equal(bad.status, 0);
  assert.deepEqual(JSON.parse(bad.stdout), {});

  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-agy-ss-'));
  try {
    fs.mkdirSync(path.join(ws, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'docs', 'architecture.md'), '# Arch\n', 'utf8');
    const ok = runHook('adapters/antigravity/hooks/session-start.mjs', { workspacePaths: [ws] });
    assert.equal(ok.status, 0);
    const out = JSON.parse(ok.stdout);
    const msg = out.injectSteps[0].systemMessage.systemMessage;
    assert.match(msg, /docs\/architecture\.md/);
    assert.match(msg, /review-scope\.mjs/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('antigravity stop-verify bypasses when agy-fast manifest is detected', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-agy-fast-'));
  try {
    spawnSync('git', ['init'], { cwd: ws, stdio: 'ignore' });
    fs.writeFileSync(
      path.join(ws, 'package.json'),
      JSON.stringify({ name: 't', scripts: { 'lint:boundaries': 'exit 1' } }),
      'utf8'
    );
    fs.mkdirSync(path.join(ws, '.agents', 'plugins', 'agy-fast'), { recursive: true });
    fs.writeFileSync(path.join(ws, '.agents', 'plugins', 'agy-fast', 'plugin.json'), '{}', 'utf8');

    const res = runHook('adapters/antigravity/hooks/stop-verify.mjs', { workspacePaths: [ws] });
    assert.equal(res.status, 0);
    assert.deepEqual(JSON.parse(res.stdout), { decision: 'allow' });
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('antigravity runtime exports stay minimal and exclude CLI-only skill candidate helper', () => {
  assert.equal('getSkillCandidateFiles' in runtimeMod, false);
  assert.deepEqual(Object.keys(runtimeMod).sort(), [
    'createFileStateStore',
    'getPluginCandidates',
    'hasAgyFast',
    'readHookPayload',
    'resolveWorkspace',
  ]);
  assert.deepEqual(runtimeMod.getPluginCandidates('sdd-forge', {}), []);
  assert.deepEqual(
    runtimeMod.getPluginCandidates('sdd-forge', {
      HOME: '/tmp/h',
      USERPROFILE: '/tmp/h',
      GEMINI_HOME: path.join('/tmp/h', '.gemini'),
    }),
    [
      path.join('/tmp/h', '.gemini', 'config', 'plugins', 'sdd-forge'),
      path.join('/tmp/h', '.agents', 'plugins', 'sdd-forge'),
    ]
  );
});

test('antigravity createFileStateStore handles directory creation, atomic writes, corrupt JSON fail-safe, clearing, and stateless mode', () => {
  const stateless = createFileStateStore('');
  assert.equal(stateless.stateful, false);
  assert.equal('persistent' in stateless, false);
  assert.deepEqual(stateless.get(), { count: 0, contentHash: '' });
  stateless.set({ count: 2, contentHash: 'abc' });
  assert.deepEqual(stateless.get(), { count: 0, contentHash: '' });
  stateless.clear();

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-agy-store-'));
  try {
    const stateFile = path.join(root, 'nested', 'state.json');
    const store = createFileStateStore(stateFile);
    assert.equal(store.stateful, true);
    assert.deepEqual(store.get(), { count: 0, contentHash: '' });

    store.set({ count: 1, contentHash: 'hash-1' });
    assert.deepEqual(store.get(), { count: 1, contentHash: 'hash-1' });
    // Atomic rename leaves no temporary files behind
    assert.deepEqual(fs.readdirSync(path.dirname(stateFile)), ['state.json']);

    // Corrupt JSON & invalid field types fail safe to zero state
    fs.writeFileSync(stateFile, '{corrupt-json', 'utf8');
    assert.deepEqual(store.get(), { count: 0, contentHash: '' });
    fs.writeFileSync(stateFile, JSON.stringify({ count: -3, contentHash: 42 }), 'utf8');
    assert.deepEqual(store.get(), { count: 0, contentHash: '' });

    store.set({ count: 2, contentHash: 'hash-2' });
    store.clear();
    assert.equal(fs.existsSync(stateFile), false);
    assert.deepEqual(store.get(), { count: 0, contentHash: '' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('antigravity stop-verify persists count in artifactDirectoryPath, trips breaker after 2 blocks, resets on fresh turn, and guards stateless retries', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-agy-stop-'));
  const artifactDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-agy-art-'));
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-agy-home-'));
  const realLocal = path.join(os.homedir(), '.local');
  if (process.platform !== 'win32' && fs.existsSync(realLocal)) {
    fs.symlinkSync(realLocal, path.join(fakeHome, '.local'), 'dir');
  }
  const isolatedEnv = { HOME: fakeHome, USERPROFILE: fakeHome, GEMINI_HOME: path.join(fakeHome, '.gemini') };
  const stateFile = path.join(artifactDir, 'sdd-forge-stop-count.json');
  try {
    spawnSync('git', ['init'], { cwd: ws, stdio: 'ignore' });
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: ws, stdio: 'ignore' });
    spawnSync('git', ['config', 'user.name', 'Test'], { cwd: ws, stdio: 'ignore' });
    fs.writeFileSync(
      path.join(ws, 'package.json'),
      JSON.stringify({ name: 't', scripts: { 'lint:boundaries': 'node -e "process.exit(1)"' } }),
      'utf8'
    );
    spawnSync('git', ['add', 'package.json'], { cwd: ws, stdio: 'ignore' });
    spawnSync('git', ['commit', '-m', 'init'], { cwd: ws, stdio: 'ignore' });
    fs.writeFileSync(path.join(ws, 'index.js'), 'export const a = 1;\n', 'utf8');

    // 1. Fresh turn blocks and persists count = 1 with real git contentHash
    const r1 = runHook(
      'adapters/antigravity/hooks/stop-verify.mjs',
      { workspacePaths: [ws], artifactDirectoryPath: artifactDir, stop_hook_active: false },
      isolatedEnv
    );
    assert.equal(r1.status, 0);
    const out1 = JSON.parse(r1.stdout);
    assert.equal(out1.decision, 'continue');
    assert.match(out1.reason, /第 1\/2 次拦截/);
    const state1 = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(state1.count, 1);
    assert.match(state1.contentHash, /^[0-9a-f]{16}$/);

    // 2. Hook retry with code edit blocks and persists count = 2
    fs.writeFileSync(path.join(ws, 'index.js'), 'export const a = 2;\n', 'utf8');
    const r2 = runHook(
      'adapters/antigravity/hooks/stop-verify.mjs',
      { workspacePaths: [ws], artifactDirectoryPath: artifactDir, stop_hook_active: true },
      isolatedEnv
    );
    assert.equal(r2.status, 0);
    const out2 = JSON.parse(r2.stdout);
    assert.equal(out2.decision, 'continue');
    assert.match(out2.reason, /第 2\/2 次拦截/);
    assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).count, 2);

    // 3. Third hook retry trips 2-round breaker -> allow
    fs.writeFileSync(path.join(ws, 'index.js'), 'export const a = 3;\n', 'utf8');
    const r3 = runHook(
      'adapters/antigravity/hooks/stop-verify.mjs',
      { workspacePaths: [ws], artifactDirectoryPath: artifactDir, stop_hook_active: true },
      isolatedEnv
    );
    assert.equal(r3.status, 0);
    assert.deepEqual(JSON.parse(r3.stdout), { decision: 'allow' });

    // 4. Fresh user turn with new code edit resets breaker -> blocks again at count 1
    fs.writeFileSync(path.join(ws, 'index.js'), 'export const a = 4;\n', 'utf8');
    const r4 = runHook(
      'adapters/antigravity/hooks/stop-verify.mjs',
      { workspacePaths: [ws], artifactDirectoryPath: artifactDir, stop_hook_active: false },
      isolatedEnv
    );
    assert.equal(r4.status, 0);
    const out4 = JSON.parse(r4.stdout);
    assert.equal(out4.decision, 'continue');
    assert.match(out4.reason, /第 1\/2 次拦截/);
    assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).count, 1);

    // 5. Missing artifactDirectoryPath + stop_hook_active: true triggers stateless-retry-guard -> allow
    const rStateless = runHook(
      'adapters/antigravity/hooks/stop-verify.mjs',
      { workspacePaths: [ws], stop_hook_active: true },
      isolatedEnv
    );
    assert.equal(rStateless.status, 0);
    assert.deepEqual(JSON.parse(rStateless.stdout), { decision: 'allow' });
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(artifactDir, { recursive: true, force: true });
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('DSH Cordis adapter injects workspace, runs in-process async turn-stopping, and surfaces read-only degradation', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-dsh-'));
  try {
    spawnSync('git', ['init'], { cwd: ws, stdio: 'ignore' });
    fs.mkdirSync(path.join(ws, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'docs', 'architecture.md'), '# Arch\n', 'utf8');
    fs.writeFileSync(
      path.join(ws, 'package.json'),
      JSON.stringify({ name: 't', scripts: { 'lint:boundaries': 'node -e "process.exit(1)"' } }),
      'utf8'
    );
    fs.writeFileSync(path.join(ws, 'index.js'), 'export const x = 1;\n', 'utf8');

    const injected = [];
    const handlers = {};
    const tools = {};

    apply(
      {
        cwd: ws,
        agent: { inject: (msg) => injected.push(msg) },
        on: (evt, fn) => {
          handlers[evt] = fn;
        },
        tools: {
          register: (tool) => {
            tools[tool.name] = tool;
          },
        },
      },
      { cwd: ws }
    );

    assert.equal(injected.length, 1);
    assert.match(injected[0], /docs\/architecture\.md/);

    // Regression: omitted isFreshTurn (undefined) must NOT reset the 2-round circuit breaker
    // even when code edits change contentHash between retries.
    const stop1 = await handlers['agent/turn-stopping']({ sessionId: 's1' });
    assert.equal(stop1.decision, 'continue');
    assert.equal(stop1.count, 1);

    fs.writeFileSync(path.join(ws, 'index.js'), 'export const x = 2;\n', 'utf8');
    const stop2 = await handlers['agent/turn-stopping']({ sessionId: 's1' });
    assert.equal(stop2.decision, 'continue');
    assert.equal(stop2.count, 2);

    fs.writeFileSync(path.join(ws, 'index.js'), 'export const x = 3;\n', 'utf8');
    const stop3 = await handlers['agent/turn-stopping']({ sessionId: 's1' });
    assert.equal(stop3.decision, 'allow');
    assert.equal(stop3.reason, 'max-continues-reached');

    // Contradictory flags (isFreshTurn + isHookRetry) must fail safe and NOT reset the breaker.
    fs.writeFileSync(path.join(ws, 'index.js'), 'export const x = 3.5;\n', 'utf8');
    const stopContradict = await handlers['agent/turn-stopping']({
      sessionId: 's1',
      isFreshTurn: true,
      isHookRetry: true,
    });
    assert.equal(stopContradict.decision, 'allow');
    assert.equal(stopContradict.reason, 'max-continues-reached');

    // Explicit isFreshTurn: true with new edits resets the circuit breaker for a new user turn.
    fs.writeFileSync(path.join(ws, 'index.js'), 'export const x = 4;\n', 'utf8');
    const stopFresh = await handlers['agent/turn-stopping']({ sessionId: 's1', isFreshTurn: true });
    assert.equal(stopFresh.decision, 'continue');
    assert.equal(stopFresh.count, 1);

    // Direct turnPhase enum: 'hook-retry' reaches count 2, then 'fresh-turn' with new edit resets to 1.
    fs.writeFileSync(path.join(ws, 'index.js'), 'export const x = 5;\n', 'utf8');
    const stopRetryEnum = await handlers['agent/turn-stopping']({ sessionId: 's1', turnPhase: 'hook-retry' });
    assert.equal(stopRetryEnum.decision, 'continue');
    assert.equal(stopRetryEnum.count, 2);

    fs.writeFileSync(path.join(ws, 'index.js'), 'export const x = 6;\n', 'utf8');
    const stopFreshEnum = await handlers['agent/turn-stopping']({ sessionId: 's1', turnPhase: 'fresh-turn' });
    assert.equal(stopFreshEnum.decision, 'continue');
    assert.equal(stopFreshEnum.count, 1);

    const degraded = await tools.sdd_review_scope.execute({ cwd: ws });
    assert.equal(degraded.readOnlyMode, 'single-session-degraded');
    assert.match(degraded.isolationHeader, /未启用（宿主不支持/);

    // With host subagents present, sdd_review_scope reports subagent-isolated mode through apply().
    const isolatedTools = {};
    apply(
      {
        subagents: {},
        tools: { register: (t) => { isolatedTools[t.name] = t; } },
      },
      { cwd: ws }
    );
    const isolated = await isolatedTools.sdd_review_scope.execute({ cwd: ws });
    assert.equal(isolated.readOnlyMode, 'subagent-isolated');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('DSH adapter exposes only Cordis { name, apply } seam and caps session stores via LRU eviction', async () => {
  assert.deepEqual(Object.keys(dshAdapterMod).sort(), ['apply', 'name']);

  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-dsh-lru-'));
  try {
    spawnSync('git', ['init'], { cwd: ws, stdio: 'ignore' });
    fs.writeFileSync(
      path.join(ws, 'package.json'),
      JSON.stringify({ name: 'lru-demo', scripts: { 'lint:boundaries': 'node -e "process.exit(1)"' } }),
      'utf8'
    );
    fs.writeFileSync(path.join(ws, 'index.js'), 'export const x = 1;\n', 'utf8');

    const handlers = {};
    apply({ on: (ev, fn) => { handlers[ev] = fn; } }, { cwd: ws, maxSessionStores: 2 });

    // s1 -> count 1, s2 -> count 1, touch s1 -> count 2 (s1 stays hot), s3 -> evicts s2.
    assert.equal((await handlers['agent/turn-stopping']({ sessionId: 's1' })).count, 1);
    assert.equal((await handlers['agent/turn-stopping']({ sessionId: 's2' })).count, 1);
    assert.equal((await handlers['agent/turn-stopping']({ sessionId: 's1' })).count, 2);
    assert.equal((await handlers['agent/turn-stopping']({ sessionId: 's3' })).count, 1);
    // s2 was evicted, so next hit starts fresh at count 1 rather than count 2.
    assert.equal((await handlers['agent/turn-stopping']({ sessionId: 's2' })).count, 1);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('DSH Cordis adapter obeys strict Cordis inject/get service proxy guard', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-dsh-cordis-'));
  try {
    spawnSync('git', ['init'], { cwd: ws, stdio: 'ignore' });
    fs.mkdirSync(path.join(ws, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'docs', 'architecture.md'), '# Arch\n', 'utf8');

    const injected = [];
    const tools = {};
    const services = {
      agent: { inject: (msg) => injected.push(msg) },
      tools: { register: (tool) => { tools[tool.name] = tool; } },
      subagents: undefined,
    };

    const makeGuardedCtx = (allowed = new Set()) =>
      new Proxy(
        {
          on: () => {},
          get: (key) => services[key],
          inject: (deps, cb) => {
            const nextAllowed = new Set([...allowed, ...deps]);
            if (deps.every((d) => services[d] !== undefined)) {
              cb(makeGuardedCtx(nextAllowed));
            }
          },
        },
        {
          get(target, prop, receiver) {
            if (typeof prop === 'string' && prop in services && !allowed.has(prop)) {
              throw new Error(`cannot get property "${prop}" without inject`);
            }
            return Reflect.get(target, prop, receiver);
          },
        }
      );

    // Must NOT throw "cannot get property 'agent' / 'tools' / 'subagents' without inject"
    apply(makeGuardedCtx(), { cwd: ws });
    assert.equal(injected.length, 1);
    assert.ok(tools.sdd_review_scope);

    const res = await tools.sdd_review_scope.execute({ cwd: ws });
    assert.equal(res.readOnlyMode, 'single-session-degraded');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
