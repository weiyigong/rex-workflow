/**
 * What the launch confirmation (Home's, the editor's R) shows for a preview,
 * plus the small rules both share: which errors stop a launch before any pane is picked and which
 * attach slots still need a pane. The run flags come from previewArgs (src/cli/preview.ts).
 */
import { type LaunchPreview, PLAN_NOTE, effectLines, discussionLines, hookPreviewLines, roleSettings, scriptLines, testCmdParam } from '../cli/preview.ts';
import { inputLine } from '../engine/runInputs.ts';
import type { Diagnostic } from '../schema/validate.ts';
import { type Screen, textWidth, wrap } from './buffer.ts';
import type { Palette } from './renderer.ts';
import { boxWidth, drawBox, newBoxScroll } from './widgets.ts';

const NAMES: Record<string, string> = { claude: 'Claude', agy: 'Agy', codex: 'Codex' };

/** Attach errors that picking (another) pane for the slot fixes. */
const PICK_CODES = new Set(['attach_unbound', 'attach_missing', 'attach_other_host', 'attach_not_agent', 'attach_wrong_agent', 'attach_duplicate', 'attach_reply_source']);

/** Errors a pane pick cannot fix. */
export function blockingErrors(p: LaunchPreview): Diagnostic[] {
  return p.diagnostics.filter((d) => d.level === 'error' && !PICK_CODES.has(d.code));
}

/** Attach slots no pane is bound to yet, in workflow order. */
export function unboundSlots(p: LaunchPreview): string[] {
  return p.attach.filter((a) => a.status === 'unbound').map((a) => a.slot);
}

/**
 * Attach slots that need a pane (again), in workflow order: unbound ones, and bound ones whose
 * pane is gone, runs no agent or the wrong one, or serves an earlier slot. `error` says why a bound
 * one must be re-picked (the preview's message), null for an unbound slot.
 */
export function slotsToPick(p: LaunchPreview): { slot: string; error: string | null }[] {
  return p.attach
    .filter((a) => a.status !== 'ok')
    .map((a) => ({
      slot: a.slot,
      error: a.status === 'unbound' ? null : (p.diagnostics.find((d) => d.level === 'error' && PICK_CODES.has(d.code) && d.at === a.nodes[0])?.message ?? `pane ${a.block_id} cannot be used (${a.status})`),
    }));
}

export function diagnosticLine(d: Diagnostic): string {
  return `${d.level === 'error' ? '✗' : '!'} ${d.at ? `${d.at}: ` : ''}${d.message}`;
}

/** That an agent waits does not say that nothing is typed in its pane, and nobody here reads or clears that. */
export const ATTACH_NOTICE = 'Use empty prompts. These panes will receive tasks.';

/** Narrower than this, words of the notice are broken up. */
const NOTICE_MIN_W = Math.max(...ATTACH_NOTICE.split(' ').map(textWidth));
/** Why Start does nothing where the notice cannot be shown. */
export const NO_ROOM = 'Too small to show what to know first: enlarge this pane';

/**
 * The confirmation of a launch while it is open. Where a task goes to an open pane it says ATTACH_NOTICE, and Start has to
 * wait until all of that was on the screen, in whatever size the pane is.
 */
export class ConfirmBox {
  readonly scroll = newBoxScroll();
  /** Nothing is left to be shown before Start. */
  read = false;
  /** While it is not `read`: the notice as it was wrapped last, how many rows of that were shown, and where the first of them is. */
  private rows = { text: '', shown: 0, of: 0, at: 0 };

  /** `keys` stay in view, under the notice. Where both do not fit, the notice alone does, as the last row of the screen has the keys too. */
  draw(scr: Screen, p: Palette, preview: LaunchPreview, lines: readonly string[], keys: string): ReturnType<typeof drawBox> {
    const box = (...last: string[]) => drawBox(scr, p, [...lines, '', ...last], { wrap: true, keepLast: true, scroll: this.scroll });
    if (!preview.attach.length) {
      this.read = true;
      return box(keys);
    }
    const w = boxWidth(scr);
    const both = `${ATTACH_NOTICE}\n${keys}`;
    // The box keeps its last line in view only with a row for the rest: four rows go to its border and around it.
    const b = wrap(both, w).length < scr.rows - 4 ? box(both) : box(keys, ATTACH_NOTICE);
    if (this.read) return b;
    const notice = b && w >= NOTICE_MIN_W ? wrap(ATTACH_NOTICE, w) : [];
    const text = notice.join('\n');
    const of = notice.length;
    const { top, page, max } = this.scroll;
    const at = page + max - of; // it ends the box
    let shown = text === this.rows.text ? this.rows.shown : 0; // wrapped in another way, a row that was shown has other words
    if (b?.foot.h) shown = of;
    while (shown < of && at + shown >= top && at + shown < top + page) shown++;
    this.rows = { text, shown, of, at };
    this.read = of > 0 && shown === of;
    return b;
  }

  /** Scroll to what was not shown yet of the notice. False: it cannot be shown. */
  reveal(): boolean {
    const { shown, of, at } = this.rows;
    this.scroll.top = Math.min(this.scroll.max, at + shown);
    return of > 0;
  }
}

/** The first error, for a refused Start. */
export function firstError(p: LaunchPreview): string {
  const d = p.diagnostics.find((x) => x.level === 'error');
  return d ? `${d.at ? `${d.at}: ` : ''}${d.message}` : 'the preview reported a problem';
}

/**
 * The param a workflow's test step consists of (`{{params.test_cmd}}`, nothing else): that is what
 * "test command" in Edit settings sets. In `make {{params.suite}}` the param is only a part, so
 * there is no test command to edit. The first such step in workflow order (`tests.editable`), not
 * the aggregate's representative `tests.node`: next to a fixed `make lint` the test command stays
 * editable. `node` is the step it belongs to.
 */
export function testParamOf(p: LaunchPreview): { node: string; param: string } | null {
  const e = (p.tests.editable as LaunchPreview['tests']['editable'] | undefined)?.[0];
  if (e) return { node: e.node, param: e.param };
  if (p.tests.editable) return null;
  // A preview without `editable` (an older rex-wf): the representative step, as before.
  const nodes = (p.workflow_json?.nodes ?? []) as { id?: unknown; type?: unknown; role?: unknown; cmd?: unknown; argv?: unknown }[];
  const n = Array.isArray(nodes) ? nodes.find((x) => x?.id === p.tests.node && x.type === 'shell' && x.role === 'test') : undefined;
  const param = n ? testCmdParam(n) : null;
  return param && p.tests.node ? { node: p.tests.node, param } : null;
}

/**
 * The body of the confirmation box: summary, one line per agent role (attach slots name the pane
 * picked for them), the test plan and every diagnostic except the skipped-tests warning (the
 * Tests line says it).
 */
export function previewLines(p: LaunchPreview, labels: Readonly<Record<string, string>> = {}): string[] {
  const lines = [p.summary, ''];
  if (p.roles.length) {
    const w = Math.max(...p.roles.map((r) => r.node.length));
    for (const r of p.roles) {
      let where: string;
      if (r.placement === 'attach') {
        const a = p.attach.find((x) => x.slot === r.slot);
        const pane = (r.slot && labels[r.slot]) || a?.block_id;
        const who = r.provider ? ` · ${NAMES[r.provider] ?? r.provider}` : '';
        where = pane ? `open pane "${pane}"${who}` : `open pane (slot ${r.slot}, not chosen yet)`;
      } else {
        const who = r.provider ? (NAMES[r.provider] ?? r.provider) : r.agent;
        const missing = r.provider && p.providers.missing.includes(r.provider) ? ' (not installed)' : '';
        // A reusing node runs in the target's checkout and branch, in its pane (SPEC §2.5).
        const reuse = r.session.startsWith('reuse:') ? r.session.slice('reuse:'.length) : null;
        where = reuse
          ? `${who}${missing} · ${r.placement === 'worktree' ? `shares ${reuse}'s worktree` : `${r.placement} · shares ${reuse}'s checkout`} · continues its session`
          : `${who}${missing} · ${r.placement === 'worktree' ? 'new worktree' : r.placement}${r.session !== 'new' ? ` · session ${r.session}` : ''}`;
      }
      lines.push(`  ${r.node.padEnd(w)}  ${where}`);
      const settings = roleSettings(p, r);
      if (settings) lines.push(`  ${''.padEnd(w)}  ${settings}`);
    }
  }
  for (const x of discussionLines(p)) lines.push(`Discussion: ${x}`);
  for (const s of effectLines(p)) lines.push(`${s.title}:`, ...s.lines.map((x) => `  ${x}`));
  const scripts = scriptLines(p);
  if (scripts.length) lines.push('Scripts:', ...scripts.map((x) => `  ${x}`));
  const hooks = hookPreviewLines(p);
  if (hooks.length) lines.push('Notification hooks:', ...hooks.map((x) => `  ${x}`));
  if (p.inputs?.length) lines.push('Given to the run:', ...p.inputs.map((x) => `  ${inputLine(x)}`));
  if (p.tests.status === 'none') lines.push('Tests: none (no test step)');
  else if (p.tests.status === 'skipped') lines.push(`Tests: SKIPPED, ${p.tests.reason}; landing asks you to acknowledge untested code`);
  else lines.push(`Tests: ${p.tests.nodes.length > 1 ? p.tests.reason : p.tests.cmd}`);
  // Several steps: each on its own line, so no command hides behind the first (or the summary's cut).
  if (p.tests.nodes.length > 1) for (const t of p.tests.nodes) lines.push(`  ${t.node}: ${t.status === 'planned' ? t.cmd : `skipped (no-op ${JSON.stringify(t.cmd)})`}`);
  if (p.location) lines.push(`Runs in: ${p.location}`);
  if (p.effects) lines.push(PLAN_NOTE);
  const diags = p.diagnostics.filter((d) => d.code !== 'tests_skipped');
  if (diags.length) lines.push('', ...diags.map(diagnosticLine));
  return lines;
}
