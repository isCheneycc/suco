import { deviceCache } from "./host.ts";
// In-memory delegation failure read state: kept in a leaf store (no feature imports) so both `side.ts`
// and `ThreadList.tsx` can read and update it without creating a module initialization cycle.
import { signal } from "nsh";

/** Failures the user has looked at (`failureKey`). */
export const seenFailures = signal<ReadonlySet<string>>(new Set());
/** Failures from before the app started count as seen. */
export const SEEN_SINCE = Date.now();

deviceCache.onClear(() => {
  seenFailures.set(new Set());
});
