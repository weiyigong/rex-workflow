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

/** What `rex.plugin` registers. Null in `command`: an expression, whose value only Lua knows. `literal`: there is none, so this is the command. */
export interface PluginCommand { name: string; command: (string | null)[]; literal: boolean }

const ESCAPED: Record<string, string> = { n: '\n', r: '\r', t: '\t', a: '\x07', b: '\b', f: '\f', v: '\v', '\r\n': '\n' };
/** The escapes of a quoted Lua string. `\226\128\148` are bytes, and together one character. */
function unescape(s: string): string {
  return s.replace(/((?:\\(?:\d{1,3}|x[0-9a-fA-F]{2}))+)|\\u\{([0-9a-fA-F]{1,5}|10[0-9a-fA-F]{4})\}|\\z\s*|\\(\r\n|[\s\S])/g, (_all, bytes?: string, point?: string, c?: string) => {
    if (bytes) return Buffer.from([...bytes.matchAll(/\\(?:x(..)|(\d+))/g)].map((m) => (m[1] ? parseInt(m[1], 16) : Number(m[2])))).toString('utf8');
    if (point) return String.fromCodePoint(parseInt(point, 16));
    return c === undefined ? '' : (ESCAPED[c] ?? c); // \z leaves out the space after it
  });
}

/** What is between the brace at `open` and the one that closes it, or null. The strings are out of `code` already. */
function table(code: string, open: number): string | null {
  for (let i = open, depth = 0; i < code.length; i++) {
    if (code[i] === '{') depth++;
    else if (code[i] === '}' && --depth === 0) return code.slice(open + 1, i);
  }
  return null;
}

/** The fields of a table, split at the commas that are its own. */
function fieldsOf(body: string): string[] {
  const fields = [''];
  let depth = 0;
  for (const c of body) {
    if ('({['.includes(c)) depth++;
    else if (')}]'.includes(c)) depth--;
    if (depth === 0 && (c === ',' || c === ';')) fields.push('');
    else fields[fields.length - 1] += c;
  }
  if (!fields.at(-1)!.trim()) fields.pop(); // after the last comma
  return fields.map((f) => f.trim());
}

export function luaBindings(source: string) {
  // Replace quoted literals with references before matching calls. A commented-out
  // rex.bind or one embedded in a string must not count. Decode init-lua's escapes.
  const strings: string[] = [];
  const code = source.replace(/--\[(=*)\[[\s\S]*?\]\1\]|--[^\n]*|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\[(=*)\[([\s\S]*?)\]\2\]/g, (token, _c, _s, long?: string) => {
    if (token.startsWith('--')) return ' ';
    return `#${strings.push(long === undefined ? unescape(token.slice(1, -1)) : long.replace(/^\r?\n/, '')) - 1}`;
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
  const text = (field: string | undefined): string | null => strings[Number(/^#(\d+)$/.exec(field ?? '')?.[1])] ?? null;
  const pluginCommands: PluginCommand[] = [];
  for (const m of code.matchAll(/\brex\s*\.\s*plugin\s*\(?\s*\{/g)) {
    const own = fieldsOf(table(code, m.index + m[0].length - 1) ?? '');
    const value = (field: string) => own.map((f) => new RegExp(`^${field}\\s*=\\s*([\\s\\S]*)$`).exec(f)?.[1]).findLast((v) => v !== undefined);
    const name = text(value('name'));
    if (name === null) continue;
    const list = value('command');
    const body = list?.startsWith('{') ? table(list, 0) : null;
    // Only a table and nothing after it: `{ … } or other` is an expression.
    const whole = body !== null && list!.length === body.length + 2;
    const command = whole ? fieldsOf(body).map(text) : [];
    pluginCommands.push({ name, command, literal: whole && command.length > 0 && !command.includes(null) });
  }
  return { paths, loaded, bindings, plugins: pluginCommands.map((p) => p.name), pluginCommands };
}
