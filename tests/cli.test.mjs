import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { antigravityAdapter, assembleAntigravityBundle } from '../cli/hosts/antigravity.mjs';
import { dshAdapter, installDshHost } from '../cli/hosts/dsh.mjs';
import { resolveSelectedHosts, scaffoldWorkspace } from '../cli/index.mjs';
import { AUTO_INVOKE_SKILLS, patchAndVerifySkills, patchSkillFile } from '../cli/upstream-skills.mjs';
import { hasFrontmatterKey } from '../core/lib/frontmatter.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('scaffoldWorkspace writes 3 templates to git root from nested subdir and is idempotent', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-cli-init-'));
  try {
    spawnSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
    const sub = path.join(dir, 'packages', 'app');
    fs.mkdirSync(sub, { recursive: true });

    const r1 = scaffoldWorkspace(sub);
    assert.equal(r1.actions.filter((a) => a.status === 'add').length, 3);
    assert.equal(fs.existsSync(path.join(dir, 'docs', 'constitution.md')), true);

    fs.writeFileSync(path.join(dir, 'docs', 'architecture.md'), 'CUSTOM\n', 'utf8');
    const r2 = scaffoldWorkspace(sub);
    assert.equal(r2.actions.every((a) => a.status === 'skip'), true);
    assert.equal(fs.readFileSync(path.join(dir, 'docs', 'architecture.md'), 'utf8'), 'CUSTOM\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('patchSkillFile & patchAndVerifySkills strip disable-model-invocation and fail loudly if missing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-cli-patch-'));
  try {
    const file = path.join(dir, 'SKILL.md');
    fs.writeFileSync(
      file,
      '---\nname: implement\ndisable-model-invocation: true\n---\n# Impl\n',
      'utf8'
    );
    const res = patchSkillFile(file);
    assert.equal(res.status, 'patched');
    const updated = fs.readFileSync(file, 'utf8');
    assert.equal(hasFrontmatterKey(updated, 'disable-model-invocation'), false);

    assert.throws(
      () => patchAndVerifySkills(['missing-skill'], () => [path.join(dir, 'nope', 'SKILL.md')]),
      /not found/
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('assembleAntigravityBundle creates self-contained plugin bundle with valid hooks.json', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-bundle-'));
  try {
    assembleAntigravityBundle(REPO_ROOT, out);
    assert.equal(fs.existsSync(path.join(out, '.antigravity-plugin', 'plugin.json')), true);
    assert.equal(fs.existsSync(path.join(out, 'hooks.json')), true);
    assert.equal(fs.existsSync(path.join(out, 'core', 'stop-gate.mjs')), true);
    assert.equal(fs.existsSync(path.join(out, 'rules', 'AGENTS.md')), true);
    assert.equal(fs.existsSync(path.join(out, 'adapters', 'dsh')), false);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test('installDshHost atomically installs core + adapters/dsh + shared', () => {
  const dshRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-dsh-inst-'));
  const prev = process.env.DSH_PLUGINS_DIR;
  process.env.DSH_PLUGINS_DIR = dshRoot;
  try {
    const res = installDshHost(REPO_ROOT);
    assert.equal(res.installed, true);
    assert.equal(fs.existsSync(path.join(res.targetDir, 'adapters', 'dsh', 'index.mjs')), true);
    assert.equal(fs.existsSync(path.join(res.targetDir, 'core', 'review-scope.mjs')), true);
  } finally {
    if (prev === undefined) delete process.env.DSH_PLUGINS_DIR;
    else process.env.DSH_PLUGINS_DIR = prev;
    fs.rmSync(dshRoot, { recursive: true, force: true });
  }
});

test('host adapters expose uniform install/doctor interface and detect unpatched skills', () => {
  assert.equal(resolveSelectedHosts('all').length, 2);
  assert.throws(() => resolveSelectedHosts('unknown'), /Unsupported host/);

  const gemHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-agy-doc-'));
  try {
    fs.mkdirSync(path.join(gemHome, 'config', 'plugins', 'sdd-forge', '.antigravity-plugin'), { recursive: true });
    fs.writeFileSync(path.join(gemHome, 'config', 'plugins', 'sdd-forge', '.antigravity-plugin', 'plugin.json'), '{}', 'utf8');
    for (const skill of AUTO_INVOKE_SKILLS) {
      const dir = path.join(gemHome, 'config', 'skills', skill);
      fs.mkdirSync(dir, { recursive: true });
      const body = skill === 'implement' ? '---\nname: implement\ndisable-model-invocation: true\n---\n' : '---\nname: ok\n---\n';
      fs.writeFileSync(path.join(dir, 'SKILL.md'), body, 'utf8');
    }
    const agyDoc = antigravityAdapter.doctor({ GEMINI_HOME: gemHome });
    assert.equal(agyDoc.pluginInstalled, true);
    assert.equal(agyDoc.autoInvokeHealthy, false);
    assert.equal(agyDoc.skillIssues[0].skill, 'implement');
    assert.equal(agyDoc.skillIssues[0].status, 'unpatched');

    const dshDoc = dshAdapter.doctor({ DSH_PLUGINS_DIR: gemHome });
    assert.equal(dshDoc.pluginInstalled, false);
  } finally {
    fs.rmSync(gemHome, { recursive: true, force: true });
  }
});

// Regression: npm/pnpm install `bin` entries as symlinks (node_modules/.bin/<name>),
// so argv[1] is the link path while import.meta.url is the real path. Comparing them
// with plain path.resolve() returned false and the CLI exited 0 without running.
test('cli runs when invoked through a symlinked bin entry', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-forge-binlink-'));
  try {
    const real = path.join(REPO_ROOT, 'cli', 'index.mjs');
    const link = path.join(tmp, 'sdd-forge');
    fs.symlinkSync(real, link);

    const viaLink = spawnSync(process.execPath, [link, 'install', '--host', 'antigravity', '--dry-run'], {
      encoding: 'utf8',
      env: { ...process.env, SDD_FORGE_NO_UPDATE_CHECK: '1' },
    });
    assert.equal(viaLink.status, 0);
    const parsed = JSON.parse(viaLink.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.results[0].host, 'antigravity');
    assert.equal(parsed.results[0].dryRun, true);

    const viaReal = spawnSync(process.execPath, [real, 'install', '--host', 'antigravity', '--dry-run'], {
      encoding: 'utf8',
      env: { ...process.env, SDD_FORGE_NO_UPDATE_CHECK: '1' },
    });
    assert.equal(viaReal.status, 0);
    const viaRealParsed = JSON.parse(viaReal.stdout);
    assert.equal(viaRealParsed.ok, true);
    assert.equal(viaRealParsed.results[0].host, parsed.results[0].host);
    assert.equal(viaRealParsed.results[0].dryRun, parsed.results[0].dryRun);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
