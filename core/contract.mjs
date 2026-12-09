// Single machine-readable source of truth for SDD Forge constants:
// routing thresholds, static engineering doc templates, and upstream skill catalogs.

export const ROUTE_THRESHOLDS = Object.freeze({
  singleAxisMax: 3,
  highRiskMin: 7,
});

export const TEMPLATE_DOCS = Object.freeze([
  'constitution.md',
  'architecture.md',
  'coding-standards.md',
]);

export const CORE_DOCS = Object.freeze([
  ...TEMPLATE_DOCS.map((name) => `docs/${name}`),
  'GLOSSARY.md',
]);

export const UPSTREAM_REPO = 'mattpocock/skills';
export const UPSTREAM_REF = '9169c92c5e536f285f006f878095963b4afc675e';

export const CORE_SKILLS = Object.freeze([
  'setup-matt-pocock-skills',
  'grill-with-docs',
  'to-spec',
  'to-tickets',
  'implement',
  'tdd',
  'diagnosing-bugs',
  'retro',
  'domain-modeling',
  'codebase-design',
  'improve-codebase-architecture',
  'writing-for-agents',
]);

export const AUTO_INVOKE_SKILLS = Object.freeze([
  'grill-with-docs',
  'to-spec',
  'to-tickets',
  'implement',
  'retro',
  'improve-codebase-architecture',
]);
