/**
 * Hot-path helpers for the search index's file enumeration and metadata
 * backfill. Preserve the legacy output exactly without generating intermediate
 * split arrays or joining the same path prefixes repeatedly.
 */

/** Identical to `const parts = p.split("/"); parts.slice(0,-1).map((_,i) =>
 * parts.slice(0,i+1).join("/"))`, including repeated/leading/trailing slashes.
 * Repository-relative paths are normally normalized, but import/reconcile
 * must not silently change historical path semantics.
 */
export function ancestorPaths(entryPath: string): string[] {
  const out: string[] = []
  for (let slash = entryPath.indexOf("/"); slash !== -1; slash = entryPath.indexOf("/", slash + 1)) {
    out.push(entryPath.slice(0, slash))
  }
  return out
}

/** The count returned by `text.split("\n").length`, including empty input,
 * terminal newline, CRLF and Unicode content, without building substrings.
 */
export function lineCountWithoutSplit(text: string): number {
  let count = 1
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) count++
  return count
}
