/**
 * Where an agent's latest answer stands in a copy of its terminal: after the last prompt the user sent, up
 * to the input box at the bottom. Read off the marks each CLI draws, so it is a proposal for a person to
 * check, never a reason to drop text unseen: what is not recognised is kept. The line that says how long
 * the turn took is the CLI's, not the agent's, and is left out.
 */
import type { Provider } from '../schema/agents.ts';

export interface Excerpt {
  /** The lines proposed, both included; none (`to` before `from`) when all there is, is the input box. */
  from: number;
  to: number;
  /**
   * `from` is where the latest answer starts; false: the prompt was not located, or has nothing under it, and
   * all of the text is proposed but the input box and the CLI's timer lines, where those are recognised.
   */
  found: boolean;
}

/** What starts a line the user typed, and the empty input box. */
const PROMPT: Record<Provider, RegExp> = { claude: /^[❯>](\s|$)/, codex: /^›(\s|$)/, agy: /^>(\s|$)/ };
const TOOK = String.raw`\d+[dhms](?:\s+\d+[dhms])*`;
const CLOCK = String.raw`(?:[01]?\d|2[0-3]):[0-5]\d(?:\s*[AP]M)?`;
/**
 * The line under a finished turn: `✻ Baked for 13m 54s · done 11:46 AM`, `  Worked for 1s • 6:46 PM`; Codex also puts
 * it above a final answer. Only what no answer is likely to end with: not a bullet (`·`, `•`), nor a time
 * without the clock where the CLI always has it.
 */
const TIMER: Partial<Record<Provider, RegExp>> = {
  claude: new RegExp(String.raw`^[✻✽✶✳✢]\s+\p{Lu}[\p{L}'-]+\s+for\s+${TOOK}(?:\s*·\s*done\s+${CLOCK})?\s*$`, 'u'),
  codex: new RegExp(String.raw`^(?:\s+|\s*▸\s*)Worked for\s+${TOOK}\s*•\s*${CLOCK}\s*$`),
};
const RULE = /^\s{0,2}[─━▔▁]{10,}/;
/** Input box and status lines together are never longer: more is text. */
const FOOTER_LINES = 14;

export function lastAnswer(lines: readonly string[], provider: Provider | null): Excerpt {
  const last = lines.length - 1;
  if (!provider) return { from: 0, to: last, found: false };
  const prompt = PROMPT[provider];
  const box = inputBox(lines, prompt, provider);
  let to = (box ?? lines.length) - 1;
  while (to > 0 && blank(lines[to]!)) to--;
  // Nothing above the input box: what is in the box is a draft nobody sent, not an answer.
  if (to < 0 || blank(lines[to]!)) return { from: 0, to: box === null ? last : -1, found: false };

  let sent = -1;
  for (let i = to; i >= 0 && sent < 0; i--) if (typed(lines[i]!, prompt)) sent = i;
  // Agy's mark is also a Markdown quote's: a prompt next to a divider is one for certain, so it wins.
  if (provider === 'agy') for (let i = to; i > 0; i--) if (typed(lines[i]!, prompt) && RULE.test(lines[i - 1]!)) { sent = i; break; }
  if (sent < 0) return { from: belowTimers(lines, 0, to, provider), to: aboveTimers(lines, 0, to, provider), found: false };
  // The prompt's further lines are indented under it; the answer starts at the margin (agy: after a gap).
  let from = sent + 1;
  if (provider === 'agy') {
    while (from <= to && !blank(lines[from]!) && !RULE.test(lines[from]!)) from++;
    while (from <= to && (blank(lines[from]!) || RULE.test(lines[from]!))) from++;
  } else while (from <= to && /^(\s|$)/.test(lines[from]!)) from++;
  if (from > to) return { from: belowTimers(lines, 0, to, provider), to, found: false };
  return { from: belowTimers(lines, from, to, provider), to: aboveTimers(lines, from, to, provider), found: true };
}

/** `to` without the timer lines there and the gaps around them; as it is when that would leave nothing. */
function aboveTimers(lines: readonly string[], from: number, to: number, provider: Provider): number {
  let end = to;
  while (end >= from && (blank(lines[end]!) || TIMER[provider]?.test(lines[end]!))) end--;
  return end >= from ? end : to;
}

/**
 * `from` without the timer lines there and the gaps under them; as it is when that would leave nothing. Codex only:
 * no other CLI puts one above an answer, and one of Claude's needs no clock, so `✻ Rest for 30s` may be the answer's.
 */
function belowTimers(lines: readonly string[], from: number, to: number, provider: Provider): number {
  if (provider !== 'codex') return from;
  let start = from;
  while (start <= to && (TIMER.codex!.test(lines[start]!) || (start > from && blank(lines[start]!)))) start++;
  return start <= to ? start : from;
}

const blank = (l: string) => !l.trim();
const typed = (l: string, prompt: RegExp) => prompt.test(l) && l.trim().length > 1;

/** First line of the input box when the copy ends with one (and its status lines); null when it does not. */
function inputBox(lines: readonly string[], prompt: RegExp, provider: Provider): number | null {
  const first = Math.max(0, lines.length - FOOTER_LINES);
  if (provider === 'codex') {
    // No frame: the last mark, with only blank and indented lines (the status) under it.
    for (let i = lines.length - 1; i >= first; i--) {
      if (prompt.test(lines[i]!)) return i;
      if (!/^(\s|$)/.test(lines[i]!)) return null;
    }
    return null;
  }
  // Between two dividers, the status lines right under the second (a prompt sent earlier has a gap there).
  let bottom = lines.length - 1;
  while (bottom >= first && !RULE.test(lines[bottom]!)) bottom--;
  if (bottom < lines.length - 1 && blank(lines[bottom + 1]!)) return null;
  for (let i = bottom - 1; i >= first; i--) if (RULE.test(lines[i]!)) return prompt.test(lines[i + 1]!) ? i : null;
  return null;
}
