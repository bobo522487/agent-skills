// Cursor host adapter (~/.cursor/skills).

import { createSkillHostAdapter } from './skill-host.mjs';

export const cursorAdapter = createSkillHostAdapter({
  name: 'cursor',
  cliBin: 'cursor',
  envSkillsDir: 'CURSOR_SKILLS_DIR',
  defaultRelConfigDir: ['.cursor'],
  defaultRelSkillsDir: ['.cursor', 'skills'],
});
