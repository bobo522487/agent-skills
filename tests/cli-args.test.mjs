import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as antigravityRuntimeMod from '../adapters/antigravity/lib/runtime.mjs';
import * as antigravityHostMod from '../cli/hosts/antigravity.mjs';
import * as dshHostMod from '../cli/hosts/dsh.mjs';
import * as claudeHostMod from '../cli/hosts/claude.mjs';
import * as codexHostMod from '../cli/hosts/codex.mjs';
import * as workbuddyHostMod from '../cli/hosts/workbuddy.mjs';
import * as cursorHostMod from '../cli/hosts/cursor.mjs';
import * as geminiHostMod from '../cli/hosts/gemini.mjs';
const { antigravityAdapter } = antigravityHostMod;
const { dshAdapter } = dshHostMod;
const { geminiAdapter } = geminiHostMod;
import { CliUsageError, parseCliArgs, resolveSelectedHosts, scaffoldWorkspace } from '../cli/index.mjs';
import { AUTO_INVOKE_SKILLS, CORE_SKILLS } from '../core/contract.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('scaffoldWorkspace writes 3 templates to git root from nested subdir and is idempotent', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-cli-init-'));
  try {
    spawnSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
    const sub = path.join(dir, 'packages', 'app');
    fs.mkdirSync(sub, { recursive: true });

    const r1 = await scaffoldWorkspace(sub);
    assert.equal(r1.actions.filter((a) => a.status === 'add').length, 3);
    assert.equal(fs.existsSync(path.join(dir, 'docs', 'constitution.md')), true);

    fs.writeFileSync(path.join(dir, 'docs', 'architecture.md'), 'CUSTOM\n', 'utf8');
    const r2 = await scaffoldWorkspace(sub);
    assert.equal(r2.actions.every((a) => a.status === 'skip'), true);
    assert.equal(fs.readFileSync(path.join(dir, 'docs', 'architecture.md'), 'utf8'), 'CUSTOM\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('scaffoldWorkspace creates, appends, updates, and safely guards AGENTS.md / CLAUDE.md managed blocks', async () => {
  const dirFresh = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-agents-fresh-'));
  const dirExisting = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-agents-existing-'));
  const dirClaude = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-agents-claude-'));
  const dirBoth = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-agents-both-'));
  const dirBroken = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-agents-broken-'));
  try {
    for (const d of [dirFresh, dirExisting, dirClaude, dirBoth, dirBroken]) {
      spawnSync('git', ['init'], { cwd: d, stdio: 'ignore' });
    }

    // 1. Fresh repo: would-add -> add -> idempotent skip
    const dryFresh = await scaffoldWorkspace(dirFresh, { dryRun: true });
    assert.equal(dryFresh.agentsGuide.status, 'would-add');
    assert.equal(fs.existsSync(path.join(dirFresh, 'AGENTS.md')), false);

    const added = await scaffoldWorkspace(dirFresh);
    assert.equal(added.agentsGuide.status, 'add');
    const freshContent = fs.readFileSync(path.join(dirFresh, 'AGENTS.md'), 'utf8');
    assert.match(freshContent, /REPLACE_ME/);
    assert.match(freshContent, /<!-- sdd-forge:start -->/);
    assert.match(freshContent, /<!-- sdd-forge:end -->/);

    const skipFresh = await scaffoldWorkspace(dirFresh);
    assert.equal(skipFresh.agentsGuide.status, 'skip');

    // CRLF line endings (Windows git checkout) remain idempotent
    fs.writeFileSync(path.join(dirFresh, 'AGENTS.md'), freshContent.replace(/\r?\n/g, '\r\n'), 'utf8');
    const skipFreshCrlf = await scaffoldWorkspace(dirFresh);
    assert.equal(skipFreshCrlf.agentsGuide.status, 'skip');

    // 2. Existing AGENTS.md without markers: would-append -> append -> idempotent skip -> in-place update
    const existingPath = path.join(dirExisting, 'AGENTS.md');
    fs.writeFileSync(existingPath, '# My Repo Guide\n- Custom rule', 'utf8');

    const dryAppend = await scaffoldWorkspace(dirExisting, { dryRun: true });
    assert.equal(dryAppend.agentsGuide.status, 'would-append');
    assert.equal(fs.realpathSync.native(dryAppend.agentsGuide.file), fs.realpathSync.native(existingPath));
    assert.equal(fs.readFileSync(existingPath, 'utf8'), '# My Repo Guide\n- Custom rule');

    const appended = await scaffoldWorkspace(dirExisting);
    assert.equal(appended.agentsGuide.status, 'append');
    const appendedText = fs.readFileSync(existingPath, 'utf8');
    assert.ok(appendedText.startsWith('# My Repo Guide\n- Custom rule\n\n<!-- sdd-forge:start -->'));
    assert.equal(appendedText.includes('REPLACE_ME'), false);

    const skipAppended = await scaffoldWorkspace(dirExisting);
    assert.equal(skipAppended.agentsGuide.status, 'skip');

    // Simulate outdated managed block with user content before & after
    fs.writeFileSync(
      existingPath,
      '# My Repo Guide\n\n<!-- sdd-forge:start -->\nold content\n<!-- sdd-forge:end -->\n\n## Footer\n',
      'utf8'
    );
    const dryUpdate = await scaffoldWorkspace(dirExisting, { dryRun: true });
    assert.equal(dryUpdate.agentsGuide.status, 'would-update');
    const updated = await scaffoldWorkspace(dirExisting);
    assert.equal(updated.agentsGuide.status, 'update');
    const updatedText = fs.readFileSync(existingPath, 'utf8');
    assert.ok(updatedText.startsWith('# My Repo Guide\n\n<!-- sdd-forge:start -->'));
    assert.ok(updatedText.endsWith('<!-- sdd-forge:end -->\n\n## Footer\n'));
    assert.equal(updatedText.includes('old content'), false);

    // 3. Existing CLAUDE.md only: appends to CLAUDE.md without creating AGENTS.md
    const claudePath = path.join(dirClaude, 'CLAUDE.md');
    fs.writeFileSync(claudePath, '# Existing Claude Guide\n', 'utf8');
    const claudeRes = await scaffoldWorkspace(dirClaude);
    assert.equal(claudeRes.agentsGuide.status, 'append');
    assert.equal(fs.realpathSync.native(claudeRes.agentsGuide.file), fs.realpathSync.native(claudePath));
    assert.equal(fs.existsSync(path.join(dirClaude, 'AGENTS.md')), false);
    assert.match(fs.readFileSync(claudePath, 'utf8'), /<!-- sdd-forge:start -->/);

    // 4. Both AGENTS.md and CLAUDE.md exist: only updates AGENTS.md
    fs.writeFileSync(path.join(dirBoth, 'AGENTS.md'), '# Agents\n', 'utf8');
    fs.writeFileSync(path.join(dirBoth, 'CLAUDE.md'), '# Claude\n', 'utf8');
    const bothRes = await scaffoldWorkspace(dirBoth);
    assert.equal(bothRes.agentsGuide.status, 'append');
    assert.equal(fs.realpathSync.native(bothRes.agentsGuide.file), fs.realpathSync.native(path.join(dirBoth, 'AGENTS.md')));
    assert.equal(fs.readFileSync(path.join(dirBoth, 'CLAUDE.md'), 'utf8'), '# Claude\n');

    // 5. Malformed half-marker: fail-safe skip without mutating user file
    const brokenPath = path.join(dirBroken, 'AGENTS.md');
    const brokenOriginal = '# Broken\n<!-- sdd-forge:start -->\nuser text\n';
    fs.writeFileSync(brokenPath, brokenOriginal, 'utf8');
    const brokenRes = await scaffoldWorkspace(dirBroken);
    assert.equal(brokenRes.agentsGuide.status, 'skip');
    assert.equal(brokenRes.agentsGuide.reason, 'malformed-markers');
    assert.equal(fs.readFileSync(brokenPath, 'utf8'), brokenOriginal);
  } finally {
    for (const d of [dirFresh, dirExisting, dirClaude, dirBoth, dirBroken]) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }
});

test('host adapters expose uniform install/doctor interface and detect unpatched or missing skills', () => {
  assert.deepEqual(Object.keys(antigravityHostMod), ['antigravityAdapter']);
  assert.deepEqual(Object.keys(dshHostMod), ['dshAdapter']);
  assert.deepEqual(Object.keys(geminiHostMod), ['geminiAdapter']);
  assert.deepEqual(Object.keys(claudeHostMod), ['claudeAdapter']);
  assert.deepEqual(Object.keys(cursorHostMod), ['cursorAdapter']);
  assert.deepEqual(Object.keys(codexHostMod), ['codexAdapter']);
  assert.deepEqual(Object.keys(workbuddyHostMod), ['workbuddyAdapter']);
  assert.equal(resolveSelectedHosts('all').length, 7);
  assert.throws(() => resolveSelectedHosts('unknown'), /Unsupported host/);

  const gemHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-agy-doc-'));
  const emptyGemHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-agy-doc-empty-'));
  try {
    fs.mkdirSync(path.join(gemHome, 'config', 'plugins', 'sdd-forge', '.antigravity-plugin'), { recursive: true });
    fs.writeFileSync(path.join(gemHome, 'config', 'plugins', 'sdd-forge', '.antigravity-plugin', 'plugin.json'), '{}', 'utf8');
    for (const skill of CORE_SKILLS) {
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

    const emptyDoc = antigravityAdapter.doctor({ GEMINI_HOME: emptyGemHome });
    assert.equal(emptyDoc.pluginInstalled, false);
    assert.equal(emptyDoc.autoInvokeHealthy, false);
    assert.deepEqual(
      emptyDoc.skillIssues,
      CORE_SKILLS.map((skill) => ({ skill, status: 'missing' }))
    );

    const dshDoc = dshAdapter.doctor({ DSH_PLUGINS_DIR: gemHome, DSH_HOME: gemHome });
    assert.equal(dshDoc.pluginInstalled, false);
  } finally {
    fs.rmSync(gemHome, { recursive: true, force: true });
    fs.rmSync(emptyGemHome, { recursive: true, force: true });
  }
});

test('cli layer has zero imports from adapters/, antigravity host avoids frontmatter direct import, and runtime drops getSkillCandidateFiles', () => {
  const collectMjsFiles = (dir) => {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...collectMjsFiles(full));
      else if (entry.isFile() && entry.name.endsWith('.mjs')) out.push(full);
    }
    return out;
  };

  const cliFiles = collectMjsFiles(path.join(REPO_ROOT, 'cli'));
  assert.ok(cliFiles.length > 0);
  const adapterImportPatterns = [
    /\b(?:import|export)\b[^;\n]*\bfrom\s*['"][^'"]*adapters\//,
    /\bimport\s*['"][^'"]*adapters\//,
    /\bimport\s*\(\s*['"][^'"]*adapters\//,
  ];
  for (const file of cliFiles) {
    const src = fs.readFileSync(file, 'utf8');
    for (const re of adapterImportPatterns) {
      assert.equal(re.test(src), false, `${path.relative(REPO_ROOT, file)} must not import from adapters/`);
    }
  }

  const agyHostSrc = fs.readFileSync(path.join(REPO_ROOT, 'cli', 'hosts', 'antigravity.mjs'), 'utf8');
  assert.equal(/core\/lib\/frontmatter\.mjs/.test(agyHostSrc), false);
  const geminiHostSrc = fs.readFileSync(path.join(REPO_ROOT, 'cli', 'hosts', 'gemini.mjs'), 'utf8');
  assert.equal(/core\/lib\/frontmatter\.mjs/.test(geminiHostSrc), false);
  assert.equal('getSkillCandidateFiles' in antigravityRuntimeMod, false);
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
    assert.equal('bundleDir' in parsed.results[0], false);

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

test('CLI honors --host=antigravity in doctor, supports --help/--version, and rejects unknown flags with exit 2', () => {
  assert.throws(() => parseCliArgs(['install', '--hosst', 'dsh']), CliUsageError);

  const doc = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'cli', 'index.mjs'), 'doctor', '--host=antigravity'],
    { encoding: 'utf8' }
  );
  assert.equal(doc.status, 0, doc.stderr);
  const parsedDoc = JSON.parse(doc.stdout);
  assert.equal(parsedDoc.hosts.length, 1);
  assert.equal(parsedDoc.hosts[0].host, 'antigravity');

  const help = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'cli', 'index.mjs'), 'install', '--help'],
    { encoding: 'utf8' }
  );
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^Usage:/);

  const ver = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'cli', 'index.mjs'), '--version'],
    { encoding: 'utf8' }
  );
  assert.equal(ver.status, 0);
  assert.match(ver.stdout.trim(), /^\d+\.\d+\.\d+$/);

  const bad = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'cli', 'index.mjs'), 'install', '--hosst', 'dsh'],
    { encoding: 'utf8' }
  );
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /Unknown argument "--hosst"/);
});

test('parseCliArgs enforces strict per-command option contracts and rejects cross-command flags with exit 2', () => {
  // Valid per-command combinations and command-scoped opts shapes.
  const initDefault = parseCliArgs(['init']);
  assert.equal(initDefault.cmd, 'init');
  assert.equal(initDefault.opts.dryRun, false);
  assert.equal('withFast' in initDefault.opts, false);
  assert.equal('host' in initDefault.opts, false);
  assert.equal('profile' in initDefault.opts, false);

  const tmpCwd = path.join(os.tmpdir(), 'sdd-cli-cwd-check');
  const initCwd = parseCliArgs(['init', '--cwd', tmpCwd, '--dry-run']);
  assert.equal(initCwd.opts.cwd, path.resolve(tmpCwd));
  assert.equal(initCwd.opts.dryRun, true);
  assert.equal(parseCliArgs(['init', `--cwd=${tmpCwd}`, '--dry-run']).opts.cwd, path.resolve(tmpCwd));
  assert.equal(parseCliArgs(['init', '--help']).opts.help, true);
  assert.equal(parseCliArgs(['init', '-h']).opts.help, true);
  assert.equal(parseCliArgs(['init', '--version']).opts.version, true);
  assert.equal(parseCliArgs(['init', '-v']).opts.version, true);

  const installFull = parseCliArgs([
    'install',
    '--host',
    'all',
    '--profile',
    'web',
    '--with-planning',
    '--with-extras',
    '--with-deep-modules',
    '--with-fast',
    '--init',
    '--cwd',
    tmpCwd,
    '--dry-run',
  ]);
  assert.equal(installFull.cmd, 'install');
  assert.equal(installFull.opts.host, 'all');
  assert.equal(installFull.opts.profile, 'web');
  assert.equal(installFull.opts.withPlanning, true);
  assert.equal(installFull.opts.withExtras, true);
  assert.equal(installFull.opts.withDeepModules, true);
  assert.equal(installFull.opts.withFast, true);
  assert.equal(installFull.opts.init, true);
  assert.equal(installFull.opts.cwd, path.resolve(tmpCwd));
  assert.equal(installFull.opts.dryRun, true);
  assert.equal(parseCliArgs(['install', '--host', 'antigravity']).opts.host, 'antigravity');
  assert.equal(parseCliArgs(['install', '--host', 'dsh']).opts.host, 'dsh');
  assert.equal(parseCliArgs(['install', '--help']).opts.help, true);
  assert.equal(parseCliArgs(['install', '--version']).opts.version, true);

  const checkDefault = parseCliArgs(['check']);
  assert.equal(checkDefault.cmd, 'check');
  assert.equal(checkDefault.opts.json, false);
  assert.equal(checkDefault.opts.withDiff, false);
  assert.equal(checkDefault.opts.skipGate, false);
  const checkFull = parseCliArgs(['check', '--cwd', tmpCwd, '--json', '--with-diff', '--skip-gate']);
  assert.equal(checkFull.opts.cwd, path.resolve(tmpCwd));
  assert.equal(checkFull.opts.json, true);
  assert.equal(checkFull.opts.withDiff, true);
  assert.equal(checkFull.opts.skipGate, true);
  assert.throws(
    () => parseCliArgs(['check', '--host', 'dsh']),
    (err) => err instanceof CliUsageError && err.exitCode === 2 && /not supported for command "check"/.test(err.message)
  );

  const doctorOpts = parseCliArgs(['doctor', '--host', 'dsh', '--profile', 'alpha']);
  assert.equal(doctorOpts.cmd, 'doctor');
  assert.equal(doctorOpts.opts.host, 'dsh');
  assert.equal(doctorOpts.opts.profile, 'alpha');
  assert.equal('dryRun' in doctorOpts.opts, false);
  assert.equal('init' in doctorOpts.opts, false);
  assert.equal('withFast' in doctorOpts.opts, false);
  assert.equal('cwd' in doctorOpts.opts, false);
  assert.equal(parseCliArgs(['doctor', '--host=antigravity']).opts.host, 'antigravity');
  assert.equal(parseCliArgs(['doctor', '--profile', 'alpha']).opts.profile, 'alpha');
  assert.equal(parseCliArgs(['doctor', '--help']).opts.help, true);
  assert.equal(parseCliArgs(['doctor', '--version']).opts.version, true);

  // Cross-command illegal flags.
  for (const args of [
    ['init', '--with-fast'],
    ['init', '--host', 'dsh'],
    ['init', '--host=dsh'],
    ['init', '--profile', 'foo'],
    ['init', '--with-deep-modules'],
    ['init', '--init'],
  ]) {
    assert.throws(
      () => parseCliArgs(args),
      (err) => err instanceof CliUsageError && err.exitCode === 2 && /not supported for command "init"/.test(err.message),
      `Expected init to reject ${args.join(' ')}`
    );
  }

  for (const args of [
    ['doctor', '--dry-run'],
    ['doctor', '--init'],
    ['doctor', '--with-fast'],
    ['doctor', '--with-deep-modules'],
    ['doctor', '--cwd', '/tmp'],
  ]) {
    assert.throws(
      () => parseCliArgs(args),
      (err) => err instanceof CliUsageError && err.exitCode === 2 && /not supported for command "doctor"/.test(err.message),
      `Expected doctor to reject ${args.join(' ')}`
    );
  }

  // install --cwd requires --init.
  assert.throws(
    () => parseCliArgs(['install', '--cwd', '/tmp']),
    (err) => err instanceof CliUsageError && err.exitCode === 2 && /requires "--init"/.test(err.message)
  );

  // Invalid host values rejected eagerly at CLI contract seam.
  for (const args of [
    ['install', '--host', 'bogus'],
    ['doctor', '--host', 'bogus'],
  ]) {
    assert.throws(
      () => parseCliArgs(args),
      (err) => err instanceof CliUsageError && err.exitCode === 2 && /Unsupported host/.test(err.message)
    );
  }

  // Truly unknown flags, missing/empty values, and unexpected positionals.
  assert.throws(
    () => parseCliArgs(['install', '--hosst', 'dsh']),
    (err) => err instanceof CliUsageError && /Unknown argument "--hosst"/.test(err.message)
  );
  for (const args of [
    ['init', '--cwd'],
    ['init', '--cwd='],
    ['doctor', '--profile', '--host'],
    ['init', 'extra'],
  ]) {
    assert.throws(() => parseCliArgs(args), CliUsageError, `Expected CliUsageError for ${args.join(' ')}`);
  }

  // Real subprocess exit 2 verification.
  for (const [args, pattern] of [
    [['init', '--with-fast'], /not supported for command "init"/],
    [['init', '--host', 'dsh'], /not supported for command "init"/],
    [['doctor', '--dry-run'], /not supported for command "doctor"/],
    [['doctor', '--init'], /not supported for command "doctor"/],
    [['install', '--cwd', '/tmp'], /requires "--init"/],
  ]) {
    const res = spawnSync(process.execPath, [path.join(REPO_ROOT, 'cli', 'index.mjs'), ...args], {
      encoding: 'utf8',
    });
    assert.equal(res.status, 2, `Expected exit 2 for ${args.join(' ')}, got ${res.status}`);
    assert.match(res.stderr, pattern);
    assert.match(res.stderr, /Usage:/);
  }
});
