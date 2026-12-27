/** What the blocks can be told to do, and which keys do it now. */
import type { Key } from '../canvas/term.ts';
import type { KeyBinding, MethodDef, PluginDef } from './rexProtocol.ts';

/** A method, and its name in the footer. */
interface Action extends MethodDef {
  hint: string;
}

const category = 'Workflow';

/** Fixed names: a block that is open while the plugin is updated keeps the old ones until the server restarts. */
export const ACTIONS = {
  open_selected: { hint: 'open', category, title: 'rex-wf: Open the Selected Item', description: "Go to the selected agent's pane, or to the selected decision in the run's canvas. Home: open the card of a decision, the canvas of a run, the launch of a workflow, or what else is selected. Decides nothing. Answers opening before it is there: list then has the outcome in last. A decision in Home answers at once: shown, or refused.", keywords: 'needs you inbox gate agent pane jump' },
  focus_selected: { hint: 'canvas', category, title: 'rex-wf: Show the Selected Step in Its Canvas', description: "Select this exact step and iteration in the run's canvas, and go there. Decides nothing. Answers before it is there: list then has the outcome in last.", keywords: 'graph flowchart gate focus' },
  decide_selected: { hint: 'decide', category, title: 'rex-wf: Decide Here', description: 'Open the card of the selected decision in this block. Decides nothing itself: only a person who uses the card does.', keywords: 'gate approve reject land review' },
  edit_selected: { hint: 'edit', category, title: 'rex-wf: Edit the Selected Workflow', description: 'Home: open the selected workflow in the editor, in a new tab. Answers before it is there: list then has the outcome in last.', keywords: 'canvas draw author' },
  select_next: { hint: 'next', category, title: 'rex-wf: Select the Next Step', description: 'Select the next step in the list.', repeats: true },
  select_previous: { hint: 'previous', category, title: 'rex-wf: Select the Previous Step', description: 'Select the previous step in the list.', repeats: true },
  toggle_filter: { hint: 'filter', category, title: 'rex-wf: Show More or Fewer Steps', description: 'Needs You: everything, or decisions only. Monitor: steps under way, or all steps. Home: everything, or runs only.', keywords: 'all decisions running' },
  refresh: { hint: 'refresh', category, title: 'rex-wf: Refresh', description: 'Read all runs again, or try to reach the rex-wf daemon now. Never starts it.', keywords: 'reload reconnect' },
  toggle_help: { hint: 'help', category, title: 'rex-wf: Show the Keys', description: 'Show or hide what each key does now.', keywords: 'shortcuts' },
  list: { hint: '', category, title: 'rex-wf: List the Steps Shown', description: 'What the block shows, as data. Changes nothing.', keywords: 'needs you inbox json' },
  select: {
    hint: '', category, title: 'rex-wf: Select a Step', description: 'Select a step by its key, as list returns it.',
    input_schema: { type: 'object', properties: { key: { type: 'string', description: 'The key of the step.' } }, required: ['key'], additionalProperties: false },
  },
} satisfies Record<string, Action>;

export type ActionName = keyof typeof ACTIONS;
export const isAction = (name: string): name is ActionName => Object.hasOwn(ACTIONS, name);

export const DEFAULT_KEYS: PluginDef['keys'] & { action: ActionName }[] = [
  { key: 'enter', action: 'open_selected' },
  { key: 'o', action: 'open_selected' },
  { key: 'c', action: 'focus_selected' },
  { key: 'd', action: 'decide_selected' },
  { key: 'e', action: 'edit_selected' },
  { key: 'down', action: 'select_next' },
  { key: 'j', action: 'select_next' },
  { key: 'up', action: 'select_previous' },
  { key: 'k', action: 'select_previous' },
  { key: 'f', action: 'toggle_filter' },
  { key: 'r', action: 'refresh' },
  { key: '?', action: 'toggle_help' },
];

const NAMES: Partial<Record<Extract<Key, { kind: 'key' }>['name'], string>> = { pgdn: 'pgdown', backtab: 'shift+tab' };

/** A key as Rex writes it in a binding. */
export function keyName(k: Key): string {
  const mods = [...(k.kind === 'char' && k.ctrl ? ['ctrl'] : []), ...(k.alt ? ['alt'] : []), ...(k.kind === 'key' && k.shift && k.name !== 'backtab' ? ['shift'] : [])];
  const base = k.kind === 'char' ? (k.ch === ' ' ? 'space' : k.ch) : (NAMES[k.name] ?? k.name);
  return [...mods, base].join('+');
}

/** The same whatever the order of the modifiers. */
function canonical(key: string): string {
  const cut = key.lastIndexOf('+', key.length - 2);
  return cut < 0 ? key : [...key.slice(0, cut).toLowerCase().split('+').sort(), key.slice(cut + 1)].join('+');
}

/** The keys that work now: the defaults, or what the user's `rex.bind` and `rex.unbind` made of them. */
export class Keymap {
  private keys: KeyBinding[] = [];

  set(keys: KeyBinding[]): void {
    this.keys = keys;
  }

  /**
   * With a key a person presses, Rex says what it is bound to. This is for input without that, such as
   * from `rex send-key`: an unbound key does nothing there either.
   */
  find(k: Key): KeyBinding | undefined {
    const name = canonical(keyName(k));
    return this.keys.find((b) => canonical(b.key) === name);
  }

  of(action: ActionName): string[] {
    return this.keys.filter((b) => b.action === action).map((b) => shown(b.key));
  }
}

const ARROWS: Record<string, string> = { up: '↑', down: '↓', left: '←', right: '→' };
const shown = (key: string): string => ARROWS[key] ?? key;
