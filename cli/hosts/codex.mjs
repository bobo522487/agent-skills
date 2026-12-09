// OpenAI Codex host adapter (~/.codex/skills).

import { createSkillHostAdapter } from './skill-host.mjs';

export const codexAdapter = createSkillHostAdapter({
  name: 'codex',
  cliBin: 'codex',
  envSkillsDir: 'CODEX_SKILLS_DIR',
  envHomeDir: 'CODEX_HOME',
  defaultRelConfigDir: ['.codex'],
  defaultRelSkillsDir: ['.codex', 'skills'],
});
