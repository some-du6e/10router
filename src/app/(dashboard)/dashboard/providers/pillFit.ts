// Room kept at the end of a collapsed pill row for the "+N" button.
const MORE_BUTTON_WIDTH = 40;
const PILL_GAP = 6;

/**
 * How many pills of `widths` px fit whole in `available` px on one line,
 * leaving room for "+N" when some don't. Always at least one.
 */
export function pillsThatFit(widths: number[], available: number, gap = PILL_GAP, moreWidth = MORE_BUTTON_WIDTH): number {
  const total = widths.reduce((sum, w, i) => sum + w + (i ? gap : 0), 0);
  if (total <= available) return widths.length;
  let used = 0;
  let count = 0;
  for (const w of widths) {
    const next = used + (count ? gap : 0) + w;
    if (next + gap + moreWidth > available) break;
    used = next;
    count += 1;
  }
  return Math.max(1, count);
}
