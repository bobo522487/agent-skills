// Single source of truth for Antigravity-specific paths & orthogonal fast-layer detection.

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

export function getUpdateCachePath(env = process.env) {
  if (env.SDD_FORGE_UPDATE_CACHE) return env.SDD_FORGE_UPDATE_CACHE;
  const home = safeHome();
  return home ? path.join(home, '.sdd-forge', 'update-cache.json') : '';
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
