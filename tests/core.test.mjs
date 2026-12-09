import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  getFrontmatterField,
  hasFrontmatterKey,
  removeFrontmatterKey,
} from '../core/lib/frontmatter.mjs';
import * as gitStatus from '../core/lib/git-status.mjs';
import {
  isEffectiveCodeChange,
  readWorkingTreeSnapshot,
  resolveRepoRoot,
} from '../core/lib/git-status.mjs';
import * as docContractMod from '../core/doc-contract.mjs';
import { CORE_DOCS, TEMPLATE_DOCS, inspectWorkspace, scaffoldDocs } from '../core/doc-contract.mjs';
import * as reviewScopeMod from '../core/review-scope.mjs';
import { computeReviewScope } from '../core/review-scope.mjs';
import * as updateCheckMod from '../core/update-check.mjs';
import {
  clearUpdateCache,
  evaluateUpdateNotice,
  refreshUpdateCache,
  resolveCachePath,
} from '../core/update-check.mjs';
import * as stopGateMod from '../core/stop-gate.mjs';
import { createMemoryStateStore, evaluateStopGate } from '../core/stop-gate.mjs';

function makeTempGitRepo({ withCommit = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-core-test-'));
  spawnSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  spawnSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
  if (withCommit) {
    fs.writeFileSync(path.join(dir, 'README.md'), '# init\n', 'utf8');
    spawnSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    spawnSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  }
  return dir;
}

function encodeUtf16BeBom(text) {
  const le = Buffer.from(text, 'utf16le');
  const be = Buffer.alloc(le.length);
  for (let i = 0; i + 1 < le.length; i += 2) {
    be[i] = le[i + 1];
    be[i + 1] = le[i];
  }
  return Buffer.concat([Buffer.from([0xfe, 0xff]), be]);
}

test('module export surfaces stay minimal and isEffectiveCodeChange filters lockfiles and docs', () => {
  assert.deepEqual(Object.keys(gitStatus).sort(), [
    'isEffectiveCodeChange',
    'readWorkingTreeSnapshot',
    'resolveRepoRoot',
  ]);
  assert.deepEqual(Object.keys(reviewScopeMod).sort(), [
    'ROUTE_THRESHOLDS',
    'computeReviewScope',
  ]);
  assert.deepEqual(Object.keys(docContractMod).sort(), [
    'CORE_DOCS',
    'TEMPLATE_DOCS',
    'formatWorkspaceNotice',
    'inspectWorkspace',
    'scaffoldDocs',
  ]);
  assert.deepEqual(Object.keys(stopGateMod).sort(), [
    'createMemoryStateStore',
    'evaluateStopGate',
  ]);
  assert.deepEqual(Object.keys(updateCheckMod).sort(), [
    'clearUpdateCache',
    'evaluateUpdateNotice',
    'refreshUpdateCache',
    'resolveCachePath',
  ]);

  assert.equal(isEffectiveCodeChange('package-lock.json'), false);
  assert.equal(isEffectiveCodeChange('pnpm-lock.yaml'), false);
  assert.equal(isEffectiveCodeChange('dist/app.min.js'), false);
  assert.equal(isEffectiveCodeChange('docs/architecture.md'), false);
  assert.equal(isEffectiveCodeChange('.scratch/feat/spec.md'), false);
  assert.equal(isEffectiveCodeChange('src/index.ts'), true);
});

test('frontmatter parser removes single-line and multiline keys cleanly without sed', () => {
  const sample = '---\nname: implement\ndisable-model-invocation: true\ndescription: Run impl\n---\n# Body\n';
  assert.equal(hasFrontmatterKey(sample, 'disable-model-invocation'), true);
  assert.equal(getFrontmatterField(sample, 'name'), 'implement');

  const { content, changed } = removeFrontmatterKey(sample, 'disable-model-invocation');
  assert.equal(changed, true);
  assert.equal(hasFrontmatterKey(content, 'disable-model-invocation'), false);
  assert.match(content, /^---\nname: implement\ndescription: Run impl\n---\n# Body\n$/);
});

test('computeReviewScope catches camelCase auth/proto, reports all categories per file, and avoids false positives', async () => {
  const dir = makeTempGitRepo({ withCommit: true });
  try {
    const files = [
      'src/author.ts',
      '.env.example',
      'src/useAuth.ts',
      'src/OAuthClient.ts',
      'api/user.proto',
      'migrations/001_add_oauth.sql',
    ];
    for (const rel of files) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, 'export const v = 1;\n', 'utf8');
    }
    const scope = await computeReviewScope(dir);
    assert.equal(scope.route, 'dual-axis-high-risk');
    assert.deepEqual(
      scope.highRiskHits.map((h) => `${h.category}:${h.file}`).sort(),
      [
        'api-contract:api/user.proto',
        'auth:migrations/001_add_oauth.sql',
        'auth:src/OAuthClient.ts',
        'auth:src/useAuth.ts',
        'db-migration:migrations/001_add_oauth.sql',
      ]
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('review-scope CLI rejects unknown flags', () => {
  const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'core', 'review-scope.mjs');
  const res = spawnSync(process.execPath, [script, '--unknown-flag'], { encoding: 'utf8' });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /Unknown option/);
});

test('readWorkingTreeSnapshot handles UTF-16 LE/BE BOM, Chinese and " b/" paths, binary, and oversized files', async () => {
  const dir = makeTempGitRepo({ withCommit: true });
  try {
    const spacePath = 'src/a b/file.ts';
    fs.mkdirSync(path.join(dir, 'src', 'a b'), { recursive: true });
    fs.writeFileSync(path.join(dir, spacePath), 'export const x = 1;\n', 'utf8');
    spawnSync('git', ['add', spacePath], { cwd: dir, stdio: 'ignore' });
    spawnSync('git', ['commit', '-m', 'add spaced file'], { cwd: dir, stdio: 'ignore' });

    // Tracked edit on a path containing " b/"
    fs.writeFileSync(path.join(dir, spacePath), 'export const x = 2;\n', 'utf8');
    // Untracked Chinese path
    const zhFile = 'src/中文模块.js';
    fs.writeFileSync(path.join(dir, zhFile), 'export const zh = 1;\n', 'utf8');
    // Untracked UTF-16 LE & UTF-16 BE BOM files
    fs.writeFileSync(
      path.join(dir, 'src/utf16le.js'),
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('const a = 1;\nconst b = 2;\n', 'utf16le')])
    );
    fs.writeFileSync(path.join(dir, 'src/utf16be.js'), encodeUtf16BeBom('const c = 3;\n'));
    // Untracked binary and >512 KiB oversized files
    fs.writeFileSync(path.join(dir, 'src/blob.bin'), Buffer.from([1, 0, 2, 3]));
    fs.writeFileSync(path.join(dir, 'src/huge.js'), Buffer.alloc(512 * 1024 + 16, 0x61));
    // Ignored lockfile
    fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n', 'utf8');

    const snap = await readWorkingTreeSnapshot(dir, {
      includeStats: true,
      includeDiff: true,
      includeFingerprint: true,
    });
    assert.equal(snap.ok, true);
    assert.equal(snap.headExists, true);
    assert.equal(snap.hasEffectiveCodeChanges, true);
    assert.deepEqual(snap.ignoredFiles, ['pnpm-lock.yaml']);
    assert.match(snap.contentHash, /^[0-9a-f]{16}$/);

    // 1 (spacePath) + 1 (zhFile) + 2 (utf16le) + 1 (utf16be) + 0 (bin) + 0 (huge)
    assert.deepEqual(snap.stats, { addedLines: 5, deletedLines: 1 });

    const diffByFile = new Map(snap.fileDiffs.map((d) => [d.file, d]));
    assert.equal(diffByFile.get(spacePath)?.category, 'code');
    assert.match(diffByFile.get(spacePath)?.text || '', /\+export const x = 2;/);
    assert.match(diffByFile.get(zhFile)?.text || '', /\+export const zh = 1;/);
    assert.match(diffByFile.get('src/utf16le.js')?.text || '', /\+const b = 2;/);
    assert.match(diffByFile.get('src/utf16be.js')?.text || '', /\+const c = 3;/);
    assert.match(diffByFile.get('src/blob.bin')?.text || '', /Binary file src\/blob\.bin added/);
    assert.match(diffByFile.get('src/huge.js')?.text || '', /skipped: >524288 bytes/);

    // Deterministic fingerprint on unchanged tree
    const snap2 = await readWorkingTreeSnapshot(dir, { includeFingerprint: true });
    assert.equal(snap2.contentHash, snap.contentHash);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('real git mv renames preserve high-risk code renamed to ignored paths across snapshot, review-scope, and stop-gate', async () => {
  const dir = makeTempGitRepo({ withCommit: true });
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src/old.js'), 'export const oldVal = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'src/auth.ts'), 'export function verifyJwt() { return true; }\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'yarn.lock'), '# yarn lock\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 't', scripts: { 'lint:boundaries': 'node -e "process.exit(1)"' } }),
      'utf8'
    );
    spawnSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    spawnSync('git', ['commit', '-m', 'seed'], { cwd: dir, stdio: 'ignore' });

    // Rename high-risk auth.ts -> dist/foo.min.js (ignored destination) and modify it
    spawnSync('git', ['mv', 'src/auth.ts', 'dist/foo.min.js'], { cwd: dir, stdio: 'ignore' });
    fs.appendFileSync(path.join(dir, 'dist/foo.min.js'), 'export const extra = 2;\n', 'utf8');
    // Rename ignored -> ignored (must stay ignored)
    spawnSync('git', ['mv', 'yarn.lock', 'pnpm-lock.yaml'], { cwd: dir, stdio: 'ignore' });

    // Even when ONLY auth.ts -> foo.min.js + lockfile rename exist, stop-gate MUST treat it as effective code change
    const gateRes = await evaluateStopGate({
      cwd: dir,
      stateStore: createMemoryStateStore(),
      commandRunner: async () => ({ status: 1, stdout: '', stderr: 'boundary violation', error: null }),
    });
    assert.equal(gateRes.decision, 'continue');
    assert.equal(gateRes.count, 1);

    // Add normal code rename too
    spawnSync('git', ['mv', 'src/old.js', 'src/new.js'], { cwd: dir, stdio: 'ignore' });
    fs.appendFileSync(path.join(dir, 'src/new.js'), 'export const added = 3;\n', 'utf8');

    const snap = await readWorkingTreeSnapshot(dir, { includeStats: true, includeDiff: true });
    assert.equal(snap.ok, true);
    assert.equal(snap.hasEffectiveCodeChanges, true);
    assert.deepEqual(snap.ignoredFiles, ['pnpm-lock.yaml']);
    assert.equal(snap.stats.addedLines, 2);

    const authRename = snap.entries.find((e) => e.origFile === 'src/auth.ts');
    assert.ok(authRename);
    assert.equal(authRename.file, 'dist/foo.min.js');
    assert.equal(authRename.category, 'ignored');
    assert.equal(authRename.origCategory, 'code');

    const scope = await computeReviewScope(dir, { withDiff: true });
    assert.deepEqual(scope.changedFiles, ['src/auth.ts', 'src/new.js']);
    assert.deepEqual(scope.ignoredFiles, ['pnpm-lock.yaml']);
    assert.equal(scope.addedLines, 2);
    assert.deepEqual(scope.highRiskHits, [{ category: 'auth', file: 'src/auth.ts' }]);
    assert.equal(scope.route, 'dual-axis-high-risk');
    assert.match(scope.diff, /foo\.min\.js/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readWorkingTreeSnapshot deduplicates staged+unstaged diffs without HEAD and handles git add -N', async () => {
  const dir = makeTempGitRepo({ withCommit: false });
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    const dupFile = 'src/dup.js';
    fs.writeFileSync(path.join(dir, dupFile), 'export const a = 1;\n', 'utf8');
    spawnSync('git', ['add', dupFile], { cwd: dir, stdio: 'ignore' });
    fs.writeFileSync(path.join(dir, dupFile), 'export const a = 1;\nexport const b = 2;\n', 'utf8');

    const intentFile = 'src/intent.js';
    fs.writeFileSync(path.join(dir, intentFile), 'export const intent = 1;\n', 'utf8');
    spawnSync('git', ['add', '-N', intentFile], { cwd: dir, stdio: 'ignore' });

    const snap = await readWorkingTreeSnapshot(dir, { includeStats: true, includeDiff: true });
    assert.equal(snap.ok, true);
    assert.equal(snap.headExists, false);
    assert.equal(snap.stats.addedLines, 3);

    const dupDiffs = snap.fileDiffs.filter((d) => d.file === dupFile);
    assert.equal(dupDiffs.length, 1);
    assert.match(dupDiffs[0].text, /\+export const a = 1;/);
    assert.match(dupDiffs[0].text, /\+export const b = 2;/);

    const intentDiffs = snap.fileDiffs.filter((d) => d.file === intentFile);
    assert.equal(intentDiffs.length, 1);
    assert.match(intentDiffs[0].text, /\+export const intent = 1;/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readWorkingTreeSnapshot short-circuits fingerprint probe when no effective code changes exist', async () => {
  const dir = makeTempGitRepo({ withCommit: true });
  try {
    fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'docs/notes.md'), '# note\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'package-lock.json'), '{}\n', 'utf8');

    const snap = await readWorkingTreeSnapshot(dir, { includeFingerprint: true });
    assert.equal(snap.ok, true);
    assert.equal(snap.headExists, null);
    assert.equal(snap.hasEffectiveCodeChanges, false);
    assert.equal(snap.stats, null);
    assert.equal(snap.fileDiffs, null);
    assert.equal(snap.contentHash, '');
    assert.deepEqual(snap.ignoredFiles, ['package-lock.json']);
    assert.equal(snap.entries.length, 1);
    assert.equal(snap.entries[0].category, 'doc');
    assert.equal(snap.entries[0].origFile, null);
    assert.equal(snap.entries[0].origCategory, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readWorkingTreeSnapshot resolves untracked files from nested subdir and refuses to follow external symlinks', async () => {
  const dir = makeTempGitRepo({ withCommit: true });
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-outside-'));
  try {
    const outsideSecret = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(outsideSecret, 'TOP_SECRET_OUTSIDE_REPO\n', 'utf8');

    const nested = path.join(dir, 'packages', 'app');
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(nested, 'widget.js'), 'export const w = 1;\nexport const z = 2;\n', 'utf8');
    fs.symlinkSync(outsideSecret, path.join(dir, 'leak.js'));

    const snap = await readWorkingTreeSnapshot(nested, {
      includeStats: true,
      includeDiff: true,
      includeFingerprint: true,
    });
    assert.equal(snap.ok, true);
    assert.equal(snap.stats.addedLines, 2);
    assert.match(snap.contentHash, /^[0-9a-f]{16}$/);

    const widgetDiff = snap.fileDiffs.find((d) => d.file === 'packages/app/widget.js');
    assert.ok(widgetDiff);
    assert.match(widgetDiff.text, /\+export const z = 2;/);

    const leakDiff = snap.fileDiffs.find((d) => d.file === 'leak.js');
    assert.equal(leakDiff, undefined);
    assert.equal(
      snap.fileDiffs.some((d) => d.text.includes('TOP_SECRET_OUTSIDE_REPO')),
      false
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('readWorkingTreeSnapshot, resolveRepoRoot, and computeReviewScope return explicit failures on non-git dir and timeout', async () => {
  const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-nongit-snap-'));
  const slowRepo = makeTempGitRepo({ withCommit: true });
  const tplDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'shared', 'templates');
  try {
    const snapErr = await readWorkingTreeSnapshot(nonGitDir, { includeStats: true });
    assert.equal(snapErr.ok, false);
    assert.equal(snapErr.reason, 'not-a-git-repo');
    assert.ok(snapErr.message.length > 0);

    const rootErr = await resolveRepoRoot(nonGitDir);
    assert.equal(rootErr.ok, false);
    assert.equal(rootErr.reason, 'not-a-git-repo');

    const scopeErr = await computeReviewScope(nonGitDir);
    assert.equal(scopeErr.error, 'Not a git repository or git unavailable');

    await assert.rejects(() => scaffoldDocs(nonGitDir, tplDir), /init 需要在 Git 仓库内运行/);

    // Valid resolveRepoRoot from nested subdirectory
    const nested = path.join(slowRepo, 'a', 'b');
    fs.mkdirSync(nested, { recursive: true });
    const rootOk = await resolveRepoRoot(nested);
    assert.equal(rootOk.ok, true);
    const realpathNative = fs.realpathSync.native || fs.realpathSync;
    assert.equal(realpathNative(rootOk.repoRoot), realpathNative(slowRepo));

    // Deterministic timeout on git diff via slow textconv driver
    fs.writeFileSync(path.join(slowRepo, '.gitattributes'), 'slow.js diff=slow\n', 'utf8');
    fs.writeFileSync(path.join(slowRepo, 'slow.js'), 'const v = 1;\n', 'utf8');
    spawnSync('git', ['add', '.gitattributes', 'slow.js'], { cwd: slowRepo, stdio: 'ignore' });
    spawnSync('git', ['commit', '-m', 'add slow diff driver'], { cwd: slowRepo, stdio: 'ignore' });
    const nodeBin = process.execPath.replace(/\\/g, '/').replace(/'/g, "'\\''");
    spawnSync(
      'git',
      [
        'config',
        'diff.slow.textconv',
        `cd .. && '${nodeBin}' -e "process.chdir(require('node:os').tmpdir()); setTimeout(() => {}, 600)"`,
      ],
      { cwd: slowRepo, stdio: 'ignore' }
    );
    fs.writeFileSync(path.join(slowRepo, 'slow.js'), 'const v = 2;\n', 'utf8');

    const timeoutSnap = await readWorkingTreeSnapshot(slowRepo, {
      includeDiff: true,
      timeoutMs: 120,
    });
    assert.equal(timeoutSnap.ok, false);
    assert.equal(timeoutSnap.reason, 'timeout');
    assert.ok(timeoutSnap.message.length > 0);
  } finally {
    fs.rmSync(nonGitDir, { recursive: true, force: true });
    await fs.promises.rm(slowRepo, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

test('computeReviewScope ignores lockfiles, scores unique high-risk files, and works without HEAD', async () => {
  const dir = makeTempGitRepo({ withCommit: false });
  try {
    fs.writeFileSync(path.join(dir, 'package-lock.json'), '{\n'.repeat(500), 'utf8');
    fs.writeFileSync(path.join(dir, 'app.js'), 'console.log(1);\n', 'utf8');
    const scope = await computeReviewScope(dir, { withDiff: true, maxDiffLines: 100 });
    assert.equal(scope.headExists, false);
    assert.deepEqual(scope.changedFiles, ['app.js']);
    assert.deepEqual(scope.ignoredFiles, ['package-lock.json']);
    assert.equal(scope.route, 'single-axis');

    // Multi-category high-risk file surfaces both categories while scoring +3 once for the file.
    fs.mkdirSync(path.join(dir, 'migrations'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'migrations', '001_oauth.sql'), 'CREATE TABLE oauth (id INT);\n', 'utf8');
    const hr = await computeReviewScope(dir);
    assert.equal(hr.highRiskHits.length, 2);
    assert.equal(hr.scoreBreakdown.riskScore, 3);
    assert.equal(hr.route, 'dual-axis-high-risk');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('evaluateStopGate covers all 7 state-machine paths, turnPhase transitions, and state clearing via injected commandRunner', async () => {
  const dir = makeTempGitRepo({ withCommit: true });
  const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-nongit-'));
  try {
    // Path 0: missing cwd / bypassReason
    assert.deepEqual(await evaluateStopGate({ cwd: '' }), { decision: 'allow', reason: 'no-workspace' });
    assert.deepEqual(await evaluateStopGate({ cwd: dir, bypassReason: 'agy-fast' }), {
      decision: 'allow',
      bypassed: true,
      bypassReason: 'agy-fast',
    });

    // Path 1 & 2: no-package-json -> no-lint-boundaries-script
    assert.equal((await evaluateStopGate({ cwd: nonGitDir })).reason, 'no-package-json');
    fs.writeFileSync(path.join(nonGitDir, 'package.json'), JSON.stringify({ name: 'x', scripts: {} }), 'utf8');
    assert.equal((await evaluateStopGate({ cwd: nonGitDir })).reason, 'no-lint-boundaries-script');

    // Prepare git repo with lint:boundaries script
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 't', scripts: { 'lint:boundaries': 'echo stub' } }),
      'utf8'
    );
    spawnSync('git', ['add', 'package.json'], { cwd: dir, stdio: 'ignore' });
    spawnSync('git', ['commit', '-m', 'add pkg'], { cwd: dir, stdio: 'ignore' });

    let runCalls = 0;
    let nextRun = { status: 1, stdout: '', stderr: 'layer violation\n', error: null };
    const fakeRunner = async (req) => {
      runCalls += 1;
      if (typeof nextRun === 'function') return nextRun(req);
      return nextRun;
    };

    const store = createMemoryStateStore();
    assert.equal(store.stateful, true);
    assert.equal('persistent' in store, false);

    // Path 3: no-code-changes (lockfile-only) clears prior state and never invokes runner
    store.set({ count: 2, contentHash: 'stale-hash' });
    fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n', 'utf8');
    const lockRes = await evaluateStopGate({ cwd: dir, stateStore: store, commandRunner: fakeRunner });
    assert.equal(lockRes.decision, 'allow');
    assert.equal(lockRes.reason, 'no-code-changes');
    assert.deepEqual(store.get(), { count: 0, contentHash: '' });
    assert.equal(runCalls, 0);
    fs.rmSync(path.join(dir, 'pnpm-lock.yaml'));

    // Path 5: runner-error fails open without incrementing counter
    fs.writeFileSync(path.join(dir, 'index.js'), 'const a = 1;\n', 'utf8');
    const spawnErr = Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
    nextRun = { status: 1, stdout: '', stderr: '', error: spawnErr };
    const errRes = await evaluateStopGate({ cwd: dir, stateStore: store, commandRunner: fakeRunner });
    assert.equal(errRes.decision, 'allow');
    assert.equal(errRes.reason, 'runner-error');
    assert.equal(errRes.error, 'ENOENT');
    assert.deepEqual(store.get(), { count: 0, contentHash: '' });

    // Thrown runner exception also fails open as runner-error
    nextRun = () => {
      throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' });
    };
    const thrownRes = await evaluateStopGate({ cwd: dir, stateStore: store, commandRunner: fakeRunner });
    assert.equal(thrownRes.decision, 'allow');
    assert.equal(thrownRes.reason, 'runner-error');
    assert.equal(thrownRes.error, 'ETIMEDOUT');

    // Path 7a + 4: failed lint increments count; subsequent passed lint clears state
    nextRun = { status: 1, stdout: '', stderr: 'bad import\n', error: null };
    const failOnce = await evaluateStopGate({
      cwd: dir,
      stateStore: store,
      turnPhase: 'fresh-turn',
      commandRunner: fakeRunner,
    });
    assert.equal(failOnce.decision, 'continue');
    assert.equal(failOnce.count, 1);
    assert.match(failOnce.reason, /bad import/);
    assert.equal(store.get().count, 1);

    nextRun = { status: 0, stdout: 'ok\n', stderr: '', error: null };
    const passRes = await evaluateStopGate({
      cwd: dir,
      stateStore: store,
      turnPhase: 'hook-retry',
      commandRunner: fakeRunner,
    });
    assert.equal(passRes.decision, 'allow');
    assert.equal(passRes.reason, 'passed');
    assert.deepEqual(store.get(), { count: 0, contentHash: '' });

    // Path 7a -> 7b: 2 consecutive blocks cap at max-continues-reached; unknown & hook-retry do NOT reset
    nextRun = { status: 1, stdout: '', stderr: 'still broken\n', error: null };
    const b1 = await evaluateStopGate({ cwd: dir, stateStore: store, turnPhase: 'unknown', commandRunner: fakeRunner });
    assert.equal(b1.decision, 'continue');
    assert.equal(b1.count, 1);

    fs.writeFileSync(path.join(dir, 'index.js'), 'const a = 2;\nconst b = 3;\n', 'utf8');
    const b2 = await evaluateStopGate({ cwd: dir, stateStore: store, turnPhase: 'hook-retry', commandRunner: fakeRunner });
    assert.equal(b2.decision, 'continue');
    assert.equal(b2.count, 2);
    assert.notEqual(b1.contentHash, b2.contentHash);

    // Same hash or new edits under 'hook-retry' / 'unknown' stay capped
    fs.writeFileSync(path.join(dir, 'index.js'), 'const a = 3;\n', 'utf8');
    const cappedRetry = await evaluateStopGate({
      cwd: dir,
      stateStore: store,
      turnPhase: 'hook-retry',
      commandRunner: fakeRunner,
    });
    assert.equal(cappedRetry.decision, 'allow');
    assert.equal(cappedRetry.reason, 'max-continues-reached');

    // Fresh turn with SAME contentHash does NOT reset circuit breaker
    const cappedSameHash = await evaluateStopGate({
      cwd: dir,
      stateStore: store,
      turnPhase: 'fresh-turn',
      commandRunner: fakeRunner,
    });
    assert.equal(cappedSameHash.decision, 'allow');
    assert.equal(cappedSameHash.reason, 'max-continues-reached');

    // Fresh turn with NEW edits resets circuit breaker back to count 1
    fs.writeFileSync(path.join(dir, 'index.js'), 'const a = 4;\n', 'utf8');
    const resetRes = await evaluateStopGate({
      cwd: dir,
      stateStore: store,
      turnPhase: 'fresh-turn',
      commandRunner: fakeRunner,
    });
    assert.equal(resetRes.decision, 'continue');
    assert.equal(resetRes.count, 1);

    // Path 6: stateless-retry-guard blocks on fresh-turn/unknown, allows on hook-retry
    const statelessStore = {
      stateful: false,
      get: () => ({ count: 0, contentHash: '' }),
      set: () => {},
      clear: () => {},
    };
    const slFresh = await evaluateStopGate({
      cwd: dir,
      stateStore: statelessStore,
      turnPhase: 'fresh-turn',
      commandRunner: fakeRunner,
    });
    assert.equal(slFresh.decision, 'continue');
    assert.equal(slFresh.count, 1);

    const slRetry = await evaluateStopGate({
      cwd: dir,
      stateStore: statelessStore,
      turnPhase: 'hook-retry',
      commandRunner: fakeRunner,
    });
    assert.equal(slRetry.decision, 'allow');
    assert.equal(slRetry.reason, 'stateless-retry-guard');

    // Omitted stateStore (undefined) has no cross-call persistence -> must trigger stateless-retry-guard on hook-retry
    const omittedRetry = await evaluateStopGate({
      cwd: dir,
      turnPhase: 'hook-retry',
      commandRunner: fakeRunner,
    });
    assert.equal(omittedRetry.decision, 'allow');
    assert.equal(omittedRetry.reason, 'stateless-retry-guard');

    // Non-positive maxContinues falls back to default (2) instead of producing "1/0"
    const fallbackCap = await evaluateStopGate({
      cwd: dir,
      stateStore: createMemoryStateStore(),
      turnPhase: 'fresh-turn',
      maxContinues: 0,
      commandRunner: fakeRunner,
    });
    assert.equal(fallbackCap.decision, 'continue');
    assert.equal(fallbackCap.maxContinues, 2);

    // Non-git dir fails open (hasCodeChanges: true, contentHash: '') and stays capped at 2 blocks even on fresh-turn
    fs.writeFileSync(
      path.join(nonGitDir, 'package.json'),
      JSON.stringify({ name: 'x', scripts: { 'lint:boundaries': 'echo fail' } }),
      'utf8'
    );
    const ngStore = createMemoryStateStore();
    const ng1 = await evaluateStopGate({ cwd: nonGitDir, stateStore: ngStore, turnPhase: 'fresh-turn', commandRunner: fakeRunner });
    const ng2 = await evaluateStopGate({ cwd: nonGitDir, stateStore: ngStore, turnPhase: 'fresh-turn', commandRunner: fakeRunner });
    const ng3 = await evaluateStopGate({ cwd: nonGitDir, stateStore: ngStore, turnPhase: 'fresh-turn', commandRunner: fakeRunner });
    assert.equal(ng1.decision, 'continue');
    assert.equal(ng1.contentHash, '');
    assert.equal(ng2.decision, 'continue');
    assert.equal(ng2.count, 2);
    assert.equal(ng3.decision, 'allow');
    assert.equal(ng3.reason, 'max-continues-reached');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(nonGitDir, { recursive: true, force: true });
  }
});

test('evaluateStopGate selects package manager by packageManager field, lockfiles, and npm fallback', async () => {
  const dir = makeTempGitRepo({ withCommit: true });
  try {
    fs.writeFileSync(path.join(dir, 'index.js'), 'export const v = 1;\n', 'utf8');
    const seen = [];
    const spyRunner = async (req) => {
      seen.push({ bin: req.bin, args: req.args });
      return { status: 0, stdout: '', stderr: '', error: null };
    };

    // 1. Default npm fallback
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 't', scripts: { 'lint:boundaries': 'echo ok' } }),
      'utf8'
    );
    await evaluateStopGate({ cwd: dir, commandRunner: spyRunner });

    // 2. bun.lock -> bun
    fs.writeFileSync(path.join(dir, 'bun.lock'), '', 'utf8');
    await evaluateStopGate({ cwd: dir, commandRunner: spyRunner });
    fs.rmSync(path.join(dir, 'bun.lock'));

    // 3. yarn.lock -> yarn
    fs.writeFileSync(path.join(dir, 'yarn.lock'), '', 'utf8');
    await evaluateStopGate({ cwd: dir, commandRunner: spyRunner });

    // 4. pnpm-lock.yaml takes precedence over yarn.lock
    fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), '', 'utf8');
    await evaluateStopGate({ cwd: dir, commandRunner: spyRunner });

    // 5. packageManager field takes precedence over lockfiles
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 't', packageManager: 'yarn@4.0.0', scripts: { 'lint:boundaries': 'echo ok' } }),
      'utf8'
    );
    await evaluateStopGate({ cwd: dir, commandRunner: spyRunner });

    assert.deepEqual(seen, [
      { bin: 'npm', args: ['run', '-s', 'lint:boundaries'] },
      { bin: 'bun', args: ['run', '--silent', 'lint:boundaries'] },
      { bin: 'yarn', args: ['--silent', 'run', 'lint:boundaries'] },
      { bin: 'pnpm', args: ['run', '--silent', 'lint:boundaries'] },
      { bin: 'yarn', args: ['--silent', 'run', 'lint:boundaries'] },
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('evaluateStopGate real subprocess smoke test executes lint:boundaries end-to-end', async () => {
  const dir = makeTempGitRepo({ withCommit: true });
  try {
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'smoke',
        scripts: { 'lint:boundaries': 'node -e "console.error(\'REAL_BOUNDARY_FAIL\'); process.exit(1)"' },
      }),
      'utf8'
    );
    spawnSync('git', ['add', 'package.json'], { cwd: dir, stdio: 'ignore' });
    spawnSync('git', ['commit', '-m', 'add smoke pkg'], { cwd: dir, stdio: 'ignore' });
    fs.writeFileSync(path.join(dir, 'app.js'), 'export const x = 1;\n', 'utf8');

    const store = createMemoryStateStore();
    const failRes = await evaluateStopGate({ cwd: dir, stateStore: store, turnPhase: 'fresh-turn' });
    assert.equal(failRes.decision, 'continue');
    assert.equal(failRes.count, 1);
    assert.match(failRes.reason, /REAL_BOUNDARY_FAIL/);

    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'smoke', scripts: { 'lint:boundaries': 'node -e "process.exit(0)"' } }),
      'utf8'
    );
    const passRes = await evaluateStopGate({ cwd: dir, stateStore: store, turnPhase: 'hook-retry' });
    assert.equal(passRes.decision, 'allow');
    assert.equal(passRes.reason, 'passed');
    assert.deepEqual(store.get(), { count: 0, contentHash: '' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('evaluateUpdateNotice consolidates env config, 24h staleness, notice formatting, and SemVer prerelease policy', () => {
  const coreSrc = fs.readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'core', 'update-check.mjs'),
    'utf8'
  );
  assert.equal(coreSrc.includes('process.env'), false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-cache-'));
  try {
    const cacheFile = path.join(dir, 'cache.json');
    assert.equal(resolveCachePath({ SDD_FORGE_UPDATE_CACHE: cacheFile }), cacheFile);
    assert.ok(resolveCachePath({}).endsWith(path.join('.sdd-forge', 'update-cache.json')));

    const baseNow = 1_700_000_000_000;

    // 1. Cache miss -> stale: true, no notice
    assert.deepEqual(
      evaluateUpdateNotice({
        currentVersion: '0.8.0',
        env: { SDD_FORGE_UPDATE_CACHE: cacheFile },
        now: baseNow,
      }),
      { disabled: false, stale: true, hasUpdate: false, latest: '', notice: '' }
    );

    // 2. Fresh cache hit with newer stable version
    fs.writeFileSync(cacheFile, JSON.stringify({ checkedAt: baseNow, latest: 'v0.9.0' }), 'utf8');
    assert.deepEqual(
      evaluateUpdateNotice({
        currentVersion: '0.8.0',
        env: { SDD_FORGE_UPDATE_CACHE: cacheFile },
        now: baseNow + 23 * 60 * 60 * 1000,
      }),
      {
        disabled: false,
        stale: false,
        hasUpdate: true,
        latest: 'v0.9.0',
        notice: '[SDD Forge] 发现新版本 v0.9.0（当前 v0.8.0），运行 npx github:bobo522487/agent-skills install 升级。',
      }
    );

    // 3. Custom SDD_FORGE_REPO propagates into formatted notice
    const customRepoRes = evaluateUpdateNotice({
      currentVersion: '0.8.0',
      env: { SDD_FORGE_UPDATE_CACHE: cacheFile, SDD_FORGE_REPO: 'acme/custom-skills' },
      now: baseNow,
    });
    assert.equal(customRepoRes.hasUpdate, true);
    assert.ok(customRepoRes.notice.includes('npx github:acme/custom-skills install'));

    // 4. Expired cache (> 24h) -> stale: true while still formatting available update
    const expiredRes = evaluateUpdateNotice({
      currentVersion: '0.8.0',
      env: { SDD_FORGE_UPDATE_CACHE: cacheFile },
      now: baseNow + 24 * 60 * 60 * 1000 + 1,
    });
    assert.equal(expiredRes.stale, true);
    assert.equal(expiredRes.hasUpdate, true);
    assert.ok(expiredRes.notice.includes('发现新版本 v0.9.0'));

    // 5. Numeric SemVer comparison
    fs.writeFileSync(cacheFile, JSON.stringify({ checkedAt: baseNow, latest: 'v0.10.0' }), 'utf8');
    assert.equal(
      evaluateUpdateNotice({ currentVersion: '0.9.0', env: { SDD_FORGE_UPDATE_CACHE: cacheFile }, now: baseNow }).hasUpdate,
      true
    );

    fs.writeFileSync(cacheFile, JSON.stringify({ checkedAt: baseNow, latest: 'v0.8.0' }), 'utf8');
    assert.deepEqual(
      evaluateUpdateNotice({ currentVersion: '0.8.0', env: { SDD_FORGE_UPDATE_CACHE: cacheFile }, now: baseNow }),
      { disabled: false, stale: false, hasUpdate: false, latest: 'v0.8.0', notice: '' }
    );

    fs.writeFileSync(cacheFile, JSON.stringify({ checkedAt: baseNow, latest: 'v0.7.9' }), 'utf8');
    assert.deepEqual(
      evaluateUpdateNotice({ currentVersion: '0.8.0', env: { SDD_FORGE_UPDATE_CACHE: cacheFile }, now: baseNow }),
      { disabled: false, stale: false, hasUpdate: false, latest: 'v0.7.9', notice: '' }
    );

    // 6. SemVer prerelease policy (FR-002)
    for (const [latest, current] of [
      ['v0.9.0-rc.1', '0.8.0'],
      ['1.0.0-alpha.1', '0.8.0'],
      ['v0.9.0-rc.2', '0.9.0-rc.1'],
    ]) {
      fs.writeFileSync(cacheFile, JSON.stringify({ checkedAt: baseNow, latest }), 'utf8');
      const res = evaluateUpdateNotice({
        currentVersion: current,
        env: { SDD_FORGE_UPDATE_CACHE: cacheFile },
        now: baseNow,
      });
      assert.equal(res.hasUpdate, false, `expected ${latest} vs ${current} not to notify`);
      assert.equal(res.notice, '');
    }

    for (const latest of ['0.9.0', 'v0.9.0']) {
      fs.writeFileSync(cacheFile, JSON.stringify({ checkedAt: baseNow, latest }), 'utf8');
      const res = evaluateUpdateNotice({
        currentVersion: '0.9.0-rc.1',
        env: { SDD_FORGE_UPDATE_CACHE: cacheFile },
        now: baseNow,
      });
      assert.equal(res.hasUpdate, true, `expected ${latest} vs 0.9.0-rc.1 to notify`);
      assert.ok(res.notice.includes('发现新版本'));
      assert.ok(res.notice.includes('当前 v0.9.0-rc.1'));
    }

    fs.writeFileSync(cacheFile, JSON.stringify({ checkedAt: baseNow, latest: 'v0.8.9' }), 'utf8');
    const olderStableRes = evaluateUpdateNotice({
      currentVersion: '0.9.0-rc.1',
      env: { SDD_FORGE_UPDATE_CACHE: cacheFile },
      now: baseNow,
    });
    assert.equal(olderStableRes.hasUpdate, false);
    assert.equal(olderStableRes.notice, '');

    // 7. Malformed / empty versions safely return hasUpdate: false
    for (const badLatest of ['0.9.0.1', '0.9.0-', 'invalid', '']) {
      fs.writeFileSync(cacheFile, JSON.stringify({ checkedAt: baseNow, latest: badLatest }), 'utf8');
      const res = evaluateUpdateNotice({
        currentVersion: '0.8.0',
        env: { SDD_FORGE_UPDATE_CACHE: cacheFile },
        now: baseNow,
      });
      assert.equal(res.hasUpdate, false);
      assert.equal(res.notice, '');
    }
    fs.writeFileSync(cacheFile, JSON.stringify({ checkedAt: baseNow, latest: 'v0.9.0' }), 'utf8');
    for (const badCurrent of ['', 'not-semver']) {
      const res = evaluateUpdateNotice({
        currentVersion: badCurrent,
        env: { SDD_FORGE_UPDATE_CACHE: cacheFile },
        now: baseNow,
      });
      assert.equal(res.hasUpdate, false);
      assert.equal(res.notice, '');
    }

    // 8. Corrupt JSON & non-finite checkedAt mark cache stale
    fs.writeFileSync(cacheFile, '{broken', 'utf8');
    assert.equal(
      evaluateUpdateNotice({ currentVersion: '0.8.0', env: { SDD_FORGE_UPDATE_CACHE: cacheFile }, now: baseNow }).stale,
      true
    );
    fs.writeFileSync(cacheFile, JSON.stringify({ checkedAt: null, latest: 'v0.9.0' }), 'utf8');
    assert.equal(
      evaluateUpdateNotice({ currentVersion: '0.8.0', env: { SDD_FORGE_UPDATE_CACHE: cacheFile }, now: baseNow }).stale,
      true
    );

    // 9. Disable switch skips update evaluation
    fs.writeFileSync(cacheFile, JSON.stringify({ checkedAt: baseNow, latest: 'v0.9.0' }), 'utf8');
    assert.deepEqual(
      evaluateUpdateNotice({
        currentVersion: '0.8.0',
        env: { SDD_FORGE_UPDATE_CACHE: cacheFile, SDD_FORGE_NO_UPDATE_CHECK: '1' },
        now: baseNow,
      }),
      { disabled: true, stale: false, hasUpdate: false, latest: '', notice: '' }
    );

    // 10. clearUpdateCache backward compatibility & idempotency
    clearUpdateCache(cacheFile);
    assert.equal(fs.existsSync(cacheFile), false);
    clearUpdateCache(cacheFile);
    assert.equal(fs.existsSync(cacheFile), false);

    fs.writeFileSync(cacheFile, '{}', 'utf8');
    clearUpdateCache({ SDD_FORGE_UPDATE_CACHE: cacheFile });
    assert.equal(fs.existsSync(cacheFile), false);

    fs.writeFileSync(cacheFile, '{}', 'utf8');
    clearUpdateCache({ cachePath: cacheFile });
    assert.equal(fs.existsSync(cacheFile), false);

    clearUpdateCache('');

    // Explicit invalid cachePath values must be safe no-ops without falling back to env or default ~/.sdd-forge/update-cache.json.
    for (const badCachePath of [null, '', '   ', 123]) {
      fs.writeFileSync(cacheFile, '{}', 'utf8');
      clearUpdateCache({ cachePath: badCachePath, env: { SDD_FORGE_UPDATE_CACHE: cacheFile } });
      assert.equal(fs.existsSync(cacheFile), true, `expected ${String(badCachePath)} not to fall back to env`);

      clearUpdateCache({ cachePath: badCachePath, SDD_FORGE_UPDATE_CACHE: cacheFile });
      assert.equal(fs.existsSync(cacheFile), true, `expected ${String(badCachePath)} not to fall back to top-level env`);
    }

    clearUpdateCache({ cachePath: undefined, env: { SDD_FORGE_UPDATE_CACHE: cacheFile } });
    assert.equal(fs.existsSync(cacheFile), false);

    // Default cache path protection under isolated HOME without mutating process.env.HOME
    const fakeHome = path.join(dir, 'fake-home');
    const defaultCache = path.join(fakeHome, '.sdd-forge', 'update-cache.json');
    fs.mkdirSync(path.dirname(defaultCache), { recursive: true });
    fs.writeFileSync(defaultCache, '{}', 'utf8');
    const updateCheckUrl = pathToFileURL(
      path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'core', 'update-check.mjs')
    ).href;
    const guardChild = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { clearUpdateCache } from ${JSON.stringify(updateCheckUrl)};
for (const v of [null, '', '   ', 123]) clearUpdateCache({ cachePath: v });`,
      ],
      { encoding: 'utf8', env: { HOME: fakeHome, USERPROFILE: fakeHome } }
    );
    assert.equal(guardChild.status, 0, guardChild.stderr);
    assert.equal(fs.existsSync(defaultCache), true, 'explicit invalid cachePath must not delete default cache');

    const clearChild = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { clearUpdateCache } from ${JSON.stringify(updateCheckUrl)}; clearUpdateCache({});`,
      ],
      { encoding: 'utf8', env: { HOME: fakeHome, USERPROFILE: fakeHome } }
    );
    assert.equal(clearChild.status, 0, clearChild.stderr);
    assert.equal(fs.existsSync(defaultCache), false, 'empty object should still resolve default cache in isolated HOME');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('refreshUpdateCache uses injected fetchImpl seam with headers, atomic writes, and fail-open error handling', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-refresh-'));
  try {
    const cacheFile = path.join(dir, 'cache.json');
    let capturedUrl = '';
    let capturedInit = null;
    const okFetch = async (url, init) => {
      capturedUrl = url;
      capturedInit = init;
      return {
        ok: true,
        status: 200,
        json: async () => ({ tag_name: 'v0.9.0' }),
      };
    };

    const fixedNow = 1_700_000_000_000;
    const tag = await refreshUpdateCache({
      env: { SDD_FORGE_UPDATE_CACHE: cacheFile, SDD_FORGE_REPO: 'acme/sdd' },
      fetchImpl: okFetch,
      now: fixedNow,
    });
    assert.equal(tag, 'v0.9.0');
    assert.equal(capturedUrl, 'https://api.github.com/repos/acme/sdd/releases/latest');
    assert.equal(capturedInit.headers.Accept, 'application/vnd.github+json');
    assert.equal(capturedInit.headers['User-Agent'], 'sdd-forge-update-checker');
    assert.ok(capturedInit.signal instanceof AbortSignal);

    const prevRaw = fs.readFileSync(cacheFile, 'utf8');
    assert.deepEqual(JSON.parse(prevRaw), { checkedAt: fixedNow, latest: 'v0.9.0' });
    assert.deepEqual(fs.readdirSync(dir), ['cache.json']);

    let capturedTimeoutSignal = null;
    let cancelled404 = false;
    let cancelled500 = false;
    let cancelledSync = false;
    const failureCases = [
      {
        name: 'HTTP 404',
        opts: {
          env: { SDD_FORGE_UPDATE_CACHE: cacheFile },
          fetchImpl: async () => ({
            ok: false,
            status: 404,
            body: {
              cancel: () => {
                cancelled404 = true;
                return Promise.resolve();
              },
            },
          }),
        },
      },
      {
        name: 'HTTP 500',
        opts: {
          env: { SDD_FORGE_UPDATE_CACHE: cacheFile },
          fetchImpl: async () => ({
            ok: false,
            status: 500,
            body: {
              cancel: () => {
                cancelled500 = true;
                return Promise.reject(new Error('stream locked'));
              },
            },
          }),
        },
      },
      {
        name: 'HTTP 502 sync cancel',
        opts: {
          env: { SDD_FORGE_UPDATE_CACHE: cacheFile },
          fetchImpl: async () => ({
            ok: false,
            status: 502,
            body: {
              cancel: () => {
                cancelledSync = true;
              },
            },
          }),
        },
      },
      {
        name: 'HTTP 503 without body',
        opts: {
          env: { SDD_FORGE_UPDATE_CACHE: cacheFile },
          fetchImpl: async () => ({ ok: false, status: 503 }),
        },
      },
      {
        name: 'network error',
        opts: {
          env: { SDD_FORGE_UPDATE_CACHE: cacheFile },
          fetchImpl: async () => {
            throw new Error('ECONNRESET');
          },
        },
      },
      {
        name: 'timeout',
        opts: {
          env: { SDD_FORGE_UPDATE_CACHE: cacheFile },
          timeoutMs: 25,
          fetchImpl: (_url, init) => {
            capturedTimeoutSignal = init.signal;
            return new Promise(() => {});
          },
        },
      },
      {
        name: 'malformed JSON',
        opts: {
          env: { SDD_FORGE_UPDATE_CACHE: cacheFile },
          fetchImpl: async () => ({
            ok: true,
            status: 200,
            json: async () => {
              throw new SyntaxError('bad json');
            },
          }),
        },
      },
      {
        name: 'missing tag_name',
        opts: {
          env: { SDD_FORGE_UPDATE_CACHE: cacheFile },
          fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }),
        },
      },
    ];

    for (const c of failureCases) {
      const res = await refreshUpdateCache(c.opts);
      assert.equal(res, null, `expected null for ${c.name}`);
      assert.equal(fs.readFileSync(cacheFile, 'utf8'), prevRaw, `cache corrupted on ${c.name}`);
      assert.deepEqual(fs.readdirSync(dir), ['cache.json'], `leftover temp file on ${c.name}`);
    }
    assert.equal(capturedTimeoutSignal?.aborted, true);
    assert.equal(cancelled404, true);
    assert.equal(cancelled500, true);
    assert.equal(cancelledSync, true);

    // Timeout timer must stay ref'd until settled so hanging fetchImpl settles even as the sole event-loop task.
    const timeoutCheckUrl = pathToFileURL(
      path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'core', 'update-check.mjs')
    ).href;
    const timeoutChild = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { refreshUpdateCache } from ${JSON.stringify(timeoutCheckUrl)};
const r = await refreshUpdateCache({ cachePath: ${JSON.stringify(cacheFile)}, timeoutMs: 25, fetchImpl: () => new Promise(() => {}) });
process.stdout.write(String(r));`,
      ],
      { encoding: 'utf8' }
    );
    assert.equal(timeoutChild.status, 0, timeoutChild.stderr);
    assert.equal(timeoutChild.stdout, 'null');

    let called = false;
    const guardFetch = async () => {
      called = true;
      return { ok: true, status: 200, json: async () => ({ tag_name: 'v1.0.0' }) };
    };
    assert.equal(
      await refreshUpdateCache({
        env: { SDD_FORGE_UPDATE_CACHE: cacheFile, SDD_FORGE_NO_UPDATE_CHECK: '1' },
        fetchImpl: guardFetch,
      }),
      null
    );
    assert.equal(called, false);

    assert.equal(
      await refreshUpdateCache({
        env: { SDD_FORGE_UPDATE_CACHE: cacheFile, SDD_FORGE_REPO: '../evil' },
        fetchImpl: guardFetch,
      }),
      null
    );
    assert.equal(called, false);
    assert.equal(fs.readFileSync(cacheFile, 'utf8'), prevRaw);

    const dirAsCache = path.join(dir, 'dir-as-cache');
    fs.mkdirSync(dirAsCache);
    assert.equal(await refreshUpdateCache({ cachePath: dirAsCache, fetchImpl: okFetch }), null);
    assert.equal(fs.statSync(dirAsCache).isDirectory(), true);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['cache.json', 'dir-as-cache']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('doc-contract derives CORE_DOCS from TEMPLATE_DOCS and scaffolds idempotently', async () => {
  assert.deepEqual(CORE_DOCS, [
    ...TEMPLATE_DOCS.map((name) => `docs/${name}`),
    'GLOSSARY.md',
  ]);
  const dir = makeTempGitRepo({ withCommit: false });
  const tplDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'shared', 'templates');
  try {
    const r1 = await scaffoldDocs(dir, tplDir);
    assert.equal(r1.actions.filter((a) => a.status === 'add').length, TEMPLATE_DOCS.length);
    const idx = inspectWorkspace(dir);
    assert.equal(idx.docs.length, TEMPLATE_DOCS.length);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readWorkingTreeSnapshot keeps file diffs intact when file content contains diff --git lines', async () => {
  const dir = makeTempGitRepo({ withCommit: true });
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'fixture.js'), 'export const a = 1;\n');
    spawnSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    spawnSync('git', ['commit', '-m', 'add fixture'], { cwd: dir, stdio: 'ignore' });

    fs.writeFileSync(
      path.join(dir, 'src', 'fixture.js'),
      'export const sample = `\ndiff --git a/fake.js b/fake.js\n+++ b/fake.js\n`;\n'
    );

    const snap = await readWorkingTreeSnapshot(dir, { includeDiff: true });
    assert.equal(snap.ok, true);
    assert.equal(snap.fileDiffs.length, 1);
    assert.equal(snap.fileDiffs[0].file, 'src/fixture.js');
    assert.match(snap.fileDiffs[0].text, /diff --git a\/fake\.js b\/fake\.js/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('evaluateStopGate runs .sdd-forge.json multi-command gate fail-fast without package.json', async () => {
  const dir = makeTempGitRepo({ withCommit: true });
  try {
    fs.writeFileSync(
      path.join(dir, '.sdd-forge.json'),
      JSON.stringify({
        gate: [
          ['pytest', '-q'],
          { bin: 'ruff', args: ['check', '.'], label: 'ruff lint' },
          ['mypy', '.'],
        ],
      }),
      'utf8'
    );
    fs.writeFileSync(path.join(dir, 'app.py'), 'print("hi")\n', 'utf8');

    const executed = [];
    const store = createMemoryStateStore();
    const failRes = await evaluateStopGate({
      cwd: dir,
      stateStore: store,
      commandRunner: async ({ bin, args, label }) => {
        executed.push({ bin, args, label });
        if (bin === 'ruff') return { status: 1, stdout: '', stderr: 'E501 line too long', error: null };
        return { status: 0, stdout: 'ok', stderr: '', error: null };
      },
    });

    assert.equal(failRes.decision, 'continue');
    assert.equal(failRes.runner, 'ruff');
    assert.match(failRes.reason, /ruff lint 未通过/);
    assert.match(failRes.reason, /E501 line too long/);
    assert.deepEqual(
      executed.map((e) => e.bin),
      ['pytest', 'ruff']
    );

    const passExecuted = [];
    const passRes = await evaluateStopGate({
      cwd: dir,
      stateStore: store,
      commandRunner: async ({ bin }) => {
        passExecuted.push(bin);
        return { status: 0, stdout: '', stderr: '', error: null };
      },
    });
    assert.equal(passRes.decision, 'allow');
    assert.equal(passRes.reason, 'passed');
    assert.deepEqual(passExecuted, ['pytest', 'ruff', 'mypy']);
    assert.deepEqual(store.get(), { count: 0, contentHash: '' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('evaluateStopGate prefers package.json#sddForge.gate over default lint:boundaries', async () => {
  const dir = makeTempGitRepo({ withCommit: true });
  try {
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'demo',
        scripts: { 'lint:boundaries': 'echo should-not-run' },
        sddForge: {
          gate: [
            ['npm', 'run', 'typecheck'],
            ['npm', 'test'],
          ],
        },
      }),
      'utf8'
    );
    fs.writeFileSync(path.join(dir, 'index.js'), 'export const x = 1;\n', 'utf8');

    const calls = [];
    const res = await evaluateStopGate({
      cwd: dir,
      stateStore: createMemoryStateStore(),
      commandRunner: async ({ bin, args }) => {
        calls.push([bin, ...args]);
        return { status: 0, stdout: '', stderr: '', error: null };
      },
    });

    assert.equal(res.decision, 'allow');
    assert.equal(res.reason, 'passed');
    assert.deepEqual(calls, [
      ['npm', 'run', 'typecheck'],
      ['npm', 'test'],
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('evaluateStopGate prompts to attack shared premise when reaching maxContinues', async () => {
  const dir = makeTempGitRepo({ withCommit: true });
  try {
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 't', scripts: { 'lint:boundaries': 'echo fail' } }),
      'utf8'
    );
    fs.writeFileSync(path.join(dir, 'index.js'), 'export const v = 1;\n', 'utf8');

    const store = createMemoryStateStore();
    const failRunner = async () => ({ status: 1, stdout: '', stderr: 'boundary error', error: null });

    const first = await evaluateStopGate({ cwd: dir, stateStore: store, maxContinues: 2, commandRunner: failRunner });
    assert.equal(first.decision, 'continue');
    assert.match(first.reason, /第 1\/2 次拦截/);

    const second = await evaluateStopGate({ cwd: dir, stateStore: store, maxContinues: 2, commandRunner: failRunner });
    assert.equal(second.decision, 'continue');
    assert.match(second.reason, /第 2\/2 次拦截/);
    assert.match(second.reason, /共享的隐含前提并推翻它/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
