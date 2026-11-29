// Host-agnostic release update check & cache management.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_REPO = 'bobo522487/agent-skills';
export const DEFAULT_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

export function resolveCachePath(env = process.env) {
  if (env?.SDD_FORGE_UPDATE_CACHE) return env.SDD_FORGE_UPDATE_CACHE;
  try {
    const home = os.homedir();
    return home ? path.join(home, '.sdd-forge', 'update-cache.json') : '';
  } catch {
    return '';
  }
}

export function clearUpdateCache(cachePath = resolveCachePath()) {
  if (!cachePath) return;
  try {
    fs.rmSync(cachePath, { force: true });
  } catch {
    // fail-open
  }
}

export function parseSemver(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(v || '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export function isNewerSemver(latest, current) {
  const a = parseSemver(latest);
  const b = parseSemver(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

export function readUpdateStatus({
  currentVersion,
  cachePath = resolveCachePath(),
  intervalMs = DEFAULT_CHECK_INTERVAL_MS,
} = {}) {
  if (!currentVersion || !cachePath) return { stale: false, hasUpdate: false, latest: '' };

  let cache = null;
  try {
    cache = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  } catch {
    cache = null;
  }

  const now = Date.now();
  const stale = !cache || typeof cache.checkedAt !== 'number' || now - cache.checkedAt > intervalMs;
  const latest = typeof cache?.latest === 'string' ? cache.latest : '';
  const hasUpdate = Boolean(latest && isNewerSemver(latest, currentVersion));

  return { stale, hasUpdate, latest };
}

export async function refreshUpdateCache({
  repo = DEFAULT_REPO,
  cachePath = resolveCachePath(),
  timeoutMs = 3000,
} = {}) {
  if (!cachePath) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'sdd-forge-update-checker',
      },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = await res.json();
    const latest = typeof data?.tag_name === 'string' ? data.tag_name.trim() : '';
    if (!latest) return null;

    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    const tmp = `${cachePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({ checkedAt: Date.now(), latest }, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, cachePath);
    return latest;
  } finally {
    clearTimeout(timer);
  }
}
