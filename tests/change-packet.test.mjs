import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as changePacketMod from '../core/change-packet.mjs';
import { buildWorkspaceNotice } from '../core/doc-contract.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(REPO_ROOT, 'cli', 'index.mjs');

function makeTempGitRepo(prefix = 'sdd-change-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  spawnSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

test('core/change-packet exposes minimal 4-export seam, inspects .scratch assets, and validates change names', async () => {
  assert.deepEqual(Object.keys(changePacketMod).sort(), [
    'archiveChangePacket',
    'createChangePacket',
    'inspectScratchAssets',
    'listChangePackets',
  ]);

  const dir = makeTempGitRepo();
  try {
    assert.deepEqual(changePacketMod.inspectScratchAssets(dir), {
      specs: 0,
      tickets: 0,
      hasHandoff: false,
    });
    for (const badName of ['', '../escape', 'a/b', 'archive', 'issues', 'Upper_Case', '-leading']) {
      await assert.rejects(
        () => changePacketMod.createChangePacket(dir, badName),
        /Invalid change name/
      );
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createChangePacket, listChangePackets, archiveChangePacket, and doc-contract exclude archive/', async () => {
  const dir = makeTempGitRepo();
  try {
    const feat = await changePacketMod.createChangePacket(dir, 'add-rate-limit');
    assert.equal(feat.name, 'add-rate-limit');
    assert.equal(feat.kind, 'feature');
    assert.equal(fs.existsSync(feat.specFile), true);
    assert.equal(fs.existsSync(feat.tasksFile), true);
    const featSpec = fs.readFileSync(feat.specFile, 'utf8');
    assert.match(featSpec, /GIVEN|WHEN|THEN/);
    assert.match(featSpec, /异常四态/);

    await assert.rejects(
      () => changePacketMod.createChangePacket(dir, 'add-rate-limit'),
      /already exists/
    );

    const bug = await changePacketMod.createChangePacket(dir, 'fix-token-expiry', { bugfix: true });
    assert.equal(bug.kind, 'bugfix');
    const bugSpec = fs.readFileSync(bug.specFile, 'utf8');
    assert.match(bugSpec, /当前行为/);
    assert.match(bugSpec, /期望行为/);
    assert.match(bugSpec, /不可变行为/);

    const active = await changePacketMod.listChangePackets(dir);
    assert.equal(active.changes.length, 2);
    const rateItem = active.changes.find((c) => c.name === 'add-rate-limit');
    assert.ok(rateItem.tasks.pending > 0);

    // Fail-closed archive when tasks remain unchecked
    const blocked = await changePacketMod.archiveChangePacket(dir, 'add-rate-limit');
    assert.equal(blocked.ok, false);
    assert.equal(blocked.reason, 'pending-tasks');
    assert.ok(blocked.pendingTasks.length > 0);
    assert.equal(fs.existsSync(feat.dir), true);

    // Mark all tasks complete and archive cleanly
    const completedTasks = fs.readFileSync(feat.tasksFile, 'utf8').replaceAll('- [ ]', '- [x]');
    fs.writeFileSync(feat.tasksFile, completedTasks, 'utf8');

    const archived = await changePacketMod.archiveChangePacket(dir, 'add-rate-limit');
    assert.equal(archived.ok, true);
    assert.equal(fs.existsSync(feat.dir), false);
    assert.equal(fs.existsSync(archived.archivedDir), true);
    assert.match(archived.archivedDir, /\.scratch[/\\]archive[/\\]\d{4}-\d{2}-\d{2}-add-rate-limit$/);
    assert.ok(Array.isArray(archived.reconcileChecklist) && archived.reconcileChecklist.length >= 3);

    // Force archive works even with pending tasks
    const forced = await changePacketMod.archiveChangePacket(dir, 'fix-token-expiry', { force: true });
    assert.equal(forced.ok, true);
    assert.equal(fs.existsSync(bug.dir), false);

    // After archiving both, active list is empty and SessionStart notice ignores .scratch/archive/
    const afterAll = await changePacketMod.listChangePackets(dir);
    assert.equal(afterAll.changes.length, 0);
    const notice = buildWorkspaceNotice(dir);
    assert.equal(notice.includes('.scratch/*/spec.md'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sdd-forge change CLI supports new, status, archive, and rejects invalid usage with exit 2', () => {
  const dir = makeTempGitRepo('sdd-change-cli-');
  try {
    const rNew = spawnSync(
      process.execPath,
      [CLI_PATH, 'change', 'new', 'cli-smoke', '--bugfix', '--cwd', dir, '--json'],
      { encoding: 'utf8' }
    );
    assert.equal(rNew.status, 0, rNew.stderr);
    const newJson = JSON.parse(rNew.stdout);
    assert.equal(newJson.name, 'cli-smoke');
    assert.equal(newJson.kind, 'bugfix');

    const rStatus = spawnSync(
      process.execPath,
      [CLI_PATH, 'change', 'status', '--cwd', dir, '--json'],
      { encoding: 'utf8' }
    );
    assert.equal(rStatus.status, 0, rStatus.stderr);
    const statusJson = JSON.parse(rStatus.stdout);
    assert.equal(statusJson.changes.length, 1);

    const rBlocked = spawnSync(
      process.execPath,
      [CLI_PATH, 'change', 'archive', 'cli-smoke', '--cwd', dir],
      { encoding: 'utf8' }
    );
    assert.equal(rBlocked.status, 1);

    const rForced = spawnSync(
      process.execPath,
      [CLI_PATH, 'change', 'archive', 'cli-smoke', '--force', '--cwd', dir, '--json'],
      { encoding: 'utf8' }
    );
    assert.equal(rForced.status, 0, rForced.stderr);
    assert.equal(JSON.parse(rForced.stdout).ok, true);

    const rBad = spawnSync(
      process.execPath,
      [CLI_PATH, 'change', 'unknown-sub'],
      { encoding: 'utf8' }
    );
    assert.equal(rBad.status, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
