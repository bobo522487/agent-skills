// Gemini Skills host adapter: configured via shared skill-host factory with strict .mjs ban
// and self-contained grill-with-docs bundling.

import fs from 'node:fs';
import path from 'node:path';
import { createSkillHostAdapter } from './skill-host.mjs';

const GRILL_WITH_DOCS_SELF_CONTAINED_SKILL = `---
name: grill-with-docs
description: A relentless interview to sharpen a plan or design before coding, while lazily recording resolved terminology in GLOSSARY.md and architectural decisions in docs/adr/.
---
# Grill With Docs

Run an adversarial requirements and design interview before writing code, while keeping domain terminology and architectural decisions persisted in \`GLOSSARY.md\` and \`docs/adr/\`.

## Workflow

1. Read \`docs/architecture.md\` and \`GLOSSARY.md\` (if present) first; verify technical facts directly from the codebase rather than asking the user.
2. Load and follow both bundled references:
   - \`references/grilling.md\` for relentless, one-question-at-a-time interviewing on business boundaries, state transitions, failure states, and trade-offs.
   - \`references/domain-modeling.md\` for lazily recording crystallized terms in \`GLOSSARY.md\` and decisions in \`docs/adr/\`.
3. Do not write implementation code until the user explicitly confirms the resolved design.
`;

/** Gemini-only post-copy transform: make grill-with-docs self-contained by bundling grilling + domain-modeling. */
function transformGeminiUpstreamSkill({ skill, tmpDir, findUpstreamSkillDir }) {
  if (skill !== 'grill-with-docs') return;
  const grillingDir = findUpstreamSkillDir('grilling');
  const domainModelingDir = findUpstreamSkillDir('domain-modeling');
  if (!grillingDir || !domainModelingDir) return;

  const refsDir = path.join(tmpDir, 'references');
  fs.mkdirSync(refsDir, { recursive: true });
  fs.copyFileSync(path.join(grillingDir, 'SKILL.md'), path.join(refsDir, 'grilling.md'));
  fs.copyFileSync(
    path.join(domainModelingDir, 'SKILL.md'),
    path.join(refsDir, 'domain-modeling.md')
  );
  fs.writeFileSync(path.join(tmpDir, 'SKILL.md'), GRILL_WITH_DOCS_SELF_CONTAINED_SKILL, 'utf8');
}

export const geminiAdapter = createSkillHostAdapter({
  name: 'gemini',
  cliBin: 'gemini',
  envSkillsDir: 'GEMINI_SKILLS_DIR',
  defaultRelSkillsDir: ['.gemini', 'skills'],
  disallowMjs: true,
  transformSkillDir: transformGeminiUpstreamSkill,
});
