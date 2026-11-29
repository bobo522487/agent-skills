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
