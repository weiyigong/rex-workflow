/**
 * How many rounds a discussion that begins at `opener` has at most, each time that it is opened: the first one comes before
 * its loop. Every loop into it that no person takes adds its own, and they can take turns, so with more than one of them
 * there is no single number to tell (null).
 */
export function roundLimit(edges: readonly { from: string; to: string; loop: boolean; max: number | undefined }[], opener: string, isGate: (id: string) => boolean): number | null {
  const loops = edges.filter((e) => e.loop && !isGate(e.from));
  const [back, ...more] = loops.filter((e) => e.to === opener);
  if (!back || more.length || loops.some((e) => e.to === back.from)) return null;
  return (back.max ?? 1) + 1;
}
