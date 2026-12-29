/** What the parts of `rex-wf doctor` share. */

export interface Check {
  name: string;
  status: 'pass' | 'warn' | 'fail';
  message: string;
  hint?: string;
  details?: unknown;
}

export const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e)).split('\n')[0]!;
export const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** What another program says of itself, for a terminal: on one line, without control and direction characters, and not without end. */
export const plainText = (s: string): string => s.replace(/[\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]+/g, ' ').trim().slice(0, 300);
