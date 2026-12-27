/**
 * M6 shared interaction contract (DESIGN-M6 §2.1): the editor's screen partition, mouse targets,
 * output handles, hotspots and gesture events. Types and constants only, plus `targetKey`.
 * Owned by the integration role; other modules import from here and never edit it.
 */
import type { NodeType } from '../schema/workflow.ts';
import type { PresetId } from './presets.ts';
import type { Key } from './term.ts';
import type { Rect } from './widgets.ts';

export type { Rect };

// Geometry constants (cells)
export const TOOLBAR_ROWS = 1;              // screen row 0 (0 rows when scr.rows < 10)
export const FOOTER_ROWS = 3;               // ─ rule, info line, key bar (unchanged)
export const TOOLBOX_OPEN_W = 19;           // " ↗  Existing Agent " incl. a blank barBg gutter column
export const TOOLBOX_MIN_COLS = 40;         // no room to open it below
export const DRAWER_MIN_COLS = 145;         // a step's form is a drawer beside the graph from here on, a popup below
export const PAN_KEEP_COLS = 6;             // a pan keeps ≥ 6 cols / 3 rows of content visible
export const PAN_KEEP_ROWS = 3;
export const WHEEL_ROWS = 2;                // as today
export const DOUBLE_CLICK_MS = 400;         // env REX_WF_DOUBLE_CLICK_MS (clamped 100..3000) overrides

export type ToolAction = 'add' | 'undo' | 'redo' | 'layout' | 'fit' | 'settings' | 'validate' | 'run' | 'help';
/** The key of each button, which sends it through EditorApp.onKey; `add` also starts on the line after the selected step. */
export const TOOL_KEYS: Readonly<Record<ToolAction, Key>> = {
  add: { kind: 'char', ch: 'a', ctrl: false, alt: false },
  undo: { kind: 'char', ch: 'u', ctrl: false, alt: false },
  redo: { kind: 'char', ch: 'U', ctrl: false, alt: false },
  layout: { kind: 'char', ch: 'L', ctrl: false, alt: false },
  fit: { kind: 'char', ch: '0', ctrl: false, alt: false },
  settings: { kind: 'char', ch: ',', ctrl: false, alt: false },
  validate: { kind: 'char', ch: 'V', ctrl: false, alt: false },
  run: { kind: 'char', ch: 'R', ctrl: false, alt: false },
  help: { kind: 'char', ch: '?', ctrl: false, alt: false },
};

export type ToolboxState = 'open' | 'closed';

export interface Button { action: ToolAction; label: string; x: number; w: number }

export interface EditorLayout {
  cols: number;
  rows: number;
  toolbar: Rect | null;                  // {x:0,y:0,w:cols,h:1}; null when rows < 10
  buttons: Button[];                     // laid out inside `toolbar`
  header: { x: number; text: string; conflict: boolean } | null;  // right-aligned in toolbar, never over a button; conflict: clickable (s)
  toolbox: Rect & { state: ToolboxState };     // {x:0, y:graph.y, w, h:graph.h}; w = 0 while closed
  graph: Rect;                           // canvas area in SCREEN cells
  drawer: Rect | null;                   // right of the graph, while a step's form is open in a wide pane
  ruleRow: number;                       // rows-3
  infoRow: number;                       // rows-2
  barRow: number;                        // rows-1
}

/** What a screen cell is, for mouse dispatch (priority order in §4.1). */
export type Target =
  | { kind: 'button'; action: ToolAction }
  | { kind: 'header' }                                    // CONFLICT header → 's'
  | { kind: 'toolboxToggle' }
  | { kind: 'tool'; preset: PresetId }                    // in the toolbox, or in the open Add step list
  | { kind: 'addPlace'; place: 'line' | 'canvas' }        // that list's choice of where the step goes
  | { kind: 'edgeLabel'; edges: string[] }               // an edge's label: the workflow edges it names
  | { kind: 'slot'; slot: Slot }                          // a `+` on a line or under a branch
  | { kind: 'hotspot'; key: Key }                         // a "[k] …" token in a box or the bar
  | { kind: 'handle'; node: string; port: string | null } // port null = legacy right-border press
  | { kind: 'node'; node: string }
  | { kind: 'canvas' }                                    // empty graph space or edge cells
  | { kind: 'outside' }                                   // outside an open menu/help/conflict box
  | { kind: 'inert' };                                    // rule, info, bar text, toolbox blank

/**
 * Identity of a target for double-click detection: kind plus node/port/action/type.
 * E.g. `node:agent_1`, `handle:agent_1.done`, `handle:agent_1` (legacy border, port null),
 * `button:undo`, `tool:command`, `hotspot:enter`, `canvas`.
 */
export function targetKey(t: Target): string {
  switch (t.kind) {
    case 'button': return `button:${t.action}`;
    case 'tool': return `tool:${t.preset}`;
    case 'slot': return `slot:${t.slot.kind === 'edge' ? t.slot.edge : t.slot.beside}`;
    case 'edgeLabel': return `edgeLabel:${t.edges[0]}`;
    case 'hotspot': return `hotspot:${t.key.kind === 'char' ? t.key.ch : t.key.name}`;
    case 'addPlace': return `addPlace:${t.place}`;
    case 'handle': return t.port === null ? `handle:${t.node}` : `handle:${t.node}.${t.port}`;
    case 'node': return `node:${t.node}`;
    case 'header':
    case 'toolboxToggle':
    case 'canvas':
    case 'outside':
    case 'inert':
      return t.kind;
  }
}

/** One output handle, in SCENE cells. x = box right border column (x+w-1). */
export interface Handle {
  node: string; port: string; x: number; y: number; connected: boolean;
  /** Unconnected, but a line (or a box) holds the cell right of the border: drawn as `●` on the border, hit there only. */
  blocked?: boolean;
  /** Unconnected, with only that one cell free: its `●` is there, without a `─`. */
  near?: boolean;
}

/** A clickable `+` (scene cell): puts a node on a line, or a branch beside a node. */
export type Slot = { x: number; y: number; /** On an arrow head, which stays drawn. */ onHead?: true } & ({ kind: 'edge'; edge: string } | { kind: 'branch'; beside: string });

export interface Hotspot { x: number; y: number; w: number; key: Key }

export type GestureEvent<T> =
  | { kind: 'press'; t: T; x: number; y: number; button: number }
  | { kind: 'dragStart'; t: T; x0: number; y0: number; x: number; y: number; button: number }
  | { kind: 'dragMove'; t: T; x: number; y: number; button: number }
  | { kind: 'dragEnd'; t: T; x: number; y: number; button: number }
  | { kind: 'click'; t: T; x: number; y: number; button: number; count: 1 | 2 }
  | { kind: 'dragCancel'; t: T }                          // Esc
  | { kind: 'dragAbort'; t: T; x: number; y: number };    // lost release / focus-out

export type InsertSubject = { node: string } | { type: NodeType };
export type ConnectCheck = { ok: true; loop: boolean } | { ok: false; reason: string };
