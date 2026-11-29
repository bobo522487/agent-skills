// Zero-dependency YAML frontmatter parser & transformer for SKILL.md / agent manifests.
// Replaces fragile `sed` text munging with structured line-level block handling.

export function parseFrontmatter(content) {
  const text = String(content || '');
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') {
    return { hasFrontmatter: false, yamlLines: [], body: text, eol };
  }
  let endIdx = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '---') {
      endIdx = i;
      break;
    }
  }
  if (endIdx === -1) {
    return { hasFrontmatter: false, yamlLines: [], body: text, eol };
  }
  return {
    hasFrontmatter: true,
    yamlLines: lines.slice(1, endIdx),
    body: lines.slice(endIdx + 1).join(eol),
    eol,
  };
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function hasFrontmatterKey(content, key) {
  const { hasFrontmatter, yamlLines } = parseFrontmatter(content);
  if (!hasFrontmatter) return false;
  const re = new RegExp(`^${escapeRegExp(key)}\\s*:`);
  return yamlLines.some((line) => re.test(line));
}

export function getFrontmatterField(content, key) {
  const { hasFrontmatter, yamlLines } = parseFrontmatter(content);
  if (!hasFrontmatter) return '';
  const re = new RegExp(`^${escapeRegExp(key)}\\s*:\\s*(.*)$`);
  for (const line of yamlLines) {
    const m = re.exec(line);
    if (m) {
      return m[1].trim().replace(/^(['"])(.*)\1$/, '$2');
    }
  }
  return '';
}

export function removeFrontmatterKey(content, key) {
  const { hasFrontmatter, yamlLines, body, eol } = parseFrontmatter(content);
  if (!hasFrontmatter) return { content: String(content || ''), changed: false };

  const keyRe = new RegExp(`^${escapeRegExp(key)}\\s*:`);
  const nextYaml = [];
  let skipping = false;
  let changed = false;

  for (const line of yamlLines) {
    if (keyRe.test(line)) {
      skipping = true;
      changed = true;
      continue;
    }
    if (skipping) {
      // Skip indented multiline/array continuation lines belonging to the removed key.
      if (/^[ \t]+/.test(line) || line.trim() === '') {
        continue;
      }
      skipping = false;
    }
    nextYaml.push(line);
  }

  if (!changed) return { content: String(content || ''), changed: false };

  const rebuilt = `---${eol}${nextYaml.join(eol)}${eol}---${eol}${body}`;
  return { content: rebuilt, changed: true };
}
