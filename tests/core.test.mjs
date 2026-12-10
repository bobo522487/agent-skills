import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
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
import { CORE_DOCS, TEMPLATE_DOCS } from '../core/contract.mjs';
import * as docContractMod from '../core/doc-contract.mjs';
import { buildWorkspaceNotice, scaffoldDocs } from '../core/doc-contract.mjs';
import * as reviewScopeMod from '../core/review-scope.mjs';
import { computeReviewScope } from '../core/review-scope.mjs';
import * as stopGateMod from '../core/stop-gate.mjs';
import { createMemoryStateStore, evaluateStopGate, scaffoldGateConfig } from '../core/stop-gate.mjs';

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
    'requireRepoRoot',
    'resolveRepoRoot',
  ]);
  assert.deepEqual(Object.keys(reviewScopeMod).sort(), [
    'ROUTE_THRESHOLDS',
    'computeReviewScope',
  ]);
  assert.deepEqual(Object.keys(docContractMod).sort(), [
    'buildWorkspaceNotice',
    'scaffoldDocs',
  ]);
  assert.deepEqual(Object.keys(stopGateMod).sort(), [
    'createMemoryStateStore',
    'evaluateStopGate',
    'scaffoldGateConfig',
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
    assert.deepEqual(await evaluateStopGate({ cwd: '' }), {
      decision: 'allow',
      status: 'no-workspace',
      reason: 'no-workspace',
    });
    assert.deepEqual(await evaluateStopGate({ cwd: dir, bypassReason: 'agy-fast' }), {
      decision: 'allow',
      status: 'bypassed',
      bypassed: true,
      bypassReason: 'agy-fast',
    });

    // Path 1 & 2: no-package-json -> no-lint-boundaries-script (both normalized to status='unconfigured')
    const noPkgRes = await evaluateStopGate({ cwd: nonGitDir });
    assert.equal(noPkgRes.reason, 'no-package-json');
    assert.equal(noPkgRes.status, 'unconfigured');
    fs.writeFileSync(path.join(nonGitDir, 'package.json'), JSON.stringify({ name: 'x', scripts: {} }), 'utf8');
    const noScriptRes = await evaluateStopGate({ cwd: nonGitDir });
    assert.equal(noScriptRes.reason, 'no-lint-boundaries-script');
    assert.equal(noScriptRes.status, 'unconfigured');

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

test('doc-contract derives CORE_DOCS from TEMPLATE_DOCS and scaffolds idempotently', async () => {
  assert.deepEqual(CORE_DOCS, [
    ...TEMPLATE_DOCS.map((name) => `docs/${name}`),
    'GLOSSARY.md',
  ]);
  const dir = makeTempGitRepo({ withCommit: false });
  const tplDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'shared', 'templates');
  try {
    assert.equal(buildWorkspaceNotice(dir), '');
    const r1 = await scaffoldDocs(dir, tplDir);
    assert.equal(r1.actions.filter((a) => a.status === 'add').length, TEMPLATE_DOCS.length);
    const notice = buildWorkspaceNotice(dir);
    for (const name of TEMPLATE_DOCS) {
      assert.ok(notice.includes(`docs/${name}`), `notice must include docs/${name}`);
    }
    assert.equal(r1.gateConfig.status, 'unconfigured');
    assert.equal(typeof r1.bootstrapPrompt, 'string');

    // When package.json has real scripts, scaffoldDocs auto-generates .sdd-forge.json idempotently.
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'demo',
        packageManager: 'pnpm@9.0.0',
        scripts: { typecheck: 'tsc --noEmit', test: 'node --test' },
      }),
      'utf8'
    );
    const r2 = await scaffoldDocs(dir, tplDir);
    assert.equal(r2.gateConfig.status, 'add');
    assert.deepEqual(r2.gateConfig.gate, [
      ['pnpm', 'run', '--silent', 'typecheck'],
      ['pnpm', 'run', '--silent', 'test'],
    ]);
    assert.equal(fs.existsSync(path.join(dir, '.sdd-forge.json')), true);

    const r3 = await scaffoldDocs(dir, tplDir);
    assert.equal(r3.gateConfig.status, 'skip');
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

test('buildWorkspaceNotice surfaces .scratch/handoff.md when present', () => {
  const dir = makeTempGitRepo({ withCommit: false });
  try {
    assert.equal(docContractMod.buildWorkspaceNotice(dir), '');
    fs.mkdirSync(path.join(dir, '.scratch'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.scratch', 'handoff.md'), '# Handoff\n- Next: run check\n', 'utf8');
    const notice = docContractMod.buildWorkspaceNotice(dir);
    assert.match(notice, /\.scratch\/handoff\.md（续接摘要）/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('scaffoldGateConfig lives on core/stop-gate seam and detects runner, dryRun, skip, and unconfigured', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-gate-scaffold-'));
  try {
    // Unconfigured empty repo
    const empty = scaffoldGateConfig(dir);
    assert.equal(empty.status, 'unconfigured');

    // Node repo with pnpm lockfile
    fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'demo', scripts: { typecheck: 'tsc --noEmit', test: 'node --test' } }),
      'utf8'
    );

    const dry = scaffoldGateConfig(dir, { dryRun: true });
    assert.equal(dry.status, 'would-add');
    assert.deepEqual(dry.gate, [
      ['pnpm', 'run', '--silent', 'typecheck'],
      ['pnpm', 'run', '--silent', 'test'],
    ]);
    assert.equal(fs.existsSync(path.join(dir, '.sdd-forge.json')), false);

    const written = scaffoldGateConfig(dir);
    assert.equal(written.status, 'add');
    assert.equal(fs.existsSync(path.join(dir, '.sdd-forge.json')), true);

    const skipped = scaffoldGateConfig(dir);
    assert.equal(skipped.status, 'skip');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('computeReviewScope and evaluateStopGate honor optional precomputed working-tree snapshot', async () => {
  const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-snap-reuse-'));
  try {
    fs.writeFileSync(
      path.join(nonGitDir, '.sdd-forge.json'),
      JSON.stringify({ gate: [['node', '-e', 'process.exit(0)']] }),
      'utf8'
    );

    const syntheticCleanSnap = {
      ok: true,
      headExists: true,
      entries: [],
      ignoredFiles: [],
      hasEffectiveCodeChanges: false,
      stats: { addedLines: 0, deletedLines: 0 },
      fileDiffs: [],
      contentHash: 'precomputed-clean',
    };

    // computeReviewScope succeeds on a non-git dir when given a precomputed snapshot
    const scope = await computeReviewScope(nonGitDir, { snapshot: syntheticCleanSnap });
    assert.equal(scope.error, undefined);
    assert.equal(scope.fileCount, 0);
    assert.equal(scope.route, 'single-axis');

    // evaluateStopGate honors precomputed snapshot without re-scanning git
    let invoked = 0;
    const gateClean = await evaluateStopGate({
      cwd: nonGitDir,
      snapshot: syntheticCleanSnap,
      commandRunner: async () => {
        invoked += 1;
        return { status: 0, stdout: '', stderr: '', error: null };
      },
    });
    assert.equal(gateClean.status, 'no-code-changes');
    assert.equal(invoked, 0);

    const gateDirty = await evaluateStopGate({
      cwd: nonGitDir,
      snapshot: { ...syntheticCleanSnap, hasEffectiveCodeChanges: true, contentHash: 'precomputed-dirty' },
      commandRunner: async () => {
        invoked += 1;
        return { status: 0, stdout: '', stderr: '', error: null };
      },
    });
    assert.equal(gateDirty.status, 'passed');
    assert.equal(gateDirty.contentHash, 'precomputed-dirty');
    assert.equal(invoked, 1);
  } finally {
    fs.rmSync(nonGitDir, { recursive: true, force: true });
  }
});

test('requireRepoRoot resolves git root from nested subdir and throws formatted error outside git repo', async () => {
  const gitDir = makeTempGitRepo({ withCommit: false });
  const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-req-nongit-'));
  try {
    const sub = path.join(gitDir, 'a', 'b');
    fs.mkdirSync(sub, { recursive: true });
    const root = await gitStatus.requireRepoRoot(sub, 'change');
    assert.equal(fs.realpathSync.native(root), fs.realpathSync.native(gitDir));

    await assert.rejects(
      () => gitStatus.requireRepoRoot(nonGitDir, 'init'),
      /init 需要在 Git 仓库内运行/
    );
  } finally {
    fs.rmSync(gitDir, { recursive: true, force: true });
    fs.rmSync(nonGitDir, { recursive: true, force: true });
  }
});
