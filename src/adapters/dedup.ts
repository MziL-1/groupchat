/** Replay-dedup memory cap per id set (oldest ids evicted first). */
export const DEDUP_CAP = 2000;

/**
 * Remember one replay-dedup id while keeping the set bounded. Insertion
 * order lets the oldest entry be dropped once the cap is exceeded — an
 * unbounded Set of every message/inbox id seen would grow for the whole
 * life of a long-running process.
 */
export function rememberBounded(
  set: Set<string>,
  id: string,
  cap: number = DEDUP_CAP,
): void {
  set.add(id);
  while (set.size > cap) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}
