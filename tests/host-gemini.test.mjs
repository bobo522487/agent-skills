import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { geminiAdapter } from '../cli/hosts/gemini.mjs';
import { installUpstreamSkills } from '../cli/upstream-skills.mjs';
import { AUTO_INVOKE_SKILLS, CORE_SKILLS, EXTRA_SKILLS, NATIVE_ON_DEMAND_SKILLS, PLANNING_SKILLS } from '../core/contract.mjs';
import { hasFrontmatterKey } from '../core/lib/frontmatter.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('geminiAdapter installs sdd-forge + minimal CORE_SKILLS atomically, supports optional tiers, and doctor verifies health', () => {
  const skillsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-gemini-skills-'));
  const fakeUpstream = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-gemini-upstream-'));
  try {
    const env = { GEMINI_SKILLS_DIR: skillsRoot };

    // Build a deterministic offline fixture of mattpocock/skills layout
    for (const skill of CORE_SKILLS) {
      const cat = skill === 'writing-for-agents' ? 'productivity' : 'engineering';
      const dir = path.join(fakeUpstream, 'skills', cat, skill);
      fs.mkdirSync(path.join(dir, 'agents'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'agents', 'openai.yaml'), 'name: ignored\n', 'utf8');
      const extraFrontmatter = skill === 'implement' ? 'disable-model-invocation: true\n' : '';
      fs.writeFileSync(
        path.join(dir, 'SKILL.md'),
        `---\nname: ${skill}\ndescription: test ${skill}\n${extraFrontmatter}---\n# ${skill}\n`,
        'utf8'
      );
    }
    const grillingDir = path.join(fakeUpstream, 'skills', 'productivity', 'grilling');
    fs.mkdirSync(grillingDir, { recursive: true });
    fs.writeFileSync(path.join(grillingDir, 'SKILL.md'), '---\nname: grilling\n---\n# Grilling\n', 'utf8');

    const dry = geminiAdapter.install(REPO_ROOT, { dryRun: true, env });
    assert.equal(dry.host, 'gemini');
    assert.equal(dry.dryRun, true);
    assert.deepEqual(dry.upstreamSkills, [...CORE_SKILLS]);
    const dryWithTiers = geminiAdapter.install(REPO_ROOT, { dryRun: true, env, withPlanning: true, withExtras: true });
    assert.deepEqual(dryWithTiers.upstreamSkills, [...CORE_SKILLS, ...PLANNING_SKILLS, ...EXTRA_SKILLS]);
    assert.equal(fs.existsSync(dry.targetDir), false);

    const beforeDoc = geminiAdapter.doctor(env);
    assert.equal(beforeDoc.skillInstalled, false);
    assert.equal(beforeDoc.upstreamSkillsInstalled, false);
    assert.equal(beforeDoc.healthy, false);
    assert.equal(beforeDoc.upstreamSkillIssues.length, CORE_SKILLS.length);

    const res = geminiAdapter.install(REPO_ROOT, { env, upstreamSourceDir: fakeUpstream });
    assert.equal(res.host, 'gemini');
    assert.equal(res.installed, true);
    assert.equal(res.skillName, 'sdd-forge');
    assert.deepEqual(res.upstreamSkills, [...CORE_SKILLS]);

    // Verify native on-demand skills are installed with disable-model-invocation: true preserved
    assert.deepEqual(res.nativeOnDemandSkills, [...NATIVE_ON_DEMAND_SKILLS]);
    for (const nativeSkill of NATIVE_ON_DEMAND_SKILLS) {
      const nativeFile = path.join(skillsRoot, nativeSkill, 'SKILL.md');
      assert.equal(fs.existsSync(nativeFile), true, `${nativeSkill} should be installed`);
      assert.equal(hasFrontmatterKey(fs.readFileSync(nativeFile, 'utf8'), 'disable-model-invocation'), true);
    }

    // Verify self-contained grill-with-docs bundling and agents/openai.yaml exclusion
    assert.equal(fs.existsSync(path.join(skillsRoot, 'grill-with-docs', 'references', 'grilling.md')), true);
    assert.equal(fs.existsSync(path.join(skillsRoot, 'grill-with-docs', 'references', 'domain-modeling.md')), true);
    assert.equal(fs.existsSync(path.join(skillsRoot, 'implement', 'agents')), false);

    const healthyDoc = geminiAdapter.doctor(env);
    assert.equal(healthyDoc.skillInstalled, true);
    assert.equal(healthyDoc.upstreamSkillsInstalled, true);
    assert.equal(healthyDoc.healthy, true);
    assert.deepEqual(healthyDoc.missingFiles, []);
    assert.deepEqual(healthyDoc.disallowedMjsFiles, []);
    assert.deepEqual(healthyDoc.upstreamSkillIssues, []);

    const runScope = spawnSync(
      process.execPath,
      [path.join(res.targetDir, 'scripts', 'review-scope.js'), '--cwd', REPO_ROOT],
      { encoding: 'utf8' }
    );
    assert.equal(runScope.status, 0, runScope.stderr);
    const scopeOut = JSON.parse(runScope.stdout);
    assert.equal(typeof scopeOut.complexity, 'number');
    assert.ok(['single-axis', 'dual-axis', 'dual-axis-high-risk'].includes(scopeOut.route));

    const cliDoc = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'cli', 'index.mjs'), 'doctor', '--host', 'gemini', '--json'],
      { encoding: 'utf8', env: { ...process.env, GEMINI_SKILLS_DIR: skillsRoot } }
    );
    assert.equal(cliDoc.status, 0, cliDoc.stderr);
    const parsedDoc = JSON.parse(cliDoc.stdout);
    assert.equal(parsedDoc.hosts.length, 1);
    assert.equal(parsedDoc.hosts[0].host, 'gemini');
    assert.equal(parsedDoc.hosts[0].healthy, true);

    // Detect unpatched AUTO_INVOKE_SKILLS and leaked .mjs
    fs.writeFileSync(
      path.join(skillsRoot, 'implement', 'SKILL.md'),
      '---\nname: implement\ndisable-model-invocation: true\n---\n',
      'utf8'
    );
    fs.writeFileSync(path.join(res.targetDir, 'scripts', 'leak.mjs'), 'export {};\n', 'utf8');
    const brokenDoc = geminiAdapter.doctor(env);
    assert.equal(brokenDoc.skillInstalled, false);
    assert.equal(brokenDoc.upstreamSkillsInstalled, false);
    assert.equal(brokenDoc.healthy, false);
    assert.deepEqual(brokenDoc.disallowedMjsFiles, ['scripts/leak.mjs']);
    assert.equal(brokenDoc.upstreamSkillIssues.length, 1);
    assert.equal(brokenDoc.upstreamSkillIssues[0].skill, 'implement');
    assert.equal(brokenDoc.upstreamSkillIssues[0].status, 'unpatched');

    // Phase-1 pre-validation: missing upstream skill aborts before mutating any destination dir
    const partialRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-gemini-partial-'));
    const partialUpstream = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-gemini-partial-up-'));
    try {
      const onlyOne = path.join(partialUpstream, 'skills', 'engineering', CORE_SKILLS[0]);
      fs.mkdirSync(onlyOne, { recursive: true });
      fs.writeFileSync(path.join(onlyOne, 'SKILL.md'), '---\nname: x\n---\n', 'utf8');
      assert.throws(
        () => installUpstreamSkills({ transport: 'git', skillsRoot: partialRoot, upstreamSourceDir: partialUpstream }),
        /Upstream skill\(s\) not found/
      );
      assert.deepEqual(fs.readdirSync(partialRoot), []);
    } finally {
      fs.rmSync(partialRoot, { recursive: true, force: true });
      fs.rmSync(partialUpstream, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(skillsRoot, { recursive: true, force: true });
    fs.rmSync(fakeUpstream, { recursive: true, force: true });
  }
});
