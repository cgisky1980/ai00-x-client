export interface AvatarWindowRange {
  start: number;
  end: number;
  top: number;
  bottom: number;
}

/** Count-based overscan; all geometry comes from measured DOM rows, never magic pixels. */
export function avatarWindowRange(
  itemCount: number,
  rowHeight: number,
  viewportHeight: number,
  scrollTop: number,
  focusIndex: number,
  overscan = 3,
): AvatarWindowRange {
  if (itemCount === 0) return { start: 0, end: 0, top: 0, bottom: 0 };
  if (rowHeight <= 0 || viewportHeight <= 0) return { start: 0, end: itemCount, top: 0, bottom: 0 };
  const visibleStart = Math.floor(scrollTop / rowHeight);
  const visibleEnd = Math.ceil((scrollTop + viewportHeight) / rowHeight);
  const start = Math.max(0, Math.min(itemCount - 1, Math.min(visibleStart, focusIndex) - overscan));
  const end = Math.min(itemCount, Math.max(visibleEnd, focusIndex + 1) + overscan);
  return {
    start,
    end,
    top: start * rowHeight,
    bottom: Math.max(0, itemCount - end) * rowHeight,
  };
}
