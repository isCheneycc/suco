import { setTimeout as delay } from "node:timers/promises";
import { isCodexWriterConflict } from "@suco/protocol";
import { ResumeUnavailable } from "../contract.ts";
import { INVALID_REQUEST } from "./protocol.ts";
import { type CodexAppServer, RpcError } from "./appServer.ts";

/** A second app-server can report notLoaded yet refuse a write because another process owns the rollout. */
export function isCodexLockError(error: unknown): boolean {
  return error instanceof RpcError && /\b(lock(?:ed|ing)?|busy|already in use|active writer)\b/i.test(error.message);
}

/** Deterministic safety refusal during rearchive (e.g. missing persisted fingerprint or external divergence). */
export class RearchiveRefusedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "RearchiveRefusedError";
  }
}

export interface RearchiveHandle {
  effectId: number;
  hadOwnership: boolean;
  afterSequence: number;
  fingerprint: string | null;
}

export interface ArchiveOwnership {
  owns(id: string): boolean;
  claim(id: string): void;
  release(id: string): void;
  beginRearchive?(id: string, fingerprint?: string | null): RearchiveHandle;
  updateRearchiveFingerprint?(effectId: number, fingerprint: string): void;
  checkRearchive?(
    handle: Pick<RearchiveHandle, "effectId" | "hadOwnership" | "afterSequence">,
    id: string,
    hasActiveSession?: (nativeThreadId: string) => boolean,
  ): "ready" | "busy" | "obsolete";
  completeRearchive?(effectId: number): void;
  recordRearchiveError?(effectId: number, error: string, delayMs?: number): void;
  failRearchive?(effectId: number, error: string): void;
}

export interface ArchiveIdleOptions {
  claimOwnership?: boolean;
  expectedFingerprint?: string | null;
  requireFingerprint?: boolean;
}

type Server = Pick<CodexAppServer, "request">;
interface NativeThread {
  id: string;
  status?: { type?: string };
  updatedAt?: string | number | null;
}
interface Page {
  data: NativeThread[];
  nextCursor: string | null;
}

function threadFingerprint(thread?: NativeThread | null): string | null {
  const value = thread?.updatedAt;
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : null;
  if (typeof value === "string") return value.trim() !== "" ? value : null;
  return null;
}

async function listedThread(server: Server, id: string, archived: boolean): Promise<NativeThread | null> {
  const result = await server.request<Page>("thread/list", { includedThreadIds: [id], archived, modelProviders: [] });
  if (!Array.isArray(result.data)) throw new Error("invalid Codex thread/list response");
  return result.data.find((t) => t.id === id) ?? null;
}

async function listed(server: Server, id: string, archived: boolean): Promise<boolean> {
  return (await listedThread(server, id, archived)) !== null;
}

/** The list is indexed. Missing from the archive alone does not prove a previous unarchive succeeded. */
export async function restoreOwned(
  server: Server,
  id: string,
  ownership: ArchiveOwnership,
  current: () => boolean,
): Promise<void> {
  if (!ownership.owns(id)) return;
  if (await listed(server, id, true)) {
    if (!current()) return;
    await unarchive(server, id, ownership);
  } else {
    if (!(await listed(server, id, false)))
      throw new Error("cannot confirm Codex archive status", { cause: { nativeThreadId: id } });
    ownership.release(id);
  }
}

async function unarchive(server: Server, id: string, ownership?: ArchiveOwnership): Promise<NativeThread> {
  const result = await server.request<{ thread: NativeThread }>("thread/unarchive", { threadId: id });
  if (result.thread?.id !== id)
    throw new Error("Codex did not restore the requested thread", { cause: { nativeThreadId: id } });
  ownership?.release(id);
  return result.thread;
}

function isTransientOrLockError(error: unknown): boolean {
  if (!(error instanceof RpcError) || isCodexLockError(error)) return true;
  // A matching archive must never turn a lock or transport failure into a successful retry.
  return /\b(timeout|timed out|disconnected|connection|transport|temporarily unavailable)\b/i.test(error.message);
}

function isExplicitArchiveRefusal(error: RpcError): boolean {
  return /\bis archived\b|\barchived (?:session|thread)\b|\bunarchive it first\b/i.test(error.message);
}

/** Only a refusal of the original request is eligible for the Host's fresh-context fallback. */
export async function useConversation(
  server: Server,
  id: string,
  method: "thread/resume",
  params: Record<string, unknown>,
  ownership?: ArchiveOwnership,
  {
    readOnly,
    authorizeNative,
    onWriterConflict,
  }: { readOnly?: boolean; authorizeNative?: () => void; onWriterConflict?: () => Promise<void> } = {},
) {
  const request = async () => {
    // Retry only an explicit refusal before turn/start. Never replay an ambiguous delivery.
    const waits = [200, 600];
    for (let attempt = 0; ; attempt++) {
      authorizeNative?.();
      try {
        return await server.request(method, params);
      } catch (error) {
        const wait = waits[attempt];
        if (readOnly || wait === undefined || !(error instanceof RpcError) || !isCodexWriterConflict(error.message))
          throw error;
        if (attempt === 0) await onWriterConflict?.();
        await delay(wait);
      }
    }
  };
  if (readOnly) return request();
  if (ownership?.owns(id)) {
    await restoreOwned(server, id, ownership, () => {
      authorizeNative?.();
      return true;
    });
    return request();
  }
  try {
    return await request();
  } catch (error) {
    if (isTransientOrLockError(error)) throw error;
    const rpcError = error as RpcError;
    if (!isExplicitArchiveRefusal(rpcError)) {
      let archived: boolean;
      try {
        archived = await listed(server, id, true);
      } catch (lookup) {
        throw new AggregateError([rpcError, lookup], `${rpcError.message}; archive lookup failed: ${String(lookup)}`, {
          cause: lookup,
        });
      }
      if (!archived) {
        if (rpcError.code !== INVALID_REQUEST) throw rpcError;
        throw new ResumeUnavailable(rpcError.message, { cause: rpcError });
      }
    }
    authorizeNative?.();
    await unarchive(server, id, ownership);
    return request();
  }
}

/**
 * Forks a Codex thread without changing the source thread's archive state or ownership.
 * Tries `thread/fork` directly first (even if Suco owns an archive marker). Only if confirmed archived,
 * persists a durable `rearchive` compensation intent BEFORE temporarily unarchiving (without releasing
 * ownership), retries the fork, and restores the source archive state in `finally` (with outbox fallback
 * across failures or restarts).
 */
export async function forkPreservingArchive(
  server: Server,
  id: string,
  params: Record<string, unknown>,
  ownership?: ArchiveOwnership,
  options: {
    readOnly?: boolean;
    authorizeNative?: () => void;
    releaseSession?: () => Promise<boolean>;
    hasActiveSession?: (nativeThreadId: string) => boolean;
  } = {},
) {
  const { readOnly, authorizeNative, releaseSession = async () => true, hasActiveSession } = options;
  const request = () => {
    authorizeNative?.();
    return server.request("thread/fork", params);
  };
  if (readOnly) return request();
  try {
    return await request();
  } catch (error) {
    if (isTransientOrLockError(error)) throw error;
    const rpcError = error as RpcError;
    const explicit = isExplicitArchiveRefusal(rpcError);
    let matched: NativeThread | null;
    try {
      matched = await listedThread(server, id, true);
    } catch (lookup) {
      throw new AggregateError([rpcError, lookup], `${rpcError.message}; archive lookup failed: ${String(lookup)}`, {
        cause: lookup,
      });
    }
    if (!matched && !explicit) {
      if (rpcError.code !== INVALID_REQUEST) throw rpcError;
      throw new ResumeUnavailable(rpcError.message, { cause: rpcError });
    }
    // Gate 1: check authorization right after confirming archive refusal (before extra reads).
    authorizeNative?.();
    // Gate 2: require a reliable pre-unarchive fingerprint before unarchiving.
    let fingerprint = threadFingerprint(matched);
    let readError: unknown;
    if (fingerprint === null) {
      try {
        const { thread } = await server.request<{ thread: NativeThread }>("thread/read", {
          threadId: id,
          includeTurns: false,
        });
        if (thread?.id === id) fingerprint = threadFingerprint(thread);
      } catch (err) {
        readError = err;
      }
    }
    if (fingerprint === null) {
      throw Object.assign(
        new Error(
          "Cannot fork archived Codex conversation: unable to verify thread fingerprint to safely restore archive state",
          { cause: error },
        ),
        {
          nativeThreadId: id,
          ...(readError !== undefined ? { errors: [readError] } : {}),
        },
      );
    }
    // Gate 3: require durable rearchive compensation hooks, recheck authorization, and persist before unarchiving.
    if (
      !ownership?.beginRearchive ||
      !ownership.checkRearchive ||
      !ownership.completeRearchive ||
      !ownership.recordRearchiveError
    ) {
      throw Object.assign(
        new Error("Cannot fork archived Codex conversation: durable rearchive tracking is unavailable", {
          cause: error,
        }),
        { nativeThreadId: id },
      );
    }
    authorizeNative?.();
    const handle = ownership.beginRearchive(id, fingerprint);
    try {
      // Never release archive ownership during a temporary unarchive for fork.
      const unarchived = await unarchive(server, id);
      const fp = threadFingerprint(unarchived);
      if (fp !== null && fp !== handle.fingerprint) {
        handle.fingerprint = fp;
        ownership.updateRearchiveFingerprint?.(handle.effectId, fp);
      }
      return await request();
    } finally {
      await compensateRearchive(server, id, ownership, handle, releaseSession, hasActiveSession);
    }
  }
}

async function compensateRearchive(
  server: Server,
  id: string,
  ownership: ArchiveOwnership | undefined,
  handle: RearchiveHandle | null,
  releaseSession: () => Promise<boolean>,
  hasActiveSession?: (nativeThreadId: string) => boolean,
): Promise<void> {
  if (!ownership) return;
  if (!handle || !ownership.checkRearchive) {
    try {
      await archiveIdle(server, id, ownership, () => true, releaseSession, { claimOwnership: false });
    } catch {
      // Best-effort when running without durable outbox ownership.
    }
    return;
  }
  const initial = ownership.checkRearchive(handle, id, hasActiveSession);
  if (initial === "obsolete") {
    ownership.completeRearchive?.(handle.effectId);
    return;
  }
  if (initial === "busy") {
    ownership.recordRearchiveError?.(handle.effectId, "Codex conversation still in use", 30_000);
    return;
  }
  const state: { last: "ready" | "busy" | "obsolete" } = { last: "ready" };
  const current = () => {
    state.last = ownership.checkRearchive!(handle, id, hasActiveSession);
    return state.last === "ready";
  };
  try {
    const settled = await archiveIdle(server, id, ownership, current, releaseSession, {
      claimOwnership: handle.hadOwnership,
      expectedFingerprint: handle.fingerprint,
      requireFingerprint: true,
    });
    if (state.last === "obsolete") {
      ownership.completeRearchive?.(handle.effectId);
    } else if (!settled || state.last === "busy") {
      ownership.recordRearchiveError?.(
        handle.effectId,
        state.last === "busy" ? "Codex conversation still in use" : "Codex has unfinished work",
        30_000,
      );
    } else {
      ownership.completeRearchive?.(handle.effectId);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof RearchiveRefusedError) {
      if (ownership.failRearchive) ownership.failRearchive(handle.effectId, message);
      else ownership.recordRearchiveError?.(handle.effectId, message, 0);
      return;
    }
    ownership.recordRearchiveError?.(handle.effectId, message, isCodexLockError(error) ? 30_000 : 0);
  }
}

async function idle(server: Server, thread: NativeThread): Promise<boolean> {
  const status = thread.status?.type;
  if (status !== "idle" && status !== "notLoaded") return false;
  const params = { threadId: thread.id };
  const { goal } = await server.request<{ goal: unknown }>("thread/goal/get", params);
  if (goal !== null && (typeof goal !== "object" || !("status" in goal) || goal.status !== "complete")) return false;
  const queue = await server.request<Page>("thread/queue/list", params);
  if (!Array.isArray(queue.data) || queue.data.length || queue.nextCursor !== null) return false;
  // Unloaded threads have no process on this server. backgroundTerminals/list refuses them with "thread not found".
  if (status === "notLoaded") return true;
  const terminals = await server.request<Page>("thread/backgroundTerminals/list", params);
  return Array.isArray(terminals.data) && !terminals.data.length && terminals.nextCursor === null;
}

async function descendantsIdle(server: Server, id: string): Promise<boolean> {
  let cursor: string | null = null;
  do {
    const result: Page = await server.request("thread/list", {
      ancestorThreadId: id,
      modelProviders: [],
      sourceKinds: ["subAgent", "subAgentReview", "subAgentCompact", "subAgentThreadSpawn", "subAgentOther"],
      cursor,
    });
    if (!Array.isArray(result.data) || result.nextCursor === undefined) throw new Error("invalid Codex subagent list");
    for (const child of result.data) if (!(await idle(server, child))) return false;
    cursor = result.nextCursor;
  } while (cursor);
  return true;
}

/** Returns false for work still running. Unknown or missing native threads never count as archived. */
export async function archiveIdle(
  server: Server,
  id: string,
  ownership: ArchiveOwnership,
  current: () => boolean,
  releaseSession: () => Promise<boolean>,
  options: ArchiveIdleOptions = {},
): Promise<boolean> {
  const claimOwnership = options.claimOwnership ?? true;
  if (await listed(server, id, true)) return true;
  const { thread } = await server.request<{ thread: NativeThread }>("thread/read", {
    threadId: id,
    includeTurns: false,
  });
  if (thread.id !== id) throw new Error("Codex did not return the requested thread", { cause: { nativeThreadId: id } });
  if (options.requireFingerprint || options.expectedFingerprint != null) {
    const expected = options.expectedFingerprint ?? null;
    const actual = threadFingerprint(thread);
    if (expected === null || actual === null) {
      throw new RearchiveRefusedError("cannot verify Codex thread fingerprint before rearchiving", {
        cause: { nativeThreadId: id },
      });
    }
    if (actual !== expected) {
      throw new RearchiveRefusedError("Codex thread changed while temporarily unarchived", {
        cause: { nativeThreadId: id },
      });
    }
  }
  if (!(await idle(server, thread)) || !(await descendantsIdle(server, id))) return false;
  if (!current()) return true;
  if (!(await releaseSession())) return false;
  if (!current()) return true;
  if (claimOwnership) ownership.claim(id);
  try {
    await server.request("thread/archive", { threadId: id });
  } catch (error) {
    // A server refusal is definitive. Lost replies leave the marker for reconciliation on retry.
    if (claimOwnership && error instanceof RpcError) ownership.release(id);
    throw error;
  }
  return true;
}
