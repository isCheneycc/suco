import type { ChangedFile, GitFileDiff, Thread } from "@suco/protocol/client";
import {
  ByteBudgetLruCache,
  DIFF_CACHE_MAX_BYTES,
  DIFF_CACHE_MAX_ENTRIES,
  DIFF_CACHE_MAX_ITEM_BYTES,
  trimMapLru,
} from "./boundedCache.ts";
import type { MemoryPressureLevel } from "./memoryGovernor.ts";

export interface FileQuery {
  threadId: string;
  workspaceId: string;
  path: string;
  revision: number;
}
export interface DiffQuery extends FileQuery {
  oldPath: string | null;
}

interface Reads {
  change: (query: FileQuery) => Promise<ChangedFile | null>;
  diff: (query: DiffQuery) => Promise<GitFileDiff>;
}

export interface DiffCacheOptions {
  maxDiffEntries?: number;
  maxDiffBytes?: number;
  maxSingleDiffBytes?: number;
}

export function estimateDiffBytes(diff: GitFileDiff): number {
  return 256 + (diff.path.length + diff.patch.length) * 2;
}

// Bound retained metadata even across many workspaces. A failed request may be retried immediately.
function cached<T>(cache: Map<string, Promise<T>>, key: string, read: () => Promise<T>) {
  const known = cache.get(key);
  if (known) return known;
  const pending = read();
  cache.set(key, pending);
  if (cache.size > 32) cache.delete(cache.keys().next().value!);
  void pending.catch(() => {
    if (cache.get(key) === pending) cache.delete(key);
  });
  return pending;
}

const identity = (q: FileQuery) => [q.threadId, q.workspaceId, q.path, q.revision];
const threadPrefix = (threadId: string) => `[${JSON.stringify(threadId)},`;

/** Shared by list rows and file tabs. Ownership belongs to the asking thread, even on the same checkout. */
export function createDiffData(reads: Reads, options: DiffCacheOptions = {}) {
  const maxEntries = options.maxDiffEntries ?? DIFF_CACHE_MAX_ENTRIES;
  const maxBytes = options.maxDiffBytes ?? DIFF_CACHE_MAX_BYTES;
  const maxItemBytes = options.maxSingleDiffBytes ?? DIFF_CACHE_MAX_ITEM_BYTES;
  const changes = new Map<string, Promise<ChangedFile | null>>();
  const settledDiffs = new ByteBudgetLruCache<Promise<GitFileDiff>>({
    maxEntries,
    maxBytes,
    maxItemBytes,
  });
  const inFlightDiffs = new Map<string, Promise<GitFileDiff>>();
  let generation = 0;

  const change = (q: FileQuery) => cached(changes, JSON.stringify(identity(q)), () => reads.change(q));
  const diff = (q: DiffQuery) => {
    const key = JSON.stringify([...identity(q), q.oldPath]);
    const warm = settledDiffs.get(key);
    if (warm) return warm;
    const inflight = inFlightDiffs.get(key);
    if (inflight) return inflight;

    const mine = generation;
    const pending = reads.diff(q);
    inFlightDiffs.set(key, pending);
    void pending.then(
      (result) => {
        if (inFlightDiffs.get(key) !== pending) return;
        inFlightDiffs.delete(key);
        if (mine !== generation) return;
        // Oversized diffs bypass the warm cache automatically via `maxItemBytes` while keeping in-flight dedup intact.
        settledDiffs.set(key, pending, estimateDiffBytes(result));
      },
      () => {
        if (inFlightDiffs.get(key) === pending) inFlightDiffs.delete(key);
      },
    );
    return pending;
  };
  return {
    change,
    diff,
    estimatedBytes: () => settledDiffs.totalBytes + changes.size * 256,
    forgetThread(threadId: string) {
      const prefix = threadPrefix(threadId);
      for (const key of changes.keys()) {
        if (key.startsWith(prefix)) changes.delete(key);
      }
      for (const key of inFlightDiffs.keys()) {
        if (key.startsWith(prefix)) inFlightDiffs.delete(key);
      }
      settledDiffs.deleteWhere((key) => key.startsWith(prefix));
    },
    trim(level: MemoryPressureLevel) {
      if (level === "critical") {
        generation++;
        changes.clear();
        settledDiffs.clear();
        return;
      }
      if (level === "high") {
        trimMapLru(changes, 16);
        settledDiffs.trimTo(Math.max(1, Math.floor(maxEntries / 2)), Math.max(1, Math.floor(maxBytes / 2)));
      }
    },
    clear() {
      generation++;
      changes.clear();
      inFlightDiffs.clear();
      settledDiffs.clear();
    },
  };
}

type Binding = Pick<Thread, "id" | "workspaceId" | "createdAt">;

/** Keep an instance token across normal snapshot refreshes. Deletion retires it even if an ID is reused. */
export function changeBindings(onForget: (threadId: string) => void) {
  const known = new Map<string, Binding>();
  const forget = (id: string) => {
    known.delete(id);
    onForget(id);
  };
  const same = (a: Binding, b: Binding | undefined) => a.workspaceId === b?.workspaceId && a.createdAt === b.createdAt;
  return {
    track(thread: Binding) {
      const previous = known.get(thread.id);
      if (previous && same(previous, thread)) return;
      if (previous) forget(thread.id);
      const { id, workspaceId, createdAt } = thread;
      known.set(id, { id, workspaceId, createdAt });
    },
    capture(id: string) {
      const token = known.get(id);
      return () => !!token && known.get(id) === token;
    },
    reconcile(threads: ReadonlyMap<string, Binding>) {
      for (const [id, binding] of known) if (!same(binding, threads.get(id))) forget(id);
    },
    forget,
    clear: () => known.clear(),
  };
}
