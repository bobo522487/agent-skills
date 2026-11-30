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
import {
  classifyFile,
  isEffectiveCodeChange,
  isIgnoredFile,
  parsePorcelainZ,
  readUntrackedFile,
  readWorkingTreeDiff,
} from '../core/lib/git-status.mjs';
import { CORE_DOCS, TEMPLATE_DOCS, inspectWorkspace, scaffoldDocs } from '../core/doc-contract.mjs';
import {
  computeReviewScope,
  matchHighRisk,
  parseNumstatZ,
  parseScopeArgs,
  splitGitDiffByFile,
} from '../core/review-scope.mjs';
import { clearUpdateCache, resolveCachePath } from '../core/update-check.mjs';
import {
  createMemoryStateStore,
  detectRunner,
  evaluateStopGate,
  inspectWorkspaceChanges,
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

test('parsePorcelainZ handles renames, spaces, UTF-8, and untracked files', () => {
  const raw = 'M  src/a.js\0R  new name.ts\0old name.ts\0?? docs/中文.md\0';
  const parsed = parsePorcelainZ(raw);
  assert.equal(parsed.length, 3);
  assert.deepEqual(parsed[1], {
    xy: 'R ',
    file: 'new name.ts',
    origFile: 'old name.ts',
    untracked: false,
  });
  assert.equal(parsed[2].untracked, true);
});

test('classifyFile, isIgnoredFile, and isEffectiveCodeChange share single lockfile/doc filtering truth', () => {
  assert.equal(classifyFile('pnpm-lock.yaml'), 'ignored');
  assert.equal(classifyFile('docs/architecture.md'), 'doc');
  assert.equal(classifyFile('src/index.ts'), 'code');
  assert.equal(isIgnoredFile('pnpm-lock.yaml'), true);
  assert.equal(isIgnoredFile('dist/app.min.js'), true);
  assert.equal(isEffectiveCodeChange('package-lock.json'), false);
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

test('splitGitDiffByFile extracts paths with " b/" safely and parseScopeArgs rejects unknown flags', () => {
  const diff = [
    'diff --git a/src/a b/file.ts b/src/a b/file.ts',
    'index 111..222 100644',
    '--- a/src/a b/file.ts',
    '+++ b/src/a b/file.ts',
    '@@ -1 +1 @@',
    '-old',
    '+new',
  ].join('\n');
  const sections = splitGitDiffByFile(diff);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].file, 'src/a b/file.ts');

  assert.throws(() => parseScopeArgs(['--unknown-flag']), /Unknown option/);
});

test('computeReviewScope ignores lockfiles, counts renames once, scores unique high-risk files, and works without HEAD', async () => {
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

    const h1 = (await inspectWorkspaceChanges(dir)).contentHash;
    fs.writeFileSync(path.join(dir, 'index.js'), 'const a = 2;\nconst b = 3;\n', 'utf8');
    const h2 = (await inspectWorkspaceChanges(dir)).contentHash;
    assert.notEqual(h1, h2);

    const r2 = await evaluateStopGate({ cwd: dir, stateStore: store, isFreshTurn: false });
    assert.equal(r2.decision, 'continue');
    assert.equal(r2.count, 2);

    const r3 = await evaluateStopGate({ cwd: dir, stateStore: store, isFreshTurn: false });
    assert.equal(r3.decision, 'allow');
    assert.equal(r3.reason, 'max-continues-reached');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('evaluateStopGate short-circuits on missing lint:boundaries before scanning git', async () => {
  const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-nongit-'));
  try {
    assert.equal((await evaluateStopGate({ cwd: nonGitDir })).reason, 'no-package-json');
    fs.writeFileSync(path.join(nonGitDir, 'package.json'), JSON.stringify({ name: 'x', scripts: {} }), 'utf8');
    assert.equal((await evaluateStopGate({ cwd: nonGitDir })).reason, 'no-lint-boundaries-script');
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

test('readUntrackedFile classifies text, UTF-16 BOM, binary, oversized, and missing files', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-untracked-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'hello', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'u16.txt'),
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('hi\n', 'utf16le')])
    );
    fs.writeFileSync(path.join(dir, 'b.bin'), Buffer.from([1, 0, 2]));
    fs.writeFileSync(path.join(dir, 'big.txt'), 'x'.repeat(64), 'utf8');

    assert.equal((await readUntrackedFile(dir, 'a.txt', 32)).kind, 'text');
    const u16 = await readUntrackedFile(dir, 'u16.txt', 32);
    assert.equal(u16.kind, 'text');
    assert.equal(u16.encoding, 'utf16le');
    assert.equal((await readUntrackedFile(dir, 'b.bin', 32)).kind, 'binary');
    assert.equal((await readUntrackedFile(dir, 'big.txt', 32)).kind, 'oversized');
    assert.equal((await readUntrackedFile(dir, 'nope.txt', 32)).kind, 'missing');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('computeReviewScope counts UTF-16 untracked files, handles Chinese paths, renames, and no-HEAD deduplication', async () => {
  const stat = parseNumstatZ(
    '5\t2\t\x00src/old.js\x00src/new.js\x00100\t0\t\x00yarn.lock\x00pnpm-lock.yaml\x00'
  );
  assert.deepEqual(stat, { added: 5, deleted: 2 });

  const dir = makeTempGitRepo({ withCommit: false });
  try {
    const zhFile = 'src/中文模块.js';
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, zhFile), 'export const a = 1;\n', 'utf8');
    spawnSync('git', ['add', zhFile], { cwd: dir, stdio: 'ignore' });
    fs.writeFileSync(path.join(dir, zhFile), 'export const a = 1;\nexport const b = 2;\n', 'utf8');

    const utf16Content = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('const x = 1;\nconst y = 2;\nconst z = 3;\n', 'utf16le'),
    ]);
    fs.writeFileSync(path.join(dir, 'src/utf16.js'), utf16Content);

    const scope = await computeReviewScope(dir, { withDiff: true });
    assert.deepEqual(scope.changedFiles, ['src/utf16.js', zhFile]);
    assert.match(scope.diff, /src\/中文模块\.js/);
    assert.match(scope.diff, /\+const y = 2;/);
    assert.equal(scope.addedLines, 5);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readWorkingTreeDiff handles repos with and without HEAD', async () => {
  const noHead = makeTempGitRepo({ withCommit: false });
  const withHead = makeTempGitRepo({ withCommit: true });
  try {
    fs.writeFileSync(path.join(noHead, 'a.js'), 'const a = 1;\n', 'utf8');
    spawnSync('git', ['add', 'a.js'], { cwd: noHead, stdio: 'ignore' });
    const r1 = await readWorkingTreeDiff(noHead, { withNumstat: true, withDiff: true });
    assert.equal(r1.headExists, false);
    assert.equal(r1.diffOutputs.length, 2);

    fs.writeFileSync(path.join(withHead, 'README.md'), '# changed\n', 'utf8');
    const r2 = await readWorkingTreeDiff(withHead, { withNumstat: true, withDiff: true });
    assert.equal(r2.headExists, true);
    assert.equal(r2.diffOutputs.length, 1);
  } finally {
    fs.rmSync(noHead, { recursive: true, force: true });
    fs.rmSync(withHead, { recursive: true, force: true });
  }
});

test('doc-contract derives CORE_DOCS from TEMPLATE_DOCS and scaffolds idempotently', () => {
  assert.deepEqual(CORE_DOCS, [
    ...TEMPLATE_DOCS.map((name) => `docs/${name}`),
    'GLOSSARY.md',
  ]);
  const dir = makeTempGitRepo({ withCommit: false });
  const tplDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'shared', 'templates');
  try {
    const r1 = scaffoldDocs(dir, tplDir);
    assert.equal(r1.actions.filter((a) => a.status === 'add').length, TEMPLATE_DOCS.length);
    const idx = inspectWorkspace(dir);
    assert.equal(idx.docs.length, TEMPLATE_DOCS.length);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
