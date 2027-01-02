// Opt-in CLI release update check (invoked via `sdd update` / `sdd doctor --check-update`).
// Stateless, zero temp cache files, zero background child processes, strict fail-open timeout.

const DEFAULT_REPO = 'bobo522487/agent-skills';
const DEFAULT_NPM_PACKAGE = '@bobo522487/agent-skills';
const DEFAULT_FETCH_TIMEOUT_MS = 3000;
const SEMVER_RE =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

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

export function isNewerStableVersion(latest, current) {
  const remote = parseSemver(latest);
  const local = parseSemver(current);
  if (!remote || !local) return false;
  if (remote.prerelease) return false;

  if (remote.major !== local.major) return remote.major > local.major;
  if (remote.minor !== local.minor) return remote.minor > local.minor;
  if (remote.patch !== local.patch) return remote.patch > local.patch;
  return Boolean(local.prerelease);
}

function buildUpgradeCommand(latest, repo = DEFAULT_REPO) {
  const cleanVer = typeof latest === 'string' ? latest.trim().replace(/^v/i, '') : '';
  if (repo === DEFAULT_REPO) {
    return cleanVer ? `npm install -g ${DEFAULT_NPM_PACKAGE}@${cleanVer}` : `npm install -g ${DEFAULT_NPM_PACKAGE}`;
  }
  const ref = typeof latest === 'string' && latest.trim() ? `#${latest.trim()}` : '';
  return `npx --yes github:${repo}${ref} install`;
}

function formatUpdateNotice(latest, currentVersion, repo = DEFAULT_REPO) {
  const currentLabel = String(currentVersion).trim().replace(/^v/i, '');
  return `[SDD] 发现新版本 ${latest}（当前 v${currentLabel}），运行 ${buildUpgradeCommand(latest, repo)} 升级。`;
}

async function fetchReleaseJson(fetchImpl, url, headers, timeoutMs) {
  const controller = new AbortController();
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`Update check timed out after ${timeoutMs}ms`));
    }, timeoutMs);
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
      throw new Error(`HTTP ${res?.status ?? 'error'}`);
    }
    const jsonPromise = Promise.resolve().then(() => res.json());
    jsonPromise.catch(() => {});
    return await Promise.race([jsonPromise, timeoutPromise]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

export async function checkForUpdate({
  currentVersion = '',
  env = process.env,
  repo,
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
} = {}) {
  const current = typeof currentVersion === 'string' ? currentVersion.trim() : '';
  const effectiveRepo = resolveRepo(env, repo);

  if (env?.SDD_FORGE_NO_UPDATE_CHECK === '1') {
    return {
      checked: false,
      disabled: true,
      currentVersion: current,
      latest: null,
      hasUpdate: false,
      repo: effectiveRepo || DEFAULT_REPO,
      notice: '',
      upgradeCommand: null,
      error: null,
    };
  }

  if (!effectiveRepo) {
    return {
      checked: false,
      disabled: false,
      currentVersion: current,
      latest: null,
      hasUpdate: false,
      repo: '',
      notice: '',
      upgradeCommand: null,
      error: 'Invalid repository slug',
    };
  }

  if (typeof fetchImpl !== 'function') {
    return {
      checked: false,
      disabled: false,
      currentVersion: current,
      latest: null,
      hasUpdate: false,
      repo: effectiveRepo,
      notice: '',
      upgradeCommand: null,
      error: 'Fetch API unavailable',
    };
  }

  const effectiveTimeoutMs =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : DEFAULT_FETCH_TIMEOUT_MS;

  try {
    const data = await fetchReleaseJson(
      fetchImpl,
      `https://api.github.com/repos/${effectiveRepo}/releases/latest`,
      {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'sdd-forge-update-checker',
      },
      effectiveTimeoutMs
    );
    const latest = typeof data?.tag_name === 'string' ? data.tag_name.trim() : '';
    if (!latest) {
      return {
        checked: false,
        disabled: false,
        currentVersion: current,
        latest: null,
        hasUpdate: false,
        repo: effectiveRepo,
        notice: '',
        upgradeCommand: null,
        error: 'Release payload missing tag_name',
      };
    }
    const hasUpdate = Boolean(current && isNewerStableVersion(latest, current));
    const upgradeCommand = hasUpdate ? buildUpgradeCommand(latest, effectiveRepo) : null;
    const notice = hasUpdate ? formatUpdateNotice(latest, current, effectiveRepo) : '';
    return {
      checked: true,
      disabled: false,
      currentVersion: current,
      latest,
      hasUpdate,
      repo: effectiveRepo,
      notice,
      upgradeCommand,
      error: null,
    };
  } catch (err) {
    return {
      checked: false,
      disabled: false,
      currentVersion: current,
      latest: null,
      hasUpdate: false,
      repo: effectiveRepo,
      notice: '',
      upgradeCommand: null,
      error: err?.message || 'Update check failed',
    };
  }
}
