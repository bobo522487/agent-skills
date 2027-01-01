// Single machine-readable source of truth for SDD Forge constants:
// routing thresholds, static engineering doc templates, tiered upstream skill catalogs,
// native on-demand skills, and ADR-0006 prose budget guardrails.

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
export const UPSTREAM_REF = '558baad362af1352fb24c7998d758ba15ed8d581';

// Default minimal closed-loop protocol skills: Dual Entry + direct runtime dependencies.
export const CORE_SKILLS = Object.freeze([
  'grill-with-docs',
  'grilling',
  'domain-modeling',
  'implement',
  'tdd',
  'code-review',
  'codebase-design',
]);

// Optional heavy planning chain (--with-planning): issue-tracker specs and tracer-bullet tickets.
export const PLANNING_SKILLS = Object.freeze([
  'setup-matt-pocock-skills',
  'to-spec',
  'to-tickets',
  'wayfinder',
  'implement-spec',
]);

// Optional standalone engineering tools (--with-extras): debugging, handoff, architecture deepening, and retro.
export const EXTRA_SKILLS = Object.freeze([
  'diagnosing-bugs',
  'handoff',
  'improve-codebase-architecture',
  'pr',
  'prototype',
  'research',
  'retro',
  'writing-for-agents',
]);

// Minimal closed-loop auto-invoke surface (ADR-0007): only Dual Entry strips disable-model-invocation.
export const AUTO_INVOKE_SKILLS = Object.freeze([
  'grill-with-docs',
  'implement',
]);

// Host-agnostic native on-demand tool skills in shared/skills/ (zero standing context tax).
export const NATIVE_ON_DEMAND_SKILLS = Object.freeze([
  'reframe',
  'sharpen',
  'create-verification',
  'correct',
  'no-prose',
]);

// Machine-readable ADR-0006 standing prose budget guardrails.
export const PROSE_BUDGET = Object.freeze({
  agentsMaxLines: 50,
  agentsMaxBytes: 8192,
  glossaryMaxLines: 80,
  glossaryMaxBytes: 8192,
  maxStandingRules: 40,
});

// Relaxed prose budget defaults for downstream business workspaces (workspace mode).
export const WORKSPACE_PROSE_BUDGET = Object.freeze({
  agentsMaxLines: 150,
  agentsMaxBytes: 16384,
  glossaryMaxLines: 150,
  glossaryMaxBytes: 16384,
  maxStandingRules: 100,
});
