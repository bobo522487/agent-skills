#!/usr/bin/env node
// Detached background update checker for Antigravity adapter.

import { refreshUpdateCache } from '../../../core/update-check.mjs';
import { getUpdateCachePath } from '../lib/paths.mjs';

const repo = process.env.SDD_FORGE_REPO || 'bobo522487/agent-skills';
const cachePath = getUpdateCachePath();

if (cachePath) {
  refreshUpdateCache({ repo, cachePath }).catch(() => {});
}
