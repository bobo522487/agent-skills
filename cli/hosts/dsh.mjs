// DeepSeek Harness (DSH) Cordis plugin installer & doctor diagnostics.
// A DSH bundle only loads when it is registered in a profile's
// `dsh.profile.bundles`; copying files alone is not an installation.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { realpathSafe } from '../../core/lib/entrypoint.mjs';
import { createCommandRunner } from '../lib/command-runner.mjs';
import { copyDir } from '../lib/staging.mjs';

const BUNDLE_NAME = 'sdd-forge';
const DSH_COMMAND_TIMEOUT_MS = 120_000;

function safeRemoveDir(dir, rmSync = fs.rmSync) {
  if (!dir) return;
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup; never mask install or rollback errors.
  }
}

function atomicInstallDir(targetDir, populateFn, { renameSync = fs.renameSync, rmSync = fs.rmSync } = {}) {
  const parentDir = path.dirname(targetDir);
  const suffix = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const tmpDir = `${targetDir}.staging-${suffix}`;
  const bakDir = `${targetDir}.bak-${suffix}`;

  fs.mkdirSync(parentDir, { recursive: true });
  safeRemoveDir(tmpDir, rmSync);
  safeRemoveDir(bakDir, rmSync);

  let backedUp = false;
  try {
    populateFn(tmpDir);
    if (fs.existsSync(targetDir)) {
      renameSync(targetDir, bakDir);
      backedUp = true;
    }
    renameSync(tmpDir, targetDir);
  } catch (err) {
    if (backedUp && fs.existsSync(bakDir) && !fs.existsSync(targetDir)) {
      try {
        renameSync(bakDir, targetDir);
      } catch (rollbackErr) {
        err.message = `${err.message} (rollback failed: ${rollbackErr.message}; backup kept at ${bakDir})`;
        throw err;
      }
    }
    throw err;
  } finally {
    safeRemoveDir(tmpDir, rmSync);
    if (backedUp && fs.existsSync(targetDir)) {
      safeRemoveDir(bakDir, rmSync);
    }
  }
}

export function resolveDshPluginDir(env = process.env) {
  const base = env.DSH_PLUGINS_DIR || path.join(os.homedir(), '.dsh', 'plugins');
  return path.join(base, BUNDLE_NAME);
}

export function resolveDshProfile(env = process.env, opts = {}) {
  const profile = opts.profile || env.DSH_PROFILE || 'web';
  const dshHome = env.DSH_HOME || path.join(os.homedir(), '.dsh');
  let profileDir = path.join(dshHome, 'profiles', profile);

  // When invoked from inside a DSH profile shell, honour its explicit dir,
  // but never override an explicit --profile from the CLI.
  if (!opts.profile && env.DSH_PROFILE_DIR && path.basename(env.DSH_PROFILE_DIR) === profile) {
    profileDir = env.DSH_PROFILE_DIR;
  }
  return { profile, dshHome, profileDir };
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function readDshRegistration(profileDir, pluginDir) {
  const manifest = readJson(path.join(profileDir, 'package.json'));
  const bundles = Array.isArray(manifest?.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles : [];
  const dependency = manifest?.dependencies?.[BUNDLE_NAME];
  const installedLink = path.join(profileDir, 'node_modules', BUNDLE_NAME);
  let resolvedBundleDir = null;
  try {
    resolvedBundleDir = fs.realpathSync(installedLink);
  } catch {
    // Not installed into this profile.
  }
  const registered =
    bundles.includes(BUNDLE_NAME) &&
    Boolean(dependency) &&
    resolvedBundleDir === realpathSafe(pluginDir);
  return { registered, bundles, dependency, installedLink, resolvedBundleDir };
}

export function installDshHost(
  repoRoot,
  { dryRun = false, env = process.env, profile, spawn, renameSync = fs.renameSync, rmSync = fs.rmSync } = {}
) {
  const targetDir = resolveDshPluginDir(env);
  const resolved = resolveDshProfile(env, { profile });
  if (dryRun) {
    return { host: 'dsh', targetDir, profile: resolved.profile, profileDir: resolved.profileDir, dryRun: true };
  }

  atomicInstallDir(
    targetDir,
    (tmpDir) => {
      copyDir(path.join(repoRoot, 'core'), path.join(tmpDir, 'core'));
      copyDir(path.join(repoRoot, 'adapters', 'dsh'), path.join(tmpDir, 'adapters', 'dsh'));
      copyDir(path.join(repoRoot, 'shared'), path.join(tmpDir, 'shared'));
      copyDir(path.join(repoRoot, 'locale'), path.join(tmpDir, 'locale'));
      for (const file of ['package.json', 'cordis.patch.yml', 'icon.svg', 'README.md']) {
        fs.copyFileSync(path.join(repoRoot, file), path.join(tmpDir, file));
      }
    },
    { renameSync, rmSync }
  );

  // Bare absolute path makes pnpm create a `link:` dependency, so later
  // atomic replacements of the bundle directory are visible immediately.
  const run = createCommandRunner({ spawn });
  const r = run('dsh', ['plugin', '--profile', resolved.profile, 'add', targetDir], {
    env,
    timeoutMs: DSH_COMMAND_TIMEOUT_MS,
  });
  if (!r.ok) {
    if (r.kind === 'enoent' || r.kind === 'spawn-error') {
      throw new Error(`dsh CLI 无法执行：${r.summary}；请确认 dsh 与 pnpm 在 PATH 上。`);
    }
    if (r.kind === 'timeout') {
      throw new Error(`dsh plugin add 超时：${r.summary}`);
    }
    throw new Error(`dsh plugin add 失败（${r.summary}）`);
  }

  const registration = readDshRegistration(resolved.profileDir, targetDir);
  if (!registration.registered) {
    throw new Error(
      `dsh plugin add 返回成功，但 ${resolved.profileDir} 未声明 ${BUNDLE_NAME} bundle；请检查 profile manifest。`
    );
  }
  return {
    host: 'dsh',
    targetDir,
    profile: resolved.profile,
    profileDir: resolved.profileDir,
    installed: true,
    registered: true,
    dependency: registration.dependency,
  };
}

export function doctorDshHost(env = process.env, opts = {}) {
  const targetDir = resolveDshPluginDir(env);
  const resolved = resolveDshProfile(env, opts);
  const installed = fs.existsSync(path.join(targetDir, 'adapters', 'dsh', 'index.mjs'));
  const patch = fs.existsSync(path.join(targetDir, 'cordis.patch.yml'));
  const registration = readDshRegistration(resolved.profileDir, targetDir);
  return {
    host: 'dsh',
    pluginInstalled: installed && patch,
    pluginDir: targetDir,
    profile: resolved.profile,
    profileDir: resolved.profileDir,
    registered: registration.registered,
    dependency: registration.dependency,
    bundlePatch: patch,
  };
}

export const dshAdapter = {
  name: 'dsh',
  install: installDshHost,
  doctor: doctorDshHost,
};
