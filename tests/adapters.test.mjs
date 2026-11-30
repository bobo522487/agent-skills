import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { apply, buildReviewPlan, createBoundedSessionStores } from '../adapters/dsh/index.mjs';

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

    // Explicit isFreshTurn: true with new edits resets the circuit breaker for a new user turn.
    fs.writeFileSync(path.join(ws, 'index.js'), 'export const x = 4;\n', 'utf8');
    const stopFresh = await handlers['agent/turn-stopping']({ sessionId: 's1', isFreshTurn: true });
    assert.equal(stopFresh.decision, 'continue');
    assert.equal(stopFresh.count, 1);

    const degraded = await tools.sdd_review_scope.execute({ cwd: ws });
    assert.equal(degraded.readOnlyMode, 'single-session-degraded');
    assert.match(degraded.isolationHeader, /未启用（宿主不支持/);

    const isolated = await buildReviewPlan(ws, { hasReadOnlySubagents: true });
    assert.equal(isolated.readOnlyMode, 'subagent-isolated');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('createBoundedSessionStores caps memory growth via LRU eviction', () => {
  const pool = createBoundedSessionStores(2);
  const s1 = pool.get('s1');
  s1.set({ count: 1, contentHash: 'a' });
  pool.get('s2');
  assert.equal(pool.get('s1').get().count, 1);
  pool.get('s3');
  assert.equal(pool.size, 2);
  assert.equal(pool.get('s2').get().count, 0);
});

test('antigravity session-start --refresh-update fails open on unreachable repo', () => {
  const res = spawnSync(process.execPath, [path.join(REPO_ROOT, 'adapters/antigravity/hooks/session-start.mjs'), '--refresh-update'], {
    encoding: 'utf8',
    env: { ...process.env, SDD_FORGE_REPO: 'invalid/nonexistent-repo-xyz' },
  });
  assert.equal(res.status, 0);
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
