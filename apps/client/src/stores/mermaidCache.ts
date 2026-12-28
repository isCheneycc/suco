// Pure bounded Mermaid SVG render cache, in-flight request coalescer, and ref-counted display URL lease manager.
// Zero NSH imports so `node:test` covers eviction, coalescing, stale-response fencing, URL lifecycle, and pressure trims directly.
import {
  isWellFormedText,
  MERMAID_MAX_SOURCE_LENGTH,
  MERMAID_MAX_SVG_BYTES,
  type RpcParams,
  type RpcResult,
} from "@suco/protocol/client";
import { ByteBudgetLruCache } from "./boundedCache.ts";
import type { MemoryPressureLevel } from "./memoryGovernor.ts";

/** Bumped whenever client/Host SVG rendering semantics change incompatibly. */
export const MERMAID_RENDER_VERSION = 1;
export const MERMAID_CACHE_MAX_ENTRIES = 48;
export const MERMAID_CACHE_MAX_BYTES = 8 * 1024 * 1024;
export const MERMAID_CACHE_MAX_ITEM_BYTES = MERMAID_MAX_SVG_BYTES;
export const MERMAID_FAILURE_CACHE_MAX_ENTRIES = 128;
export const MERMAID_FAILURE_CACHE_MAX_BYTES = 512 * 1024;

export type MermaidTheme = RpcParams<"mermaid.render">["theme"];
export type MermaidRenderResult = RpcResult<"mermaid.render">;
export type MermaidRenderFailureReason = Extract<MermaidRenderResult, { ok: false }>["reason"];
export type MermaidDeterministicFailureReason = "invalid" | "limit" | "invalid_params" | "frame_too_large";
export type MermaidTransientFailureReason =
  | "busy"
  | "timeout"
  | "failed"
  | "connection_lost"
  | "not_ready"
  | "internal";

export interface MermaidDiagramPayload {
  readonly svg: string;
  readonly width: number;
  readonly height: number;
  readonly bytes: number;
}

export interface MermaidDisplayLease {
  readonly key: string;
  readonly url: string;
  readonly width: number;
  readonly height: number;
  readonly bytes: number;
  readonly theme: MermaidTheme;
  readonly envKey: string;
  readonly epoch: number;
  release(): void;
}

export type MermaidPeekOutcome =
  | { readonly status: "hit"; readonly key: string; readonly epoch: number; readonly payload: MermaidDiagramPayload }
  | {
      readonly status: "failed";
      readonly key: string;
      readonly reason: MermaidDeterministicFailureReason;
      readonly retryable: false;
    }
  | { readonly status: "miss"; readonly key: string; readonly epoch: number };

export type MermaidRenderOutcome =
  | {
      readonly status: "ok" | "hit";
      readonly key: string;
      readonly epoch: number;
      readonly payload: MermaidDiagramPayload;
    }
  | {
      readonly status: "failed";
      readonly key: string;
      readonly reason: MermaidDeterministicFailureReason;
      readonly retryable: false;
    }
  | {
      readonly status: "transient";
      readonly key: string;
      readonly reason: MermaidTransientFailureReason;
      readonly retryOnReconnect: true;
      readonly autoRetry: boolean;
    }
  | { readonly status: "forbidden" }
  | { readonly status: "stale" };

export interface MermaidUrlFactory {
  create(svg: string): string;
  revoke(url: string): void;
}

export interface MermaidRenderStoreOptions {
  readonly render: (params: RpcParams<"mermaid.render">) => Promise<MermaidRenderResult>;
  readonly urlFactory: MermaidUrlFactory;
  readonly renderVersion?: number;
  readonly maxEntries?: number;
  readonly maxBytes?: number;
  readonly maxItemBytes?: number;
  readonly maxFailureEntries?: number;
  readonly byteLength?: (value: string) => number;
  readonly onInvalidate?: (epoch: number) => void;
  readonly onForbidden?: () => void;
}

export interface MermaidRenderStore {
  epoch(): number;
  peek(envKey: string, source: string, theme: MermaidTheme): MermaidPeekOutcome;
  render(
    envKey: string,
    source: string,
    theme: MermaidTheme,
    isContextValid?: () => boolean,
  ): Promise<MermaidRenderOutcome>;
  acquireLease(
    envKey: string,
    source: string,
    theme: MermaidTheme,
    payload: MermaidDiagramPayload,
    expectedEpoch: number,
  ): MermaidDisplayLease | null;
  markDecodeFailed(envKey: string, source: string, theme: MermaidTheme, expectedEpoch: number): void;
  clear(): void;
  trim(level: MemoryPressureLevel): void;
  estimatedBytes(): number;
  stats(): {
    readonly cachedEntries: number;
    readonly cachedBytes: number;
    readonly failureEntries: number;
    readonly inFlightCount: number;
    readonly activeUrls: number;
  };
}

const utf8Encoder = new TextEncoder();

export function defaultUtf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

export function isValidMermaidSourceInput(source: string): boolean {
  return (
    source.length > 0 &&
    source.length <= MERMAID_MAX_SOURCE_LENGTH &&
    source.trim().length > 0 &&
    isWellFormedText(source)
  );
}

/**
 * Unambiguous composite key scoped to `(envKey, renderVersion, theme, source)` with length prefixes so arbitrary
 * source characters (including NUL or newlines) can never collide across environments or themes.
 */
export function mermaidCacheKey(envKey: string, renderVersion: number, theme: MermaidTheme, source: string): string {
  return `${envKey.length}:${envKey}|v${renderVersion}|${theme}|${source}`;
}

export type ClassifiedMermaidRpcError =
  | { readonly kind: "forbidden" }
  | { readonly kind: "deterministic"; readonly reason: MermaidDeterministicFailureReason }
  | { readonly kind: "transient"; readonly reason: MermaidTransientFailureReason };

export function classifyMermaidRpcError(error: unknown): ClassifiedMermaidRpcError {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  if (code === "forbidden") return { kind: "forbidden" };
  if (code === "invalid_params") return { kind: "deterministic", reason: "invalid_params" };
  if (code === "frame_too_large") return { kind: "deterministic", reason: "frame_too_large" };
  if (code === "connection_lost" || code === "not_ready" || code === "timeout" || code === "internal") {
    return { kind: "transient", reason: code };
  }
  return { kind: "transient", reason: "internal" };
}

interface LiveUrlEntry {
  readonly url: string;
  readonly epoch: number;
  refs: number;
  active: boolean;
}

interface InFlightEntry {
  readonly epoch: number;
  readonly promise: Promise<MermaidRenderOutcome>;
}

// Charge the whole key (including source) as two bytes per UTF-16 code unit.
const estimatedKeyBytes = (key: string) => key.length * 2;
const FAILURE_ENTRY_ESTIMATED_BYTES = 64;

export function createMermaidRenderStore(options: MermaidRenderStoreOptions): MermaidRenderStore {
  const renderVersion = options.renderVersion ?? MERMAID_RENDER_VERSION;
  const maxEntries = Math.max(1, Math.floor(options.maxEntries ?? MERMAID_CACHE_MAX_ENTRIES));
  const maxBytes = Math.max(1, Math.floor(options.maxBytes ?? MERMAID_CACHE_MAX_BYTES));
  const maxItemBytes = Math.max(
    1,
    Math.min(maxBytes, Math.floor(options.maxItemBytes ?? MERMAID_CACHE_MAX_ITEM_BYTES)),
  );
  const maxFailureEntries = Math.max(1, Math.floor(options.maxFailureEntries ?? MERMAID_FAILURE_CACHE_MAX_ENTRIES));
  const byteLength = options.byteLength ?? defaultUtf8ByteLength;

  const svgCache = new ByteBudgetLruCache<MermaidDiagramPayload>({
    maxEntries,
    maxBytes,
  });
  const failureCache = new ByteBudgetLruCache<MermaidDeterministicFailureReason>({
    maxEntries: maxFailureEntries,
    maxBytes: MERMAID_FAILURE_CACHE_MAX_BYTES,
  });
  const inFlight = new Map<string, InFlightEntry>();
  const liveUrls = new Map<string, LiveUrlEntry>();

  let currentEpoch = 0;

  function recordDeterministicFailure(key: string, reason: MermaidDeterministicFailureReason): void {
    svgCache.delete(key);
    failureCache.set(key, reason, estimatedKeyBytes(key) + FAILURE_ENTRY_ESTIMATED_BYTES);
  }

  function clear(): void {
    currentEpoch += 1;
    svgCache.clear();
    failureCache.clear();
    inFlight.clear();
    const urls = [...liveUrls.values()];
    liveUrls.clear();
    for (const entry of urls) {
      if (!entry.active) continue;
      entry.active = false;
      entry.refs = 0;
      try {
        options.urlFactory.revoke(entry.url);
      } catch {
        // Best-effort revocation during invalidation.
      }
    }
    options.onInvalidate?.(currentEpoch);
  }

  function peek(envKey: string, source: string, theme: MermaidTheme): MermaidPeekOutcome {
    const key = mermaidCacheKey(envKey, renderVersion, theme, source);
    if (!isValidMermaidSourceInput(source)) {
      return { status: "failed", key, reason: "invalid_params", retryable: false };
    }
    const cached = svgCache.get(key);
    if (cached) {
      return { status: "hit", key, epoch: currentEpoch, payload: cached };
    }
    const failed = failureCache.get(key);
    if (failed !== undefined) {
      return { status: "failed", key, reason: failed, retryable: false };
    }
    return { status: "miss", key, epoch: currentEpoch };
  }

  function render(
    envKey: string,
    source: string,
    theme: MermaidTheme,
    isContextValid?: () => boolean,
  ): Promise<MermaidRenderOutcome> {
    const peeked = peek(envKey, source, theme);
    if (peeked.status === "hit") {
      return Promise.resolve({ status: "hit", key: peeked.key, epoch: peeked.epoch, payload: peeked.payload });
    }
    if (peeked.status === "failed") {
      return Promise.resolve(peeked);
    }

    const requestEpoch = currentEpoch;
    const key = peeked.key;
    const existing = inFlight.get(key);
    if (existing && existing.epoch === requestEpoch) {
      return existing.promise;
    }

    const isStillValid = () => requestEpoch === currentEpoch && (isContextValid ? isContextValid() : true);

    const promise: Promise<MermaidRenderOutcome> = options
      .render({ source, theme })
      .then((result): MermaidRenderOutcome => {
        if (!isStillValid()) return { status: "stale" };

        if (result.ok) {
          if (
            !result.svg.startsWith("<svg") ||
            !Number.isFinite(result.width) ||
            !Number.isFinite(result.height) ||
            result.width <= 0 ||
            result.height <= 0
          ) {
            recordDeterministicFailure(key, "invalid");
            return { status: "failed", key, reason: "invalid", retryable: false };
          }
          const bytes = byteLength(result.svg);
          if (bytes <= 0 || bytes > MERMAID_MAX_SVG_BYTES) {
            recordDeterministicFailure(key, "limit");
            return { status: "failed", key, reason: "limit", retryable: false };
          }
          const payload: MermaidDiagramPayload = {
            svg: result.svg,
            width: result.width,
            height: result.height,
            bytes,
          };
          failureCache.delete(key);
          // Oversized relative to `maxItemBytes` bypasses LRU without wiping warm entries, still displaying on demand.
          if (bytes <= maxItemBytes) svgCache.set(key, payload, bytes + estimatedKeyBytes(key));
          return { status: "ok", key, epoch: requestEpoch, payload };
        }

        if (result.reason === "invalid" || result.reason === "limit") {
          recordDeterministicFailure(key, result.reason);
          return { status: "failed", key, reason: result.reason, retryable: false };
        }

        return {
          status: "transient",
          key,
          reason: result.reason,
          retryOnReconnect: true,
          autoRetry: result.reason === "busy",
        };
      })
      .catch((error): MermaidRenderOutcome => {
        if (!isStillValid()) return { status: "stale" };
        const classified = classifyMermaidRpcError(error);
        if (classified.kind === "forbidden") {
          options.onForbidden?.();
          clear();
          return { status: "forbidden" };
        }
        if (classified.kind === "deterministic") {
          recordDeterministicFailure(key, classified.reason);
          return { status: "failed", key, reason: classified.reason, retryable: false };
        }
        return {
          status: "transient",
          key,
          reason: classified.reason,
          retryOnReconnect: true,
          autoRetry: false,
        };
      })
      .finally(() => {
        if (inFlight.get(key)?.promise === promise) {
          inFlight.delete(key);
        }
      });

    inFlight.set(key, { epoch: requestEpoch, promise });
    return promise;
  }

  function acquireLease(
    envKey: string,
    source: string,
    theme: MermaidTheme,
    payload: MermaidDiagramPayload,
    expectedEpoch: number,
  ): MermaidDisplayLease | null {
    if (expectedEpoch !== currentEpoch) return null;
    const key = mermaidCacheKey(envKey, renderVersion, theme, source);
    let entry = liveUrls.get(key);
    if (entry && entry.active && entry.epoch === currentEpoch) {
      entry.refs += 1;
    } else {
      let url: string;
      try {
        url = options.urlFactory.create(payload.svg);
      } catch {
        return null;
      }
      entry = { url, epoch: currentEpoch, refs: 1, active: true };
      liveUrls.set(key, entry);
    }

    const boundEntry = entry;
    let released = false;
    return {
      key,
      url: boundEntry.url,
      width: payload.width,
      height: payload.height,
      bytes: payload.bytes,
      theme,
      envKey,
      epoch: boundEntry.epoch,
      release() {
        if (released) return;
        released = true;
        if (!boundEntry.active) return;
        boundEntry.refs -= 1;
        if (boundEntry.refs <= 0) {
          boundEntry.active = false;
          if (liveUrls.get(key) === boundEntry) liveUrls.delete(key);
          try {
            options.urlFactory.revoke(boundEntry.url);
          } catch {
            // Best-effort revocation when last consumer releases.
          }
        }
      },
    };
  }

  function markDecodeFailed(envKey: string, source: string, theme: MermaidTheme, expectedEpoch: number): void {
    if (expectedEpoch !== currentEpoch) return;
    const key = mermaidCacheKey(envKey, renderVersion, theme, source);
    recordDeterministicFailure(key, "invalid");
  }

  function trim(level: MemoryPressureLevel): void {
    if (level === "critical") {
      svgCache.clear();
      failureCache.clear();
      return;
    }
    if (level === "high") {
      svgCache.trimTo(Math.max(1, Math.floor(maxEntries / 2)), Math.max(maxItemBytes, Math.floor(maxBytes / 2)));
      failureCache.trimTo(Math.max(1, Math.floor(maxFailureEntries / 2)), MERMAID_FAILURE_CACHE_MAX_BYTES / 2);
    }
  }

  function estimatedBytes(): number {
    return svgCache.totalBytes + failureCache.totalBytes;
  }

  function stats() {
    return {
      cachedEntries: svgCache.size,
      cachedBytes: svgCache.totalBytes,
      failureEntries: failureCache.size,
      inFlightCount: inFlight.size,
      activeUrls: liveUrls.size,
    };
  }

  return {
    epoch: () => currentEpoch,
    peek,
    render,
    acquireLease,
    markDecodeFailed,
    clear,
    trim,
    estimatedBytes,
    stats,
  };
}
