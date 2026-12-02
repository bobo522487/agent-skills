// Host-agnostic release update check, SemVer policy, and atomic cache management.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_REPO = 'bobo522487/agent-skills';
const DEFAULT_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_FETCH_TIMEOUT_MS = 3000;
const SEMVER_RE =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function isUpdateCheckDisabled(env = {}) {
  return env?.SDD_FORGE_NO_UPDATE_CHECK === '1';
}

function resolveRepo(env = {}, explicitRepo) {
  const raw =
    typeof explicitRepo === 'string' && explicitRepo.trim()
      ? explicitRepo.trim()
      : typeof env?.SDD_FORGE_REPO === 'string' && env.SDD_FORGE_REPO.trim()
        ? env.SDD_FORGE_REPO.trim()
        : DEFAULT_REPO;
  if (!REPO_SLUG_RE.test(raw)) return '';
  const [owner, name] = raw.split('/');
  if (!owner || !name || owner === '.' || owner === '..' || name === '.' || name === '..') {
    return '';
  }
  return raw;
}

function parseSemver(value) {
  if (typeof value !== 'string') return null;
  const match = SEMVER_RE.exec(value.trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] || '',
  };
}

function isNewerStableVersion(latest, current) {
  const remote = parseSemver(latest);
  const local = parseSemver(current);
  if (!remote || !local) return false;
  if (remote.prerelease) return false;

  if (remote.major !== local.major) return remote.major > local.major;
  if (remote.minor !== local.minor) return remote.minor > local.minor;
  if (remote.patch !== local.patch) return remote.patch > local.patch;
  return Boolean(local.prerelease);
}

function formatUpdateNotice(latest, currentVersion, repo = DEFAULT_REPO) {
  const currentLabel = String(currentVersion).trim().replace(/^v/i, '');
  return `[SDD Forge] 发现新版本 ${latest}（当前 v${currentLabel}），运行 npx github:${repo} install 升级。`;
}

async function fetchReleaseJson(fetchImpl, url, headers, timeoutMs) {
  const controller = new AbortController();
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('Update check timed out'));
    }, timeoutMs);
    timer.unref?.();
  });

  try {
    const fetchPromise = Promise.resolve().then(() =>
      fetchImpl(url, { headers, signal: controller.signal })
    );
    fetchPromise.catch(() => {});
    const res = await Promise.race([fetchPromise, timeoutPromise]);
    if (!res || !res.ok || typeof res.json !== 'function') {
      try {
        res?.body?.cancel?.()?.catch?.(() => {});
      } catch {
        // fail-open
      }
      return null;
    }
    const jsonPromise = Promise.resolve().then(() => res.json());
    jsonPromise.catch(() => {});
    return await Promise.race([jsonPromise, timeoutPromise]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function writeCacheAtomically(cachePath, payload) {
  const dir = path.dirname(cachePath);
  const nonce = Math.random().toString(36).slice(2, 10);
  const tmp = path.join(dir, `.${path.basename(cachePath)}.${process.pid}.${nonce}.tmp`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, cachePath);
    return true;
  } catch {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // fail-open
    }
    return false;
  }
}

export function resolveCachePath(env = {}) {
  const explicit =
    typeof env?.SDD_FORGE_UPDATE_CACHE === 'string' ? env.SDD_FORGE_UPDATE_CACHE.trim() : '';
  if (explicit) return explicit;
  try {
    const home = os.homedir();
    return home ? path.join(home, '.sdd-forge', 'update-cache.json') : '';
  } catch {
    return '';
  }
}

export function clearUpdateCache(target) {
  let cachePath = '';
  if (target == null) {
    cachePath = resolveCachePath({});
  } else if (typeof target === 'string') {
    cachePath = target.trim();
  } else if (typeof target === 'object') {
    if ('cachePath' in target && target.cachePath !== undefined) {
      cachePath = typeof target.cachePath === 'string' ? target.cachePath.trim() : '';
    } else if (target.env && typeof target.env === 'object') {
      cachePath = resolveCachePath(target.env);
    } else {
      cachePath = resolveCachePath(target);
    }
  }
  if (!cachePath) return;
  try {
    fs.rmSync(cachePath, { force: true });
  } catch {
    // fail-open
  }
}

export function evaluateUpdateNotice({
  currentVersion,
  env = {},
  cachePath,
  intervalMs = DEFAULT_CHECK_INTERVAL_MS,
  now = Date.now(),
} = {}) {
  if (isUpdateCheckDisabled(env)) {
    return { disabled: true, stale: false, hasUpdate: false, latest: '', notice: '' };
  }

  const effectiveCachePath =
    cachePath !== undefined
      ? typeof cachePath === 'string'
        ? cachePath.trim()
        : ''
      : resolveCachePath(env);
  if (typeof currentVersion !== 'string' || !currentVersion.trim() || !effectiveCachePath) {
    return { disabled: false, stale: false, hasUpdate: false, latest: '', notice: '' };
  }

  let cache = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(effectiveCachePath, 'utf8'));
    if (parsed && typeof parsed === 'object') cache = parsed;
  } catch {
    cache = null;
  }

  const effectiveIntervalMs =
    typeof intervalMs === 'number' && Number.isFinite(intervalMs) && intervalMs >= 0
      ? intervalMs
      : DEFAULT_CHECK_INTERVAL_MS;
  const effectiveNow = typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
  const checkedAt =
    typeof cache?.checkedAt === 'number' && Number.isFinite(cache.checkedAt) ? cache.checkedAt : null;
  const stale = checkedAt === null || effectiveNow - checkedAt > effectiveIntervalMs;
  const latest = typeof cache?.latest === 'string' ? cache.latest.trim() : '';
  const hasUpdate = Boolean(latest && isNewerStableVersion(latest, currentVersion));
  const noticeRepo = resolveRepo(env) || DEFAULT_REPO;
  const notice = hasUpdate ? formatUpdateNotice(latest, currentVersion, noticeRepo) : '';

  return { disabled: false, stale, hasUpdate, latest, notice };
}

export async function refreshUpdateCache({
  env = {},
  repo,
  cachePath,
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  now = Date.now(),
} = {}) {
  if (isUpdateCheckDisabled(env)) return null;

  const effectiveCachePath =
    cachePath !== undefined
      ? typeof cachePath === 'string'
        ? cachePath.trim()
        : ''
      : resolveCachePath(env);
  const effectiveRepo = resolveRepo(env, repo);
  if (!effectiveCachePath || !effectiveRepo || typeof fetchImpl !== 'function') return null;

  const effectiveTimeoutMs =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : DEFAULT_FETCH_TIMEOUT_MS;
  const effectiveNow = typeof now === 'number' && Number.isFinite(now) ? now : Date.now();

  let data = null;
  try {
    data = await fetchReleaseJson(
      fetchImpl,
      `https://api.github.com/repos/${effectiveRepo}/releases/latest`,
      {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'sdd-forge-update-checker',
      },
      effectiveTimeoutMs
    );
  } catch {
    return null;
  }

  const latest = typeof data?.tag_name === 'string' ? data.tag_name.trim() : '';
  if (!latest) return null;

  return writeCacheAtomically(effectiveCachePath, { checkedAt: effectiveNow, latest })
    ? latest
    : null;
}
