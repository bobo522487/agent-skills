// Shared internal primitives for Markdown doc-pointer scanning, frontmatter quote stripping,
// and reserved .scratch/ directory names. Pure ESM, zero external dependencies.

const BACKTICK_RE = /`([^`\r\n]+)`/g;

export const RESERVED_SCRATCH_DIRS = Object.freeze(new Set(['archive', 'issues']));

export function stripWrappingQuotes(value) {
  if (!value) return '';
  const trimmed = String(value).trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function extractRepoPointers(
  raw,
  { prefixRe, knownRootFiles = null, skipSet = null } = {}
) {
  const pointers = new Set();
  BACKTICK_RE.lastIndex = 0;
  let match;
  while ((match = BACKTICK_RE.exec(raw)) !== null) {
    const token = match[1].trim();
    if (!token) continue;
    if (/[\s*<>{}$|:#]/.test(token) || token.includes('...') || token.includes('://')) continue;
    if (token.startsWith('/') || token.startsWith('-') || token.startsWith('.scratch')) continue;

    const normalized = token.replace(/^\.\//, '').replace(/\/+$/, '');
    if (!normalized) continue;
    if (skipSet && skipSet.has(normalized)) continue;

    const isRepoPath = Boolean(prefixRe && normalized.includes('/') && prefixRe.test(`${normalized}/`));
    const isKnownRoot = Boolean(knownRootFiles && knownRootFiles.has(normalized));
    if (isRepoPath || isKnownRoot) {
      pointers.add(normalized);
    }
  }
  return [...pointers];
}
