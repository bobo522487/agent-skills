// Antigravity adapter runtime: fail-open stdin/workspace parsing, host skill paths, and agy-fast detection.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function safeHome() {
  try {
    return os.homedir();
  } catch {
    return '';
  }
}

export function readHookPayload() {
  try {
    const raw = fs.readFileSync(0, 'utf8');
    if (!raw.trim()) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return null;
  }
}

export function resolveWorkspace(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const paths = Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [];
  const candidate =
    paths.find((p) => typeof p === 'string' && p.length > 0) ||
    (typeof payload.cwd === 'string' ? payload.cwd : '');
  if (!candidate) return '';

  try {
    const ws = path.resolve(candidate);
    return fs.statSync(ws).isDirectory() ? ws : '';
  } catch {
    return '';
  }
}

export function getPluginCandidates(pluginName = 'sdd-forge', env = process.env) {
  const home = safeHome();
  return [
    env.GEMINI_HOME ? path.join(env.GEMINI_HOME, 'config', 'plugins', pluginName) : '',
    home ? path.join(home, '.gemini', 'config', 'plugins', pluginName) : '',
    home ? path.join(home, '.agents', 'plugins', pluginName) : '',
  ].filter(Boolean);
}

export function getSkillCandidateFiles(skillName, env = process.env) {
  const home = safeHome();
  return [
    env.GEMINI_HOME ? path.join(env.GEMINI_HOME, 'config', 'skills', skillName, 'SKILL.md') : '',
    home ? path.join(home, '.agents', 'skills', skillName, 'SKILL.md') : '',
    home ? path.join(home, '.gemini', 'config', 'skills', skillName, 'SKILL.md') : '',
  ].filter(Boolean);
}

export function hasAgyFast(ws, env = process.env) {
  const dirs = [
    ...getPluginCandidates('agy-fast', env),
    ws ? path.join(ws, '.agents', 'plugins', 'agy-fast') : '',
  ].filter(Boolean);

  for (const dir of dirs) {
    for (const rel of ['plugin.json', path.join('.antigravity-plugin', 'plugin.json')]) {
      try {
        if (fs.statSync(path.join(dir, rel)).isFile()) return true;
      } catch {
        // absent is fine
      }
    }
  }
  return false;
}

export function createFileStateStore(stateFile) {
  const stateful = Boolean(stateFile);
  return {
    stateful,
    get() {
      if (!stateFile) return { count: 0, contentHash: '' };
      try {
        const data = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        const count = Number.isInteger(data?.count) && data.count >= 0 ? data.count : 0;
        const contentHash = typeof data?.contentHash === 'string' ? data.contentHash : '';
        return { count, contentHash };
      } catch {
        return { count: 0, contentHash: '' };
      }
    },
    set(state) {
      if (!stateFile) return;
      const dir = path.dirname(stateFile);
      const nonce = Math.random().toString(36).slice(2, 8);
      const tmpFile = path.join(dir, `.${path.basename(stateFile)}.${process.pid}.${nonce}.tmp`);
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(
          tmpFile,
          JSON.stringify({ count: state.count, contentHash: state.contentHash }),
          'utf8'
        );
        fs.renameSync(tmpFile, stateFile);
      } catch {
        try {
          fs.rmSync(tmpFile, { force: true });
        } catch {
          // fail-open
        }
      }
    },
    clear() {
      if (!stateFile) return;
      try {
        fs.rmSync(stateFile, { force: true });
      } catch {
        // fail-open
      }
    },
  };
}
