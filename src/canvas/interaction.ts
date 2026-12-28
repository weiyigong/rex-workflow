/**
 * M6 shared interaction contract (DESIGN-M6 §2.1): the editor's screen partition, mouse targets,
 * output handles, hotspots and gesture events. Types and constants only, plus `targetKey`.
 * Owned by the integration role; other modules import from here and never edit it.
 */
import type { NodeType } from '../schema/workflow.ts';
import type { PresetId } from './presets.ts';
import type { Key } from './term.ts';
import { type HintAction, type Rect, actionId } from './widgets.ts';

export type { Rect };

// Geometry constants (cells)
export const HEAD_ROWS = 2;                 // one line and its hairline (only the line when scr.rows < 10)
export const FOOTER_ROWS = 2;               // info line, keys
export const TOOLBOX_OPEN_W = 19;           // " ↗  Existing Agent " incl. a blank barBg gutter column
export const TOOLBOX_MIN_COLS = 40;         // no room to open it below
export const DRAWER_MIN_COLS = 145;         // a step's form is a drawer beside the graph from here on, a popup below
export const PAN_KEEP_COLS = 6;             // a pan keeps ≥ 6 cols / 3 rows of content visible
export const PAN_KEEP_ROWS = 3;
export const DOUBLE_CLICK_MS = 400;         // env REX_WF_DOUBLE_CLICK_MS (clamped 100..3000) overrides

export type ToolboxState = 'open' | 'closed';

export interface EditorLayout {
  cols: number;
  rows: number;
  head: Rect;                            // {x:0,y:0,w:cols,h:2}; h = 1 when rows < 10
  toolbox: Rect & { state: ToolboxState };     // {x:0, y:head.h, w, h}; w = 0 while closed
  graph: Rect;                           // canvas area in SCREEN cells, a blank column and row in from what is round it
  drawer: Rect | null;                   // right of the graph, while a step's form is open in a wide pane
  infoRow: number;                       // rows-2
  barRow: number;                        // rows-1
}

/** What a screen cell is, for mouse dispatch (priority order in §4.1). */
export type Target =
  | { kind: 'header' }                                    // the document's state: a click resolves a conflict, or lists the issues
  | { kind: 'toolboxToggle' }
  | { kind: 'tool'; preset: PresetId }                    // in the toolbox, or in the open Add step list
  | { kind: 'addPlace'; place: number }                   // that list's choice of where the step goes
  | { kind: 'offscreen'; node: string }                   // `‹ 1`, `2 ›` or the counts of a stage: the step it goes to
  | { kind: 'edgeLabel'; edges: string[] }               // an edge's label: the workflow edges it names
  | { kind: 'slot'; slot: Slot }                          // a `+` on a line or under a branch
  | { kind: 'hotspot'; key: Key; does?: HintAction }      // a "[k] …" token in a box, or a key on the last row
  | { kind: 'handle'; node: string; port: string | null } // port null = legacy right-border press
  | { kind: 'node'; node: string }
  | { kind: 'canvas' }                                    // empty graph space or edge cells
  | { kind: 'outside' }                                   // outside an open menu/help/conflict box
  | { kind: 'inert' };                                    // info, text of the last row, toolbox blank

/**
 * Identity of a target for double-click detection: kind plus node/port/action/type.
 * E.g. `node:agent_1`, `handle:agent_1.done`, `handle:agent_1` (legacy border, port null),
 * `tool:command`, `hotspot:enter`, `canvas`.
 */
export function targetKey(t: Target): string {
  switch (t.kind) {
    case 'tool': return `tool:${t.preset}`;
    case 'slot': return `slot:${t.slot.kind === 'edge' ? t.slot.edge : t.slot.beside}`;
    case 'edgeLabel': return `edgeLabel:${t.edges[0]}`;
    case 'hotspot': return t.does ? `hotspot:${actionId(t.does)}` : `hotspot:${t.key.kind === 'char' ? `${t.key.ctrl ? 'ctrl-' : ''}${t.key.ch}` : t.key.name}`;
    case 'addPlace': return `addPlace:${t.place}`;
    case 'offscreen': return `offscreen:${t.node}`;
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

export interface Hotspot { x: number; y: number; w: number; key: Key; does?: HintAction }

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
