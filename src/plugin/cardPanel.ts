/**
 * The decision card over the list of a block, and the files read from it. The card, its model and the desk
 * are the canvas's own; this gives them the block's runs, keys and pointer. It lives in memory only: when
 * Rex or the plugin restarts, an open card and what was written on it are gone.
 */
import path from 'node:path';
import type { Screen } from '../canvas/buffer.ts';
import type { CardEvent, DecisionCard } from '../canvas/decisionCard.ts';
import { DecisionDesk, type Submit } from '../canvas/decisionDesk.ts';
import { FileView } from '../canvas/fileView.ts';
import { physicalKey } from '../canvas/heldKeys.ts';
import { DOUBLE_CLICK_MS } from '../canvas/interaction.ts';
import type { Palette } from '../canvas/renderer.ts';
import type { Key, Mouse } from '../canvas/term.ts';
import { checkFile, runRoot } from '../engine/runFiles.ts';
import { WITHHELD } from '../schema/fileNames.ts';
import type { DaemonFeed } from './daemonFeed.ts';
import type { Step } from './navigator.ts';

export interface PanelHost {
  feed: DaemonFeed;
  submit: Submit;
  /** Opens a pager. Not waited for: it asks Rex. `root`: the folder of the run that they are files of. */
  view(label: string, files: string[], root: string | null): Promise<void>;
  now(): number;
  /** Something changed that no key or click of the caller did. */
  changed(): void;
  /** How a decision ended, for the block to show once the card is gone. */
  say(text: string, ok: boolean): void;
}

export class CardPanel {
  private readonly host: PanelHost;
  private readonly desk: DecisionDesk;
  private card: DecisionCard | null = null;
  /** The step's key, as the list has it. */
  private key: string | null = null;
  private file: FileView | null = null;
  private unpin = () => {};
  /** When a card closed: a second click right after is not for the list. */
  private closedAt = -Infinity;
  /** The keys that were used on a card. While they are still held down, they are not for the list either. */
  private readonly used = new Set<string>();

  constructor(host: PanelHost) {
    this.host = host;
    this.desk = new DecisionDesk(host.submit, () => host.now());
  }

  /** The key of the step that is being decided. */
  get deciding(): string | null {
    return this.key;
  }

  /** A card or a file covers the list: all input is for it. */
  get active(): boolean {
    return !!(this.card || this.file);
  }

  /** `guarded`: nobody here asked for it, and the user may be typing. */
  show(step: Step, guarded: boolean): void {
    this.close();
    this.card = this.desk.card(step.run, step.node, { guarded });
    this.key = step.key;
    this.unpin = this.host.feed.pin(step.run.run_id); // to see how it ends
  }

  /** Where no pane can: over the card, or over the list. */
  showFile(label: string, files: string[], root: string | null): void {
    this.file = new FileView(label, files, root);
    this.host.changed();
  }

  close(): void {
    if (!this.active) return;
    this.card = this.key = this.file = null;
    this.closedAt = this.host.now();
    this.unpin();
    this.unpin = () => {};
  }

  /** The runs changed. A run that is not there is only gone when the daemon says so. */
  observe(): void {
    const { feed } = this.host;
    if (feed.link !== 'live') return;
    for (const id of new Set([...this.desk.runs, ...(this.card ? [this.card.model.runId] : [])])) this.desk.observe(id, feed.runs.get(id) ?? null, this.card);
  }

  /** To be told of every key. True: it was for the card, or is still held down from it. */
  onKey(k: Key): boolean {
    const id = physicalKey(k);
    if (!this.active) {
      const held = this.desk.saw(k) && this.used.has(id);
      if (!held) this.used.delete(id);
      return held;
    }
    this.used.add(id);
    if (this.file) {
      this.desk.saw(k);
      if (this.file.key(k) === 'close') this.file = null;
    } else if (this.card) this.after(this.card, this.card.key(k));
    return true;
  }

  /** True: the click was for the card, or is the second one of a double click that closed it. */
  onMouse(m: Mouse): boolean {
    if (this.file) this.file.wheel(m.wheel);
    else if (!this.card) return !m.wheel && !m.drag && this.host.now() - this.closedAt < DOUBLE_CLICK_MS;
    else this.after(this.card, this.card.mouse(m));
    return true;
  }

  onPaste(text: string): void {
    if (!this.card || this.file) return;
    this.card.paste(text);
    this.desk.keepDraft(this.card);
  }

  blur(): void {
    this.card?.blur();
  }

  draw(scr: Screen, p: Palette): void {
    if (this.file) this.file.draw(scr, p);
    else this.card?.draw(scr, p);
  }

  private after(card: DecisionCard, e: CardEvent): void {
    this.desk.keepDraft(card);
    if (e?.kind === 'send' && this.host.feed.link !== 'live') return card.model.failed('No connection to the rex-wf daemon, so nothing was sent. Decide again when it is back');
    if (e?.kind === 'close') this.close();
    else if (e?.kind === 'view') this.read(card, e.evidence.label, e.evidence.file);
    else if (e?.kind === 'send') {
      void this.desk.send(card, e.params).then(({ decided, failed }) => {
        const shown = this.card === card;
        if (decided && shown) this.close();
        if (decided) this.host.say(decided, true);
        else if (failed && !shown) this.host.say(`${card.model.label}: ${failed}`, false);
        this.host.changed();
      });
    }
  }

  private read(card: DecisionCard, label: string, file: string): void {
    const root = () => runRoot({ repo: card.model.repo, run_id: card.model.runId });
    /** True: it was refused, and the card says why. */
    const refused = (): boolean => {
      if (card.model.withholds(file)) {
        card.model.notice = { text: `${path.basename(file)} is ${WITHHELD}`, error: true };
        return true;
      }
      const at = checkFile(file, root());
      if (at.status === 'denied') card.model.notice = { text: `${path.basename(file)} is ${at.why}`, error: true };
      if (at.status === 'gone') card.model.notice = { text: 'Nothing to read yet', error: false };
      return at.status !== 'ok';
    };
    if (refused()) return;
    void this.host.view(label, [file], root()).catch((e: Error) => {
      if (this.card !== card || this.file) return;
      if (refused()) return this.host.changed(); // it is another file by now
      card.model.notice = { text: `No pane for the file: ${e.message.split('\n')[0]}`, error: false };
      this.showFile(label, [file], root());
    });
  }
}
