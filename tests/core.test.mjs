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
import { CORE_DOCS, TEMPLATE_DOCS, inspectWorkspace, scaffoldDocs } from '../core/doc-contract.mjs';
import * as reviewScopeMod from '../core/review-scope.mjs';
import { computeReviewScope, matchHighRisk, parseScopeArgs } from '../core/review-scope.mjs';
import { clearUpdateCache, resolveCachePath } from '../core/update-check.mjs';
import * as stopGateMod from '../core/stop-gate.mjs';
import {
  createMemoryStateStore,
  detectRunner,
  evaluateStopGate,
  resolveExecBin,
} from '../core/stop-gate.mjs';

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
  assert.equal('isIgnoredFile' in reviewScopeMod, false);
  assert.equal('parseNumstatZ' in reviewScopeMod, false);
  assert.equal('splitGitDiffByFile' in reviewScopeMod, false);
  assert.equal('inspectWorkspaceChanges' in stopGateMod, false);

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

test('matchHighRisk catches camelCase auth/proto, reports all categories per file, and avoids false positives', () => {
  const hits = matchHighRisk([
    'src/author.ts',
    '.env.example',
    'src/useAuth.ts',
    'src/OAuthClient.ts',
    'api/user.proto',
    'migrations/001_add_oauth.sql',
  ]);
  assert.deepEqual(
    hits.map((h) => `${h.category}:${h.file}`),
    [
      '鉴权:src/useAuth.ts',
      '鉴权:src/OAuthClient.ts',
      'API 契约:api/user.proto',
      'DB 迁移:migrations/001_add_oauth.sql',
      '鉴权:migrations/001_add_oauth.sql',
    ]
  );
});

test('parseScopeArgs rejects unknown flags', () => {
  assert.throws(() => parseScopeArgs(['--unknown-flag']), /Unknown option/);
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
    const gateRes = await evaluateStopGate({ cwd: dir, stateStore: createMemoryStateStore() });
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
    assert.deepEqual(scope.highRiskHits, [{ category: '鉴权', file: 'src/auth.ts' }]);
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
    assert.equal(fs.realpathSync(rootOk.repoRoot), fs.realpathSync(slowRepo));

    // Deterministic timeout on git diff via slow textconv driver
    fs.writeFileSync(path.join(slowRepo, '.gitattributes'), 'slow.js diff=slow\n', 'utf8');
    fs.writeFileSync(path.join(slowRepo, 'slow.js'), 'const v = 1;\n', 'utf8');
    spawnSync('git', ['add', '.gitattributes', 'slow.js'], { cwd: slowRepo, stdio: 'ignore' });
    spawnSync('git', ['commit', '-m', 'add slow diff driver'], { cwd: slowRepo, stdio: 'ignore' });
    spawnSync(
      'git',
      ['config', 'diff.slow.textconv', `${process.execPath} -e "setTimeout(() => {}, 3000)"`],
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
    fs.rmSync(slowRepo, { recursive: true, force: true });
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

test('evaluateStopGate ignores lockfile-only changes, hashes 1-line edits, and caps at 2 blocks', async () => {
  const dir = makeTempGitRepo({ withCommit: true });
  try {
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 't', scripts: { 'lint:boundaries': 'node -e "process.exit(1)"' } }),
      'utf8'
    );
    spawnSync('git', ['add', 'package.json'], { cwd: dir, stdio: 'ignore' });
    spawnSync('git', ['commit', '-m', 'add pkg'], { cwd: dir, stdio: 'ignore' });

    // 1. Lockfile-only change must NOT trigger lint:boundaries
    fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n', 'utf8');
    const lockRes = await evaluateStopGate({ cwd: dir, stateStore: createMemoryStateStore() });
    assert.equal(lockRes.decision, 'allow');
    assert.equal(lockRes.reason, 'no-code-changes');

    fs.rmSync(path.join(dir, 'pnpm-lock.yaml'));
    // 2. Failing lint:boundaries blocks at most 2 times even when line count changes
    fs.writeFileSync(path.join(dir, 'index.js'), 'const a = 1;\n', 'utf8');
    const store = createMemoryStateStore();

    const r1 = await evaluateStopGate({ cwd: dir, stateStore: store, isFreshTurn: false });
    assert.equal(r1.decision, 'continue');
    assert.equal(r1.count, 1);

    const h1 = (await readWorkingTreeSnapshot(dir, { includeFingerprint: true })).contentHash;
    fs.writeFileSync(path.join(dir, 'index.js'), 'const a = 2;\nconst b = 3;\n', 'utf8');
    const h2 = (await readWorkingTreeSnapshot(dir, { includeFingerprint: true })).contentHash;
    assert.notEqual(h1, h2);

    const r2 = await evaluateStopGate({ cwd: dir, stateStore: store, isFreshTurn: false });
    assert.equal(r2.decision, 'continue');
    assert.equal(r2.count, 2);
    assert.notEqual(r1.contentHash, r2.contentHash);

    const r3 = await evaluateStopGate({ cwd: dir, stateStore: store, isFreshTurn: false });
    assert.equal(r3.decision, 'allow');
    assert.equal(r3.reason, 'max-continues-reached');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('evaluateStopGate short-circuits on missing lint:boundaries and fails open on non-git dir when script exists', async () => {
  const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-nongit-'));
  try {
    assert.equal((await evaluateStopGate({ cwd: nonGitDir })).reason, 'no-package-json');
    fs.writeFileSync(path.join(nonGitDir, 'package.json'), JSON.stringify({ name: 'x', scripts: {} }), 'utf8');
    assert.equal((await evaluateStopGate({ cwd: nonGitDir })).reason, 'no-lint-boundaries-script');

    // When lint:boundaries exists in a non-git dir, !snap.ok fails open (treats as hasCodeChanges: true, contentHash: '')
    fs.writeFileSync(
      path.join(nonGitDir, 'package.json'),
      JSON.stringify({ name: 'x', scripts: { 'lint:boundaries': 'node -e "process.exit(1)"' } }),
      'utf8'
    );
    const res = await evaluateStopGate({ cwd: nonGitDir, stateStore: createMemoryStateStore() });
    assert.equal(res.decision, 'continue');
    assert.equal(res.count, 1);
    assert.equal(res.contentHash, '');
  } finally {
    fs.rmSync(nonGitDir, { recursive: true, force: true });
  }
});

test('detectRunner resolves packageManager field, lockfiles, and Windows exec names', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-runner-'));
  try {
    assert.equal(detectRunner(dir, { packageManager: 'pnpm@9.0.0' }).bin, 'pnpm');
    fs.writeFileSync(path.join(dir, 'yarn.lock'), '', 'utf8');
    assert.equal(detectRunner(dir, {}).bin, 'yarn');

    assert.equal(resolveExecBin('npm', 'win32'), 'npm.cmd');
    assert.equal(resolveExecBin('pnpm', 'win32'), 'pnpm.cmd');
    assert.equal(resolveExecBin('yarn', 'win32'), 'yarn.cmd');
    assert.equal(resolveExecBin('bun', 'win32'), 'bun.exe');
    assert.equal(resolveExecBin('npm', 'linux'), 'npm');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveCachePath honors SDD_FORGE_UPDATE_CACHE and clearUpdateCache removes file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-cache-'));
  try {
    const target = path.join(dir, 'cache.json');
    assert.equal(resolveCachePath({ SDD_FORGE_UPDATE_CACHE: target }), target);
    fs.writeFileSync(target, '{}', 'utf8');
    clearUpdateCache(target);
    assert.equal(fs.existsSync(target), false);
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
