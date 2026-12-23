/** Helpers for the adapters' `confusionWarning` texts (see "Dependency confusion" in docs/spec.md). */

/** Sorted, deduplicated. */
export function uniqueSorted(items: readonly string[]): string[] {
  return [...new Set(items)].sort();
}

/** `a`, `a and b`, `a, b and c`. */
export function listOf(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}
