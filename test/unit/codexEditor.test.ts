import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { type RawWorkflow, WorkflowDoc, renameShellRefs, shellRefDiagnostics } from '../../src/canvas/editor.ts';
import { TEMPLATE_NAMES, generateWorkflow } from '../../src/cli/new.ts';

const opts = { forkProviders: ['claude', 'codex', 'agy'] as const };
const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-cx-')), '.rex-wf', 'workflows', 'mine.json');

function docOf(wf: Record<string, unknown>): WorkflowDoc {
  const file = tmpFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(wf, null, 2));
  return WorkflowDoc.load(file, opts);
}

const errors = (doc: WorkflowDoc) => doc.validate().diagnostics.filter((d) => d.level === 'error');

describe('codex review: renaming keeps generated shell references (D-editor)', () => {
  it('solo: renaming worker rewrites $WF_REF_WORKER in integrate and stays valid', () => {
    const doc = docOf(generateWorkflow('solo'));
    expect(doc.node('integrate')?.cmd).toContain('$WF_REF_WORKER');
    expect(doc.validate().ok).toBe(true);
    doc.renameNode('worker', 'coder');
    expect(doc.node('integrate')?.cmd).toContain('"$WF_REF_CODER"');
    expect(doc.node('integrate')?.cmd).not.toContain('WORKER');
    expect(errors(doc)).toEqual([]);
    expect(doc.validate().ok).toBe(true);
  });

  it('race: renaming judge rewrites $WF_DATA_JUDGE_WINNER (a declared data field)', () => {
    const doc = docOf(generateWorkflow('race'));
    const shell = doc.json.nodes.find((n) => n.type === 'shell' && String(n.cmd).includes('WF_DATA_JUDGE_WINNER'))!;
    expect(shell).toBeDefined();
    doc.renameNode('judge', 'referee');
    expect(doc.node(shell.id)?.cmd).toContain('$WF_DATA_REFEREE_WINNER');
    expect(doc.node(shell.id)?.cmd).not.toContain('JUDGE');
    expect(errors(doc)).toEqual([]);
  });

  it('every built-in template is free of dangling shell references', () => {
    for (const t of TEMPLATE_NAMES) expect(shellRefDiagnostics(generateWorkflow(t) as RawWorkflow), t).toEqual([]);
  });

  it('rewrites only whole env names and the exact rex-wf ref/refs/branch argument', () => {
    const cmd = [
      'echo $WF_REF_A ${WF_REF_A} "${WF_BRANCH_A:-x}" $WF_REF_A_2 $MY_WF_REF_A $WF_REF_AB',
      'rex-wf ref a; rex-wf refs "a"; "$REX_WF_BIN" branch \'a\'; ${REX_WF_BIN} ref --run r1 a',
      'rex-wf ref a_2; rex-wf ref "$X"; my-rex-wf ref a; rex-wf refs ab',
      '$WF_DATA_A_K $WF_DATA_A_OTHER',
    ].join('\n');
    expect(renameShellRefs(cmd, 'a', 'b', ['k'])).toBe(
      [
        'echo $WF_REF_B ${WF_REF_B} "${WF_BRANCH_B:-x}" $WF_REF_A_2 $MY_WF_REF_A $WF_REF_AB',
        // `--run r1` names a node of another run, so a local rename leaves it alone.
        'rex-wf ref b; rex-wf refs "b"; "$REX_WF_BIN" branch \'b\'; ${REX_WF_BIN} ref --run r1 a',
        'rex-wf ref a_2; rex-wf ref "$X"; my-rex-wf ref a; rex-wf refs ab',
        '$WF_DATA_B_K $WF_DATA_A_OTHER',
      ].join('\n'),
    );
  });

  it('renames rex-wf ref args in a shell cmd end to end (one undo step)', () => {
    const doc = WorkflowDoc.create(tmpFile(), 'mine', opts);
    doc.deleteEdge('start.out->done');
    doc.addNode('agent', { x: 100, y: 0 }, 'coder');
    doc.addNode('shell', { x: 200, y: 0 }, 'merge');
    doc.setNodeField('merge', 'cmd', 'git merge "$("$REX_WF_BIN" ref coder)" && echo "$WF_BRANCH_CODER"');
    doc.connect('start', 'out', 'coder');
    doc.connect('coder', 'done', 'merge');
    doc.connect('merge', 'ok', 'done');
    expect(errors(doc)).toEqual([]);
    doc.renameNode('coder', 'impl');
    expect(doc.node('merge')?.cmd).toBe('git merge "$("$REX_WF_BIN" ref impl)" && echo "$WF_BRANCH_IMPL"');
    expect(doc.validate().ok).toBe(true);
    expect(doc.undo()).toBe(true);
    expect(doc.node('merge')?.cmd).toBe('git merge "$("$REX_WF_BIN" ref coder)" && echo "$WF_BRANCH_CODER"');
  });

  it('a shell reference to a node that does not exist is a blocking diagnostic on that node', () => {
    const doc = docOf(generateWorkflow('solo'));
    doc.deleteNode('worker');
    doc.setNodeField('integrate', 'cmd', 'git merge "$WF_REF_WORKER" && rex-wf branch worker && echo $WF_DATA_GHOST_X');
    const v = doc.validate();
    expect(v.ok).toBe(false);
    const refs = v.diagnostics.filter((d) => d.code === 'shell_ref_unknown');
    expect(refs.map((d) => [d.at, d.level])).toEqual([
      ['integrate', 'error'],
      ['integrate', 'error'],
      ['integrate', 'error'],
    ]);
    const msgs = refs.map((d) => d.message).join('\n');
    for (const ref of ['$WF_REF_WORKER', 'rex-wf branch worker', '$WF_DATA_GHOST_X']) expect(msgs).toContain(ref);
    expect(doc.diagnosticsByTarget().get('integrate')?.some((d) => d.code === 'shell_ref_unknown')).toBe(true);
  });
});

describe('codex review: a new report node is valid as added (D-editor)', () => {
  it('report wired between start and end validates without edits', () => {
    const doc = WorkflowDoc.create(tmpFile(), 'mine', opts);
    doc.deleteEdge('start.out->done');
    const r = doc.addNode('report', { x: 120, y: 40 });
    doc.connect('start', 'out', r);
    doc.connect(r, 'out', 'done');
    expect(doc.validate()).toEqual({ ok: true, diagnostics: [] });
    expect(String(doc.node(r)?.template)).not.toContain('run.name');
  });
});
