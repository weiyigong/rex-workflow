/** What a preview or a report may show of a text that can hold a secret: everything but the secret. */

export const MASK = '***';

/** What names something secret, as a part of the name of a param, a flag, a variable, a header or a query. */
const SECRET = 'token(?!iz)|secret|password|passwd|passphrase|pwd|api[_-]?key|access[_-]?key|private[_-]?key|auth(?!or(?:s|ed|ity)?(?![a-z]))|credential|cookie|bearer|signature|(?<![a-z])sig(?![a-z])';
const SECRET_NAME = new RegExp(SECRET, 'i');
/**
 * A name with such a part, where a name begins: after what cannot be in one, or where the pattern has passed what is before
 * it. The part is looked for once and the name is then taken as a whole, so that a long word takes no longer than it has
 * characters: with the part between two `*`, the time grew with the third power of them.
 */
const NAMED = `(?=[\\w.-]*?(?:${SECRET}))[\\w.-]+`;
/** These say where a secret is or how it is given, and not what it is. */
const ABOUT = /[_-](?:file|path|dir|stdin|type)$/i;

export const isSecretName = (name: string): boolean => SECRET_NAME.test(name);

/** The params as they may be shown: one whose name says that it is secret has no value. To be used before they are filled in. */
export const maskParams = (params: Readonly<Record<string, string>>): Record<string, string> =>
  Object.fromEntries(Object.entries(params).map(([k, v]) => [k, v && isSecretName(k) ? MASK : v]));

/** `name=value`, as it may be shown. */
export const shownParam = (name: string, value: string): string => `${name}=${maskParams({ [name]: value })[name] === value ? redactSecrets(value) : MASK}`;

/** A value that only refers to another one (`$TOKEN`, `{{params.x}}`, `$(pass show x)`) tells nothing. Neither does one that is masked already. */
const REFERS = /^\s*(?:(?:bearer|basic|token|digest)\s+)?(?:\$\w+|\$\{\w+\}|\$\([^()]*\)|`[^`]*`|\{\{[^{}]*\}\}|\*{3})*\s*$/i;

// -----------------------------------------------------------------------------
// What can be told in any text
// -----------------------------------------------------------------------------

/** The words in the path of a webhook that only say what it is. Any other part can be as good as a password. */
const PLAIN_PART = /^(?:|services|(?:web)?hooks?|incoming(?:-?webhook)?|api|v\d{1,2}|workflows?|triggers?|integrations?|notify|notifications?|events?|messages?|send|alerts?|bot|\$\w+|\$\{\w+\}|\{\{[^{}]*\}\}|\*{3})$/i;

/** Without the values of its query, and without what lets one in there if it is a webhook. */
function shownUrl(url: string, webhook: boolean): string {
  const [, origin = '', path = '', query = '', rest = ''] = /^([a-z][a-z0-9+.-]*:\/\/[^/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/i.exec(url) ?? [];
  const secret = (k: string, v: string) => !REFERS.test(v) && (webhook || isSecretName(k) || /^(?:.*[_-])?(?:key|code|jwt|sid|session|hmac|hash|pass)$/i.test(k) || opaque(v));
  const q = query.slice(1).split('&').map((x) => {
    const [k = '', ...v] = x.split('=');
    return v.length && secret(k, v.join('=')) ? `${k}=${MASK}` : v.length || !webhook ? x : MASK;
  });
  return `${origin}${webhook ? path.split('/').map((s) => (PLAIN_PART.test(s) ? s : MASK)).join('/') : path}${query ? `?${q.join('&')}` : ''}${webhook && rest ? `#${MASK}` : rest}`;
}

/** Long, and mixed as no word is. */
const opaque = (s: string): boolean => s.length >= 20 && /\d/.test(s) && /[a-z]/i.test(s) && /^[\w.~+/%=-]+$/.test(s);

/** Whether an address is one that needs nothing else to be let in. */
const isWebhook = (url: string): boolean => /hook|^https?:\/\/(?:[\w-]+\.)*(?:api\.telegram\.org|logic\.azure\.com)/i.test(url);

/** The address of a webhook: where it is, without what lets one in there. */
export function redactUrl(url: string): string {
  return URL.canParse(url) ? shownUrl(url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#]*@/i, '$1'), true) : MASK;
}

const ANYWHERE: readonly [RegExp, string | ((...m: string[]) => string)][] = [
  // https://user:password@host
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@"']+@/gi, `$1${MASK}@`],
  [/\bhttps?:\/\/(?:\{\{[^{}]*\}\}|[^\s"'`<>)\\])+/gi, (url) => shownUrl(url!, isWebhook(url!))],
  // {"token": "abc"}, also where a shell needs \" for the quotes
  [new RegExp(`((\\\\?["'])${NAMED}\\2\\s*:\\s*)(?:(\\\\?["'])(?!\\*{3})(?:(?!\\3)[^])*\\3|[\\w.+-]+)`, 'gi'), (_all, name, _q, quote) => `${name}${quote ?? ''}${MASK}${quote ?? ''}`],
  // What some services give out can be told by its start.
  [/\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{16,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_\w{20,}|\bglpat-[\w-]{16,}|\bxox[a-z]-[\w-]{10,}|\bAKIA[0-9A-Z]{16}\b|\beyJ[\w-]{8,}\.[\w-]+\.[\w-]*/g, MASK],
];
const anywhere = (text: string): string => ANYWHERE.reduce((t, [re, to]) => t.replace(re, to as string), text);

// -----------------------------------------------------------------------------
// What the words of a command tell of each other
// -----------------------------------------------------------------------------

/** One argument: how it is written, what a program would get, and what stands before it. */
interface Word { raw: string; plain: string; gap: string }

const PIECE = /\{\{[^{}]*\}\}|\$\([^()]*\)|`[^`]*`|\\"((?:(?!\\")[^])*)\\"|"((?:\\[^]|[^"\\])*)"|'([^']*)'|\\([^])|[^\s;&|()<>]/y;

/** `text` as a shell would take it apart, more or less: it can be no command at all. */
function wordsIn(text: string): { words: Word[]; end: string } {
  const words: Word[] = [];
  let at = 0;
  let gap = '';
  while (at < text.length) {
    const from = at;
    let plain = '';
    for (;;) {
      PIECE.lastIndex = at;
      const m = PIECE.exec(text);
      if (!m) break;
      plain += m[1] ?? m[2]?.replace(/\\"/g, '"') ?? m[3] ?? m[4] ?? m[0];
      at = PIECE.lastIndex;
    }
    if (at > from) {
      words.push({ raw: text.slice(from, at), plain, gap });
      gap = '';
    } else gap += text[at++]!;
  }
  return { words, end: gap };
}

const HEADER = new RegExp(`^((?:--?[\\w-]+=)?(${NAMED})\\s*:(?!//)\\s*)([^\\n]*)([^]*)$`, 'i');
const ASSIGNED = new RegExp(`^(${NAMED})=([^]*)$`, 'i');
const ASSIGNED_WITHIN = new RegExp(`(?<![\\w.-])(${NAMED}=)([^\\s&,;"'{}$*]+)`, 'gi');
const FLAG = new RegExp(`^--?${NAMED}$`, 'i');

/** What each word may show; null: nothing, since it goes on with a value that is masked before it. */
function shownWords(words: readonly Word[]): (string | null)[] {
  /** What the next word is: a secret, `user:password`, or the rest of a header (which a `;` ends, but not in a cookie). */
  let next: 'secret' | 'user' | 'header' | 'cookie' | null = null;
  let masked = false;
  let shell = false;
  return words.map(({ raw, plain, gap }) => {
    const script = shell;
    const over = /\n|\|/.test(gap) || gap.includes('&&') || (/[;&()<>]/.test(gap) && next !== 'cookie');
    const is = over ? null : next;
    shell = /^-[a-z]*c$/.test(plain);
    if (is === 'header' || is === 'cookie') {
      if (masked) return null;
      if (/^(?:bearer|basic|token|digest)$/i.test(plain) || REFERS.test(plain)) return plain;
      masked = true;
      return MASK;
    }
    next = null;
    if (is === 'user' && plain.includes(':') && !plain.split(':').every((x) => REFERS.test(x))) return MASK;
    if (is === 'secret' && !plain.startsWith('-')) return REFERS.test(plain) ? plain : MASK;
    if (/^(?:-u|--user|--proxy-user)$/.test(plain)) next = 'user';
    else if (/^bearer$/i.test(plain) || (FLAG.test(plain) && !ABOUT.test(plain))) next = 'secret';
    if (next) return plain;
    const user = /^(-u|--(?:proxy-)?user=)[^:]+:[^]+$/.exec(plain);
    if (user) return `${user[1]}${MASK}`;
    if (!script) {
      const h = HEADER.exec(plain);
      if (h && !h[3] && !h[4]) {
        next = /cookie/i.test(h[2]!) ? 'cookie' : 'header';
        masked = false;
        return plain;
      }
      if (h) return `${h[1]}${REFERS.test(h[3]!) ? h[3] : MASK}${h[4] ? redactSecrets(h[4]) : ''}`;
      const a = ASSIGNED.exec(plain);
      if (a && !ABOUT.test(a[1]!)) return `${a[1]}=${REFERS.test(a[2]!) ? a[2] : MASK}`;
    }
    // What was in quotes is taken apart in its turn, and so is a command within this one.
    if (/\s/.test(plain) && raw !== plain) return redactSecrets(plain);
    if (/\$\(|`/.test(plain)) return plain.replace(/(\$\(|`)([^()`]*)/g, (_all, open: string, inner: string) => open + redactSecrets(inner));
    return plain.replace(ASSIGNED_WITHIN, (all, name: string) => (ABOUT.test(name.slice(0, -1)) ? all : `${name}${MASK}`));
  });
}

/** The arguments of a program as they may be shown, one for each. */
export const redactArgs = (argv: readonly string[]): string[] =>
  shownWords(argv.map((a, i) => ({ raw: '', plain: anywhere(a), gap: i ? ' ' : '' }))).map((w) => w ?? MASK);

/** One line for a terminal: a line break shows, and nothing else that a terminal would obey is left. */
export const shownLine = (s: string): string => s.replace(/\r?\n/g, ' ⏎ ').replace(/[\x00-\x1f\x7f-\x9f]|\p{Bidi_Control}/gu, '�');

/** One value that somebody gave, such as the name of a model, as it may be shown. */
export const shownValue = (v: string): string => shownLine(redactArgs([v])[0]!);

/** `text` without the values of tokens, passwords and headers in it. A help, no proof: a secret without any such sign stays. */
export function redactSecrets(text: string): string {
  const { words, end } = wordsIn(anywhere(text));
  const shown = shownWords(words);
  return words.map(({ raw, plain, gap }, i) => {
    const s = shown[i];
    if (s === null) return '';
    if (s === plain) return gap + raw;
    const quote = raw.startsWith('"') ? '"' : raw.includes("'") || raw.includes('"') ? "'" : '';
    // Quotes around what needs none any more would only be in the way, but not where they were around all of it.
    if (!quote || (!/^["']/.test(raw) && !/\s/.test(s!)) || s === MASK) return gap + s;
    return `${gap}${quote}${quote === '"' ? s!.replace(/"/g, '\\"') : s!.replace(/'/g, `'\\''`)}${quote}`;
  }).join('') + end;
}
