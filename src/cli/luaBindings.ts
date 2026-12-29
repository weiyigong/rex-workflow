/** Static, offline check of literal Lua options. Computed keys require the server keymap. */
export interface Binding { key: string; action: string }

const shortcuts = { workflow_open: 'o', workflow_canvas: 'c', workflow_run: 'r', workflow_gates: 'g', workflow_focus_blocked: 'b' };

function normalize(key: string): string {
  return key.toLowerCase().replace(/\s/g, '').split('>').map((part) => {
    const parts = part.split('+');
    const key = parts.pop()!;
    return [...parts.sort(), key].join('+');
  }).join('>');
}

export function collisions(bindings: Binding[]): string[] {
  const conflicts = new Set<string>();
  for (const { key, action } of bindings) {
    if (!action.startsWith('workflow_')) continue;
    for (const other of bindings) {
      if (other.action === action) continue;
      const a = normalize(key), b = normalize(other.key);
      if (a === b || a.startsWith(b + '>') || b.startsWith(a + '>')) conflicts.add(`${key} (${action} / ${other.action})`);
    }
  }
  return [...conflicts];
}

export function luaBindings(source: string) {
  // Replace quoted literals with references before matching calls. A commented-out
  // rex.bind or one embedded in a string must not count. Decode init-lua's escapes.
  const strings: string[] = [];
  const code = source.replace(/--\[(=*)\[[\s\S]*?\]\1\]|--[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\[(=*)\[[\s\S]*?\]\2\]/g, (token) => {
    if (token.startsWith('--') || token.startsWith('[')) return ' ';
    const s = token.slice(1, -1).replace(/\\(\d{1,3}|.)/g, (_, c: string) =>
      /^\d/.test(c) ? String.fromCharCode(Number(c)) : c === 'n' ? '\n' : c === 'r' ? '\r' : c === 't' ? '\t' : c);
    return `#${strings.push(s) - 1}`;
  });
  const bindings: Binding[] = [];
  for (const m of code.matchAll(/\brex\s*\.\s*bind\s*\(\s*#(\d+)\s*,\s*(?:#(\d+))?/g)) {
    bindings.push({ key: strings[Number(m[1])]!, action: strings[Number(m[2])] ?? 'rex.bind' });
  }
  const paths: { name: string; file: string }[] = [];
  let loaded = false;
  for (const m of code.matchAll(/\brequire\s*\(?\s*#(\d+)\s*\)?\s*\.\s*setup\s*\(?\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g)) {
    if (strings[Number(m[1])] !== 'rex_workflow') continue;
    loaded = true;
    const options = m[2]!;
    const fields = options.replace(/\{[^{}]*\}/g, '{}');
    const literal = (name: string) => strings[Number(new RegExp(`\\b${name}\\s*=\\s*#(\\d+)`).exec(fields)?.[1])];
    for (const name of ['bin', 'node']) {
      const file = literal(name);
      if (file !== undefined) paths.push({ name, file });
    }
    const mode = literal('keys');
    if (mode === 'leader' || mode === 'direct' || /\bkeys\s*=\s*true\b/.test(fields)) {
      for (const [action, suffix] of Object.entries(shortcuts)) {
        const key = mode === 'leader' ? (literal('leader') || 'ctrl+alt+shift+w') + '>' + suffix
          : 'ctrl+alt+shift+' + (action === 'workflow_canvas' ? 'w' : suffix);
        bindings.push({ key, action });
      }
    }
    const table = /\bkeys\s*=\s*\{([^}]*)\}/.exec(options)?.[1] ?? '';
    for (const entry of table.matchAll(/(\w+|\[\s*#(\d+)\s*\])\s*=\s*#(\d+)/g)) {
      const key = strings[Number(entry[3])];
      if (key) bindings.push({ key, action: strings[Number(entry[2])] ?? entry[1]! });
    }
  }
  const pluginCommands = [...code.matchAll(/\brex\s*\.\s*plugin\s*\(?\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g)].flatMap((m) => {
    const name = strings[Number(/\bname\s*=\s*#(\d+)/.exec(m[1]!.replace(/\{[^{}]*\}/g, '{}'))?.[1])];
    const command = [...(/\bcommand\s*=\s*\{([^{}]*)\}/.exec(m[1]!)?.[1] ?? '').matchAll(/#(\d+)/g)].map((s) => strings[Number(s[1])]!);
    return name === undefined ? [] : [{ name, command }];
  });
  return { paths, loaded, bindings, plugins: pluginCommands.map((p) => p.name), pluginCommands };
}
