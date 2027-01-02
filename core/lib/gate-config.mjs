// Internal seam for stop-gate configuration resolution, default gate scaffolding,
// glob-based scopedGates matching, and telemetry opt-in detection. Zero external dependencies.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

const NODE_PM_RUNNERS = Object.freeze({
  pnpm: (script) => ['pnpm', 'run', '--silent', script],
  yarn: (script) => ['yarn', '--silent', 'run', script],
  bun: (script) => ['bun', 'run', '--silent', script],
  npm: (script) => ['npm', 'run', '-s', script],
});

const NODE_LOCKFILES = Object.freeze([
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
]);

const NODE_GATE_SCRIPT_CANDIDATES = Object.freeze(['lint:boundaries', 'typecheck', 'lint', 'test']);

async function fileExists(targetPath) {
  try {
    await fsp.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function readJsonFile(filePath) {
  try {
    const parsed = JSON.parse(await fsp.readFile(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function readJsonSafeSync(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function normalizeGateEntry(entry, inheritedFixHint = '') {
  const defaultHint = typeof inheritedFixHint === 'string' ? inheritedFixHint.trim() : '';
  if (Array.isArray(entry) && entry.length > 0 && entry.every((part) => typeof part === 'string')) {
    const bin = entry[0].trim();
    if (!bin) return null;
    const args = entry.slice(1);
    return {
      bin,
      args,
      label: [bin, ...args].join(' '),
      ...(defaultHint ? { fixHint: defaultHint } : {}),
    };
  }
  if (entry && typeof entry === 'object' && typeof entry.bin === 'string' && entry.bin.trim()) {
    const bin = entry.bin.trim();
    const args = Array.isArray(entry.args)
      ? entry.args.filter((part) => typeof part === 'string')
      : [];
    const label =
      typeof entry.label === 'string' && entry.label.trim()
        ? entry.label.trim()
        : [bin, ...args].join(' ');
    const fixHint =
      typeof entry.fixHint === 'string' && entry.fixHint.trim()
        ? entry.fixHint.trim()
        : defaultHint;
    return {
      bin,
      args,
      label,
      ...(fixHint ? { fixHint } : {}),
    };
  }
  return null;
}

function parseGateSpecs(rawGate, inheritedFixHint = '') {
  if (!Array.isArray(rawGate)) return [];
  return rawGate.map((entry) => normalizeGateEntry(entry, inheritedFixHint)).filter(Boolean);
}

function globToRegExp(pattern) {
  const normalized = String(pattern || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  let regex = '^';
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i];
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          regex += '(?:.*/)?';
          i += 2;
        } else {
          regex += '.*';
          i += 1;
        }
      } else {
        regex += '[^/]*';
      }
    } else if (ch === '?') {
      regex += '[^/]';
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
  }
  regex += '$';
  return new RegExp(regex);
}

function parseScopedGates(rawScoped) {
  if (!Array.isArray(rawScoped)) return [];
  const rules = [];
  for (const item of rawScoped) {
    if (!item || typeof item !== 'object') continue;
    const rawPatterns = Array.isArray(item.match)
      ? item.match.filter((p) => typeof p === 'string' && p.trim())
      : typeof item.match === 'string' && item.match.trim()
        ? [item.match.trim()]
        : [];
    if (rawPatterns.length === 0) continue;
    const fixHint = typeof item.fixHint === 'string' ? item.fixHint.trim() : '';
    const specs = parseGateSpecs(item.run, fixHint);
    if (specs.length === 0) continue;
    rules.push({
      matchers: rawPatterns.map(globToRegExp),
      specs,
    });
  }
  return rules;
}

export function resolveMatchingScopedSpecs(scopedRules, changedFiles) {
  if (!scopedRules.length || !changedFiles.length) return [];
  const matched = [];
  const seen = new Set();
  for (const rule of scopedRules) {
    const hits = changedFiles.some((file) => rule.matchers.some((re) => re.test(file)));
    if (!hits) continue;
    for (const spec of rule.specs) {
      const key = JSON.stringify([spec.bin, spec.args]);
      if (seen.has(key)) continue;
      seen.add(key);
      matched.push(spec);
    }
  }
  return matched;
}

function detectNodePackageManagerSync(repoRoot, pkg) {
  const pmField = typeof pkg?.packageManager === 'string' ? pkg.packageManager.split('@')[0] : '';
  if (pmField in NODE_PM_RUNNERS) return pmField;
  for (const [lockfile, pm] of NODE_LOCKFILES) {
    if (fs.existsSync(path.join(repoRoot, lockfile))) return pm;
  }
  return 'npm';
}

function detectDefaultGate(repoRoot) {
  const pkgPath = path.join(repoRoot, 'package.json');
  const pkg = readJsonSafeSync(pkgPath);
  if (pkg?.scripts && typeof pkg.scripts === 'object') {
    const pm = detectNodePackageManagerSync(repoRoot, pkg);
    const makeCmd = NODE_PM_RUNNERS[pm];
    const gate = [];
    for (const script of NODE_GATE_SCRIPT_CANDIDATES) {
      const body = pkg.scripts[script];
      if (typeof body !== 'string' || !body.trim()) continue;
      if (script === 'test' && /no test specified/i.test(body)) continue;
      gate.push(makeCmd(script));
      if (gate.length >= 3) break;
    }
    if (gate.length > 0) return gate;
  }

  const pyprojectPath = path.join(repoRoot, 'pyproject.toml');
  if (fs.existsSync(pyprojectPath) || fs.existsSync(path.join(repoRoot, 'pytest.ini'))) {
    const raw = fs.existsSync(pyprojectPath) ? fs.readFileSync(pyprojectPath, 'utf8') : '';
    const gate = [];
    if (/\[tool\.ruff\b/.test(raw)) gate.push(['ruff', 'check', '.']);
    if (/\[tool\.pytest\b/.test(raw) || fs.existsSync(path.join(repoRoot, 'pytest.ini'))) {
      gate.push(['pytest', '-q']);
    }
    if (gate.length > 0) return gate;
  }

  if (fs.existsSync(path.join(repoRoot, 'Cargo.toml'))) {
    return [
      ['cargo', 'check', '--quiet'],
      ['cargo', 'test', '--quiet'],
    ];
  }

  if (fs.existsSync(path.join(repoRoot, 'go.mod'))) {
    return [['go', 'test', './...']];
  }

  return [];
}

export function scaffoldGateConfig(repoRoot, { dryRun = false } = {}) {
  const configPath = path.join(repoRoot, '.sdd-forge.json');
  const pkg = readJsonSafeSync(path.join(repoRoot, 'package.json'));
  const hasPkgGate = Array.isArray(pkg?.sddForge?.gate) && pkg.sddForge.gate.length > 0;
  if (fs.existsSync(configPath) || hasPkgGate) {
    return { file: configPath, status: 'skip' };
  }

  const gate = detectDefaultGate(repoRoot);
  if (gate.length === 0) {
    return { file: configPath, status: 'unconfigured' };
  }

  if (!dryRun) {
    fs.writeFileSync(configPath, `${JSON.stringify({ gate }, null, 2)}\n`, 'utf8');
  }
  return { file: configPath, status: dryRun ? 'would-add' : 'add', gate };
}

function buildRunnerSpec(pm, script) {
  const cmd = (NODE_PM_RUNNERS[pm] || NODE_PM_RUNNERS.npm)(script);
  return { bin: cmd[0], args: cmd.slice(1) };
}

async function detectRunner(ws, pkg, script = 'lint:boundaries') {
  const pmField = typeof pkg?.packageManager === 'string' ? pkg.packageManager.split('@')[0] : '';
  if (pmField in NODE_PM_RUNNERS) return buildRunnerSpec(pmField, script);

  for (const [lockfile, runner] of NODE_LOCKFILES) {
    if (await fileExists(path.join(ws, lockfile))) return buildRunnerSpec(runner, script);
  }
  return buildRunnerSpec('npm', script);
}

export async function resolveGatePlan(cwd, gateField = 'gate') {
  const field = gateField === 'verify' || gateField === 'fix' ? gateField : 'gate';
  const repoConfig = await readJsonFile(path.join(cwd, '.sdd-forge.json'));
  const repoGate = parseGateSpecs(repoConfig?.[field]);
  const repoScoped = field === 'gate' ? parseScopedGates(repoConfig?.scopedGates) : [];
  if (repoGate.length > 0 || repoScoped.length > 0) {
    return {
      ok: true,
      specs: repoGate,
      scopedRules: repoScoped,
      telemetry: Boolean(repoConfig?.telemetry),
    };
  }

  const pkg = await readJsonFile(path.join(cwd, 'package.json'));
  if (!pkg) {
    return { ok: false, reason: field === 'gate' ? 'no-package-json' : `no-${field}-configured` };
  }

  const pkgGate = parseGateSpecs(pkg?.sddForge?.[field]);
  const pkgScoped = field === 'gate' ? parseScopedGates(pkg?.sddForge?.scopedGates) : [];
  if (pkgGate.length > 0 || pkgScoped.length > 0) {
    return {
      ok: true,
      specs: pkgGate,
      scopedRules: pkgScoped,
      telemetry: Boolean(pkg?.sddForge?.telemetry),
    };
  }

  if (field === 'verify') {
    return { ok: false, reason: 'no-verify-configured' };
  }

  if (!pkg?.scripts || typeof pkg.scripts['lint:boundaries'] !== 'string') {
    return { ok: false, reason: 'no-lint-boundaries-script' };
  }

  const runner = await detectRunner(cwd, pkg);
  return {
    ok: true,
    specs: [{ ...runner, label: 'lint:boundaries' }],
    scopedRules: [],
    telemetry: Boolean(pkg?.sddForge?.telemetry),
  };
}
