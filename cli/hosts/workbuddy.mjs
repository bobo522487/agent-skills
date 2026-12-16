// Tencent WorkBuddy host adapter (~/.workbuddy-ai/skills for 5.7+/intl, fallback ~/.workbuddy/skills).

import { createSkillHostAdapter } from './skill-host.mjs';

export const workbuddyAdapter = createSkillHostAdapter({
  name: 'workbuddy',
  cliBin: 'workbuddy',
  envSkillsDir: 'WORKBUDDY_SKILLS_DIR',
  envHomeDir: 'WORKBUDDY_HOME',
  candidateRelConfigDirs: [['.workbuddy-ai'], ['.workbuddy']],
  candidateRelSkillsDirs: [
    ['.workbuddy-ai', 'skills'],
    ['.workbuddy', 'skills'],
  ],
  defaultRelConfigDir: ['.workbuddy'],
  defaultRelSkillsDir: ['.workbuddy', 'skills'],
});
