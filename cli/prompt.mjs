// Zero-dependency interactive multi-select prompt using Node's native readline keypress events.
// Supports ↑/↓ (or j/k) navigation, Space toggle, 'a' select-all, Enter confirm, and Esc/Ctrl+C cancel.

import readline from 'node:readline';

function renderList({ title, items, cursor }) {
  const lines = [
    `${title}`,
    '  (↑/↓ 移动，Space 勾选，a 全选，Enter 确认，Esc 跳过)',
  ];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const pointer = i === cursor ? '>' : ' ';
    const box = item.checked ? '[x]' : '[ ]';
    const hint = item.hint ? ` (${item.hint})` : '';
    lines.push(`  ${pointer} ${box} ${item.label}${hint}`);
  }
  return lines;
}

/**
 * Render an interactive multi-select checkbox list on a TTY stream.
 * Returns { cancelled: boolean, selected: string[] }.
 */
export function promptMultiSelect({
  title,
  items,
  input = process.stdin,
  output = process.stdout,
}) {
  if (!Array.isArray(items) || items.length === 0) {
    return Promise.resolve({ cancelled: false, selected: [] });
  }

  const state = items.map((item) => ({
    value: item.value,
    label: item.label || String(item.value),
    hint: item.hint || '',
    checked: Boolean(item.checked),
  }));

  let cursor = state.findIndex((item) => item.checked);
  if (cursor < 0) cursor = 0;

  return new Promise((resolve) => {
    const canRaw = typeof input.setRawMode === 'function';
    const prevRaw = canRaw ? Boolean(input.isRaw) : false;
    let renderedLines = 0;

    const clearRendered = () => {
      if (renderedLines === 0) return;
      output.write(`\x1b[${renderedLines}A\x1b[0J`);
    };

    const draw = () => {
      clearRendered();
      const lines = renderList({ title, items: state, cursor });
      output.write(`${lines.join('\n')}\n`);
      renderedLines = lines.length;
    };

    const finish = (result) => {
      input.removeListener('keypress', onKeypress);
      if (canRaw && !prevRaw) {
        try {
          input.setRawMode(false);
        } catch {
          // Ignore raw mode restore errors on closed streams.
        }
      }
      if (typeof input.pause === 'function') input.pause();
      resolve(result);
    };

    const onKeypress = (str, key = {}) => {
      if (key.ctrl && key.name === 'c') {
        finish({ cancelled: true, selected: [] });
        return;
      }
      if (key.name === 'escape' || key.name === 'q') {
        finish({ cancelled: true, selected: [] });
        return;
      }
      if (key.name === 'return' || key.name === 'enter') {
        const selected = state.filter((item) => item.checked).map((item) => item.value);
        finish({ cancelled: false, selected });
        return;
      }
      if (key.name === 'up' || key.name === 'k') {
        cursor = (cursor - 1 + state.length) % state.length;
        draw();
        return;
      }
      if (key.name === 'down' || key.name === 'j') {
        cursor = (cursor + 1) % state.length;
        draw();
        return;
      }
      if (key.name === 'space' || str === ' ') {
        state[cursor].checked = !state[cursor].checked;
        draw();
        return;
      }
      if (key.name === 'a' || str === 'a' || str === 'A') {
        const allChecked = state.every((item) => item.checked);
        for (const item of state) item.checked = !allChecked;
        draw();
      }
    };

    readline.emitKeypressEvents(input);
    if (canRaw) input.setRawMode(true);
    if (typeof input.resume === 'function') input.resume();
    input.on('keypress', onKeypress);
    draw();
  });
}
