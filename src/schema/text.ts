/** Text that programs and people wrote, as everything that shows or compares it has it. */

const ESCAPES = /(?:\x1b[\]P^_X]|[\x9d\x90\x9e\x9f\x98])[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)?|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]?|\x1b[ -/]*[0-~]?/g;

/** Text from a program without its colours and other escape sequences: what is left has the width it will be drawn with. */
export function plainText(s: string): string {
  return /[\x00-\x09\x0b-\x1f\x7f-\x9f]/.test(s) ? s.replace(ESCAPES, '').replace(/\r\n?/g, '\n').replace(/\t/g, ' ').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '') : s;
}
