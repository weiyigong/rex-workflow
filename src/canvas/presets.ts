/**
 * The toolbox: what a user picks from, as opposed to the engine's eight node types. A preset is only a
 * starting point (type + default fields); nothing about it is saved, so a workflow file and the engine
 * never see the word "preset".
 */
import type { NodeType } from '../schema/workflow.ts';

export type PresetId = 'agent' | 'custom' | 'existing' | 'command' | 'script' | 'test' | 'gate' | 'join' | 'wait' | 'report' | 'end';

export interface Preset {
  id: PresetId;
  /** What adds it in the Add step list. A preset keeps its key whatever comes to stand before it. */
  key: string;
  group: 'AI' | 'Automation' | 'Control' | 'Output';
  label: string;
  /** One or two cells; none of the line glyphs the pixel tier keeps out of the chrome. */
  icon: string;
  type: NodeType;
  /** Ids of new nodes: `<base>_1`, … */
  base: string;
  /** Fields on top of the node type's template. */
  fields?: Readonly<Record<string, unknown>>;
  /** What to ask right after adding: which agent, or which open pane. */
  ask?: 'agent' | 'slot';
}

export const PRESETS: readonly Preset[] = [
  { id: 'agent', key: '1', group: 'AI', label: 'Agent', icon: '◉', type: 'agent', base: 'agent' },
  { id: 'custom', key: '2', group: 'AI', label: 'Custom Agent', icon: '◈', type: 'agent', base: 'agent', ask: 'agent' },
  { id: 'existing', key: '3', group: 'AI', label: 'Existing Agent', icon: '↗', type: 'agent', base: 'agent', fields: { target: 'attach' }, ask: 'slot' },
  { id: 'command', key: '4', group: 'Automation', label: 'Command', icon: '>_', type: 'shell', base: 'command' },
  { id: 'script', key: '5', group: 'Automation', label: 'Script', icon: '#!', type: 'shell', base: 'script', fields: { argv: ['bash', 'scripts/run.sh'] } },
  { id: 'test', key: '6', group: 'Automation', label: 'Test', icon: '✓', type: 'shell', base: 'test', fields: { role: 'test', cwd: 'integration', cmd: 'echo "set this step\'s test command" >&2; exit 1' } },
  { id: 'gate', key: '7', group: 'Control', label: 'Human Gate', icon: '◇', type: 'gate', base: 'gate' },
  { id: 'join', key: '8', group: 'Control', label: 'Join', icon: '⊕', type: 'join', base: 'join' },
  { id: 'wait', key: 'w', group: 'Control', label: 'Wait / Signal', icon: '◷', type: 'wait', base: 'wait' },
  { id: 'report', key: '9', group: 'Output', label: 'Report', icon: '≡', type: 'report', base: 'report' },
  { id: 'end', key: '0', group: 'Output', label: 'End', icon: '◎', type: 'end', base: 'end' },
];

export function presetOf(id: PresetId): Preset {
  return PRESETS.find((p) => p.id === id)!;
}

export type ToolboxRow = { kind: 'toggle' } | { kind: 'group'; name: string } | { kind: 'item'; preset: Preset } | { kind: 'hint'; text: string };

/** The toolbox's rows for a height: group headings and the hint go first when it is short, then the toggle. */
export function toolboxRows(h: number): ToolboxRow[] {
  const items = PRESETS.map((preset): ToolboxRow => ({ kind: 'item', preset }));
  const toggle: ToolboxRow[] = [{ kind: 'toggle' }];
  const groups = new Set(PRESETS.map((p) => p.group)).size;
  if (h >= items.length + groups + 1) {
    const rows = [...toggle];
    let last = '';
    for (const preset of PRESETS) {
      if (preset.group !== last) rows.push({ kind: 'group', name: preset.group });
      last = preset.group;
      rows.push({ kind: 'item', preset });
    }
    if (h >= rows.length + 3) rows.push({ kind: 'hint', text: '' }, { kind: 'hint', text: 'drag onto a line' }, { kind: 'hint', text: 'or click a +' });
    return rows;
  }
  return h >= items.length + 1 ? [...toggle, ...items] : items.slice(0, Math.max(0, h));
}
