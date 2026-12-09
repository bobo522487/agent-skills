// Claude Code host adapter (~/.claude/skills).

import { createSkillHostAdapter } from './skill-host.mjs';

export const claudeAdapter = createSkillHostAdapter({
  name: 'claude',
  cliBin: 'claude',
  envSkillsDir: 'CLAUDE_SKILLS_DIR',
  envHomeDir: 'CLAUDE_CONFIG_DIR',
  defaultRelConfigDir: ['.claude'],
  defaultRelSkillsDir: ['.claude', 'skills'],
});
