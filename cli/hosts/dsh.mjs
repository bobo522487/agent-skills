// DeepSeek Harness (DSH) Cordis plugin detector, installer, uninstaller & doctor diagnostics.
// A DSH bundle only loads when it is registered in a profile's
// `dsh.profile.bundles`; copying files alone is not an installation.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { realpathSafe } from '../../core/lib/entrypoint.mjs';
import { atomicReplaceDir, copyDir, resolveHostHome, safeRemove } from '../../core/lib/fs-atomic.mjs';
import { createCommandRunner } from '../../core/lib/process-runner.mjs';
import { hasCommandOnPath } from './env-probe.mjs';

const BUNDLE_NAME = 'sdd-forge';
const DSH_COMMAND_TIMEOUT_MS = 120_000;

function resolveDshPluginDir(env = process.env) {
  const base = env.DSH_PLUGINS_DIR || path.join(resolveHostHome(env) || os.homedir(), '.dsh', 'plugins');
  return path.join(base, BUNDLE_NAME);
}

function resolveDshProfile(env = process.env, opts = {}) {
  const profile = opts.profile || env.DSH_PROFILE || 'web';
  const dshHome = env.DSH_HOME || path.join(resolveHostHome(env) || os.homedir(), '.dsh');
  let profileDir = path.join(dshHome, 'profiles', profile);

  // When invoked from inside a DSH profile shell, honour its explicit dir,
  // but never override an explicit --profile from the CLI.
  if (!opts.profile && env.DSH_PROFILE_DIR && path.basename(env.DSH_PROFILE_DIR) === profile) {
    profileDir = env.DSH_PROFILE_DIR;
  }
  return { profile, dshHome, profileDir };
}

function detectDshHost(env = process.env, { platform = process.platform } = {}) {
  if (env?.DSH_HOME || env?.DSH_PLUGINS_DIR || env?.DSH_PROFILE_DIR) {
    return { host: 'dsh', detected: true, reason: 'env-configured' };
  }
  const home = resolveHostHome(env);
  if (home && fs.existsSync(path.join(home, '.dsh'))) {
    return { host: 'dsh', detected: true, reason: 'config-dir' };
  }
  if (hasCommandOnPath('dsh', env, platform)) {
    return { host: 'dsh', detected: true, reason: 'cli-on-path' };
  }
  return { host: 'dsh', detected: false, reason: null };
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function readDshRegistration(profileDir, pluginDir) {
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

function installDshHost(
  repoRoot,
  { dryRun = false, env = process.env, profile, spawn, renameSync = fs.renameSync, rmSync = fs.rmSync } = {}
) {
  const targetDir = resolveDshPluginDir(env);
  const resolved = resolveDshProfile(env, { profile });
  if (dryRun) {
    return { host: 'dsh', targetDir, profile: resolved.profile, profileDir: resolved.profileDir, dryRun: true };
  }

  atomicReplaceDir(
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

function uninstallDshHost({ dryRun = false, env = process.env, profile, spawn } = {}) {
  const targetDir = resolveDshPluginDir(env);
  const resolved = resolveDshProfile(env, { profile });
  const installed = fs.existsSync(targetDir);
  const registration = readDshRegistration(resolved.profileDir, targetDir);
  const wasInstalled = installed || registration.registered;

  if (dryRun) {
    return {
      host: 'dsh',
      targetDir,
      profile: resolved.profile,
      profileDir: resolved.profileDir,
      wasInstalled,
      registered: registration.registered,
      dryRun: true,
    };
  }

  if (registration.registered) {
    const run = createCommandRunner({ spawn });
    const r = run('dsh', ['plugin', '--profile', resolved.profile, 'remove', BUNDLE_NAME], {
      env,
      timeoutMs: DSH_COMMAND_TIMEOUT_MS,
    });
    if (!r.ok) {
      throw new Error(`dsh plugin remove 失败（${r.summary}）`);
    }
  }

  safeRemove(targetDir);
  return {
    host: 'dsh',
    targetDir,
    profile: resolved.profile,
    profileDir: resolved.profileDir,
    wasInstalled,
    uninstalled: true,
  };
}

function doctorDshHost(env = process.env, opts = {}) {
  const fix = Boolean(opts?.fix);
  const targetDir = resolveDshPluginDir(env);
  const resolved = resolveDshProfile(env, opts);
  let installed = fs.existsSync(path.join(targetDir, 'adapters', 'dsh', 'index.mjs'));
  let patch = fs.existsSync(path.join(targetDir, 'cordis.patch.yml'));
  let registration = readDshRegistration(resolved.profileDir, targetDir);
  const fixed = [];

  if (fix && opts?.repoRoot && (!installed || !patch || !registration.registered)) {
    try {
      installDshHost(opts.repoRoot, { env, profile: opts.profile, spawn: opts.spawn });
      fixed.push({ target: BUNDLE_NAME, status: 'reinstalled' });
      installed = fs.existsSync(path.join(targetDir, 'adapters', 'dsh', 'index.mjs'));
      patch = fs.existsSync(path.join(targetDir, 'cordis.patch.yml'));
      registration = readDshRegistration(resolved.profileDir, targetDir);
    } catch (err) {
      fixed.push({ target: BUNDLE_NAME, status: 'failed', error: err?.message || 'reinstall failed' });
    }
  }

  const pluginInstalled = installed && patch;
  return {
    host: 'dsh',
    pluginInstalled,
    pluginDir: targetDir,
    profile: resolved.profile,
    profileDir: resolved.profileDir,
    registered: registration.registered,
    healthy: Boolean(pluginInstalled && registration.registered),
    dependency: registration.dependency,
    bundlePatch: patch,
    ...(fix ? { fixed } : {}),
  };
}

export const dshAdapter = {
  name: 'dsh',
  detect: detectDshHost,
  install: installDshHost,
  uninstall: uninstallDshHost,
  doctor: doctorDshHost,
};
