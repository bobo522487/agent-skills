import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { archiveChangePacket, createChangePacket } from '../core/change-packet.mjs';
import { createMemoryStateStore, evaluateStopGate } from '../core/stop-gate.mjs';

function makeTempGitRepo(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), '# test\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: dir });
  return dir;
}

test('evaluateStopGate runs matching scopedGates and attaches fixHint on failure', async () => {
  const repo = makeTempGitRepo('sdd-scoped-gate-');
  try {
    fs.writeFileSync(
      path.join(repo, '.sdd-forge.json'),
      JSON.stringify(
        {
          gate: [{ bin: 'echo', args: ['global'], label: 'global-check' }],
          scopedGates: [
            {
              match: 'apps/miniprogram/**',
              run: [['pnpm', 'test:mp']],
              fixHint: '请运行 pnpm test:mp 并检查 WXML 编译产物',
            },
            {
              match: 'apps/web/**',
              run: [['pnpm', 'test:web']],
            },
          ],
        },
        null,
        2
      ),
      'utf8'
    );

    const invoked = [];
    const res = await evaluateStopGate({
      cwd: repo,
      stateStore: createMemoryStateStore(),
      turnPhase: 'fresh-turn',
      snapshot: {
        ok: true,
        entries: [{ file: 'apps/miniprogram/pages/index.js', category: 'code' }],
        hasEffectiveCodeChanges: true,
        contentHash: 'abc123',
      },
      commandRunner: async (cmd) => {
        invoked.push([cmd.bin, ...cmd.args].join(' '));
        if (cmd.bin === 'pnpm' && cmd.args[0] === 'test:mp') {
          return { status: 1, stdout: '', stderr: 'wxml compile failed' };
        }
        return { status: 0, stdout: 'ok', stderr: '' };
      },
    });

    assert.deepEqual(invoked, ['echo global', 'pnpm test:mp']);
    assert.equal(res.decision, 'continue');
    assert.equal(res.fixHint, '请运行 pnpm test:mp 并检查 WXML 编译产物');
    assert.match(res.detail, /修复指引：请运行 pnpm test:mp/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('createChangePacket honors .sdd-forge/templates overrides and archiveChangePacket enforces Spec-Anchored spec_target', async () => {
  const repo = makeTempGitRepo('sdd-anchored-');
  try {
    // 1. Custom template override
    const tplDir = path.join(repo, '.sdd-forge', 'templates');
    fs.mkdirSync(tplDir, { recursive: true });
    fs.writeFileSync(
      path.join(tplDir, 'feature-spec.md'),
      '---\nspec_target: "docs/specs/billing.md"\n---\n# Custom Spec: {{name}}\n- Out-of-Scope: none\n- FR-001: WHEN paid, THE SYSTEM SHALL unlock\n- 验收验证命令：`npm test`\n',
      'utf8'
    );

    const created = await createChangePacket(repo, 'billing-v2');
    const specRaw = fs.readFileSync(created.specFile, 'utf8');
    assert.match(specRaw, /# Custom Spec: billing-v2/);

    // Complete all tasks so task gate passes.
    fs.writeFileSync(created.tasksFile, '# Tasks: billing-v2\n- [x] [FR-001] done\n', 'utf8');

    // 2. Target spec does not exist -> missing-target-spec
    const missingRes = await archiveChangePacket(repo, 'billing-v2');
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.reason, 'missing-target-spec');

    // 3. Target spec exists and committed (untouched in working tree) -> stale-target-spec
    fs.mkdirSync(path.join(repo, 'docs', 'specs'), { recursive: true });
    const billingSpec = path.join(repo, 'docs', 'specs', 'billing.md');
    fs.writeFileSync(billingSpec, '# Billing Spec v1\n', 'utf8');
    execFileSync('git', ['add', 'docs/specs/billing.md'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'add billing spec'], { cwd: repo });

    const staleRes = await archiveChangePacket(repo, 'billing-v2');
    assert.equal(staleRes.ok, false);
    assert.equal(staleRes.reason, 'stale-target-spec');

    // 4. Touching target spec unlocks archive cleanly
    fs.writeFileSync(billingSpec, '# Billing Spec v2\n- Added FR-001\n', 'utf8');
    const archived = await archiveChangePacket(repo, 'billing-v2');
    assert.equal(archived.ok, true);
    assert.equal(archived.targetSpec, 'docs/specs/billing.md');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('evaluateStopGate writes .scratch/loop-log.jsonl only when telemetry: true is explicitly opted in', async () => {
  const repoOff = makeTempGitRepo('sdd-telemetry-off-');
  const repoOn = makeTempGitRepo('sdd-telemetry-on-');
  try {
    fs.writeFileSync(
      path.join(repoOff, '.sdd-forge.json'),
      JSON.stringify({ gate: [['echo', 'ok']] }, null, 2),
      'utf8'
    );
    fs.writeFileSync(
      path.join(repoOn, '.sdd-forge.json'),
      JSON.stringify({ gate: [['echo', 'ok']], telemetry: true }, null, 2),
      'utf8'
    );

    const snap = {
      ok: true,
      entries: [{ file: 'src/app.mjs', category: 'code' }],
      hasEffectiveCodeChanges: true,
      contentHash: 'hash-1',
    };

    const resOff = await evaluateStopGate({
      cwd: repoOff,
      stateStore: createMemoryStateStore(),
      turnPhase: 'fresh-turn',
      snapshot: snap,
      commandRunner: async () => ({ status: 0, stdout: 'ok', stderr: '' }),
    });
    assert.equal(resOff.status, 'passed');
    assert.equal(fs.existsSync(path.join(repoOff, '.scratch', 'loop-log.jsonl')), false);

    const resOnFail = await evaluateStopGate({
      cwd: repoOn,
      stateStore: createMemoryStateStore(),
      turnPhase: 'fresh-turn',
      snapshot: snap,
      commandRunner: async () => ({ status: 1, stdout: '', stderr: 'boom' }),
    });
    assert.equal(resOnFail.decision, 'continue');
    const logPath = path.join(repoOn, '.scratch', 'loop-log.jsonl');
    assert.equal(fs.existsSync(logPath), true);
    const lines = fs.readFileSync(logPath, 'utf8').trim().split(/\r?\n/);
    assert.equal(lines.length, 1);
    const entry = JSON.parse(lines[0]);
    assert.equal(entry.status, 'failed');
    assert.equal(entry.decision, 'continue');
    assert.equal(entry.count, 1);
    assert.ok(typeof entry.durationMs === 'number');
  } finally {
    fs.rmSync(repoOff, { recursive: true, force: true });
    fs.rmSync(repoOn, { recursive: true, force: true });
  }
});
