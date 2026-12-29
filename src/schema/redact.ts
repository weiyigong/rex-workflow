/** What a preview or a report may show of a text that can hold a secret: everything but the secret. */

const MASK = '***';
/** A word that names something secret, in a flag, a variable, a header or a query. */
const NAMES = '(?:token|secret|password|passwd|passphrase|pwd|api[_-]?key|apikey|access[_-]?key|private[_-]?key|auth(?:orization)?|credentials?|cookie|signature|sig)';
/** A quoted value, or one word. One that only refers to a value (`$TOKEN`, `{{params.x}}`) tells nothing. */
const VALUE = `(?!["']?(?:\\$|\\{\\{))(?:"[^"]*"|'[^']*'|[^\\s"'&;|)]+)`;

/** What goes before the value in an Authorization header. */
const SCHEME = '(?:bearer|basic|token|digest)\\s+';

const RULES: readonly [RegExp, string][] = [
  // https://user:password@host
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@"']+@/gi, `$1${MASK}@`],
  // Authorization: Bearer abc, X-Api-Key: abc
  [new RegExp(`\\b([\\w-]*${NAMES}[\\w-]*\\s*:\\s*)(?!${SCHEME}["']?(?:\\$|\\{\\{))(?:${SCHEME})?${VALUE}`, 'gi'), `$1${MASK}`],
  [new RegExp(`\\b(bearer\\s+)${VALUE}`, 'gi'), `$1${MASK}`],
  // TOKEN=abc, ?token=abc, --api-key=abc
  [new RegExp(`([\\w-]*${NAMES}[\\w-]*=)${VALUE}`, 'gi'), `$1${MASK}`],
  // --token abc
  [new RegExp(`(--?[\\w-]*${NAMES}[\\w-]*\\s+)(?!-)${VALUE}`, 'gi'), `$1${MASK}`],
  // curl -u user:password
  [/(\s(?:-u|--user)\s*)(?!["']?(?:\$|\{\{))(["']?)[^\s"':]+:[^\s"']+\2/g, `$1${MASK}`],
  // What some services give out can be told by its start.
  [/\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{16,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_\w{20,}|\bglpat-[\w-]{16,}|\bxox[a-z]-[\w-]{10,}|\bAKIA[0-9A-Z]{16}\b|\beyJ[\w-]{8,}\.[\w-]+\.[\w-]*/g, MASK],
];

/** `text` without the values of tokens, passwords and headers in it. A help, no proof: a secret without any such sign stays. */
export function redactSecrets(text: string): string {
  return RULES.reduce((t, [re, to]) => t.replace(re, to), redactUrls(text));
}

/** In the path of an address: an id that is as good as a password (`hooks.slack.com/services/T0…/B0…/x…`). */
const secretPart = (s: string) => s.length >= 16 || (s.length >= 8 && /\d/.test(s) && /[A-Z]/.test(s));

/** The address of a webhook: where it is, without what lets one in there. */
export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    const at = u.pathname.split('/').map((s) => (secretPart(s) ? MASK : s)).join('/');
    const query = [...u.searchParams.keys()].map((k) => `${k}=${MASK}`).join('&');
    return `${u.origin}${at === '/' && !/^[a-z]+:\/\/[^/]+\//i.test(url) ? '' : at}${query ? `?${query}` : ''}`;
  } catch {
    return MASK;
  }
}

/** The addresses in a text of the services whose webhooks have nothing but such a path to protect them. */
const redactUrls = (text: string) => text.replace(/https?:\/\/(?:hooks\.slack\.com|(?:\w+\.)?discord(?:app)?\.com\/api\/webhooks|api\.telegram\.org|[\w.-]+\.webhook\.office\.com)[^\s"')]*/gi, redactUrl);
