/** Drop just this load's error. An object URL belongs to a local draft, not to the Host ticket cache. */
export function clearImageFailure(failures: ReadonlyMap<string, string>, url: string | null) {
  if (url === null || !failures.has(url)) return failures;
  const next = new Map(failures);
  next.delete(url);
  return next;
}
