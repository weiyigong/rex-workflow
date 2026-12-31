/**
 * Where a canvas drew a hand-off on its way, read from the bytes that it wrote. Such a `●` runs along a line, and a line
 * never goes through a card. A card at work has one too, at rest: in the very cell where its spinner turns. So a `●` is a
 * hand-off unless it is in the header, or in a cell that a spinner was in.
 */
const SPINNER = /[⠁-⣿]/;
const HEADER = 1;

/** Each cell (`row;column`, from 1) that `glyph` was written to, every time that it was. */
function cellsOf(bytes: string, glyph: (ch: string) => boolean): string[] {
  const out: string[] = [];
  let [row, col] = [0, 0]; // nowhere known yet
  for (const [part, move] of bytes.matchAll(/\x1b\[(\d+;\d+)H|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[\]_][^\x07\x1b]*(?:\x07|\x1b\\)|[^\x1b]/gu)) {
    if (move) [row, col] = move.split(';').map(Number) as [number, number];
    else if (!part.startsWith('\x1b')) {
      if (glyph(part)) out.push(`${row};${col}`);
      col++; // after a wide one the canvas always says where it goes on
    }
  }
  return out;
}

/** The cells of the hand-offs in `bytes`. `known`: bytes of the same picture in which each card at work turned its spinner. */
export function handoffs(bytes: string, known = bytes): string[] {
  const badges = new Set(cellsOf(known, (ch) => SPINNER.test(ch)));
  return cellsOf(bytes, (ch) => ch === '●').filter((cell) => !cell.startsWith(`${HEADER};`) && !badges.has(cell));
}
