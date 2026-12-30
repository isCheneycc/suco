// Runtime Host/NSH/native wiring for bounded image thumbnail reuse: connects `createThumbnailCacheStore`
// to `ImageThumbnail` (suco-native), Blob URLs, `MemoryGovernor`, `deviceCache`, `thread.rolledBack`,
// and live connection/authorization state.
import { batch, effect, signal, untracked } from "nsh";
import { ImageThumbnail } from "suco-native";
import { connection } from "./host.ts";
import { deviceCache, onOrchestrationEvent } from "../stores/host.ts";
import {
  getMemoryPressureLevel,
  registerManagedCache,
  registerMemoryPressureListener,
} from "../stores/memoryGovernor.ts";
import {
  createBoundedWorkQueue,
  createThumbnailCacheStore,
  resolveThumbnailAuthTransition,
  THUMBNAIL_CACHE_MAX_ITEM_BYTES,
  THUMBNAIL_SOURCE_MAX_BYTES,
  thumbnailCacheKey,
  type ThumbnailAuthIdentity,
  type ThumbnailAuthSnapshot,
  type ThumbnailDescriptor,
  type ThumbnailLease,
  type ThumbnailSize,
} from "../stores/thumbnailCache.ts";

export type { ThumbnailLease, ThumbnailSize };

const invalidationVersion = signal(0);

let activeIdentity: ThumbnailAuthIdentity | null = null;
let canUseCache = false;
let forbiddenSessionIdentity: object | null = null;

const warmQueue = createBoundedWorkQueue({ maxConcurrent: 2, maxQueued: 16 });
const activeControllers = new Set<AbortController>();

function abortAllInFlight(): void {
  warmQueue.clear();
  for (const controller of activeControllers) controller.abort();
  activeControllers.clear();
}

const store = createThumbnailCacheStore({
  urlFactory: {
    create(bytes, mime) {
      return URL.createObjectURL(new Blob([bytes], { type: mime }));
    },
    revoke(url) {
      URL.revokeObjectURL(url);
    },
  },
  onInvalidate() {
    invalidationVersion.set(untracked(invalidationVersion) + 1);
  },
});

function handleFullClear(): void {
  batch(() => {
    activeIdentity = null;
    canUseCache = false;
    forbiddenSessionIdentity = null;
    abortAllInFlight();
    store.clear();
  });
}

function readAuthSnapshot(): { sessionIdentity: object | null; snapshot: ThumbnailAuthSnapshot } {
  const status = connection.status();
  const session = connection.resourceSession();
  const caps = connection.capabilities();
  // Read `contentEndpoint()` so capability/endpoint transitions also wake the watcher promptly.
  const endpoint = connection.contentEndpoint();
  const isForbidden = session !== null && session.identity === forbiddenSessionIdentity;
  const hasReadPermission =
    session !== null &&
    !isForbidden &&
    endpoint !== null &&
    session.scopes.includes("read") &&
    caps?.actions.readImages === true;
  return {
    sessionIdentity: session?.identity ?? null,
    snapshot: {
      phase: status.phase,
      environmentId: session?.environmentId ?? null,
      hostInstanceId: session?.identity.hostInstanceId ?? null,
      hasReadPermission,
    },
  };
}

function syncAuthState(): void {
  const { sessionIdentity, snapshot } = readAuthSnapshot();
  if (forbiddenSessionIdentity !== null && sessionIdentity !== forbiddenSessionIdentity) {
    forbiddenSessionIdentity = null;
  }
  const transition = resolveThumbnailAuthTransition(activeIdentity, snapshot);
  activeIdentity = transition.activeIdentity;
  canUseCache = transition.canUseCache;
  if (transition.action === "clear") {
    abortAllInFlight();
    store.clear();
  }
}

// Keep the watcher on the app owner, independent of virtualized message rows.
export function initImageThumbnails(): void {
  effect(syncAuthState);
}

store.trim(getMemoryPressureLevel());
registerMemoryPressureListener((level) => store.trim(level));

onOrchestrationEvent((event) => {
  if (event.type === "thread.rolledBack") {
    store.invalidateThread(event.payload.threadId);
  }
});

registerManagedCache({
  name: "session.imageThumbnails",
  estimatedBytes: () => store.estimatedBytes(),
  onThreadDeleted(threadId) {
    store.invalidateThread(threadId);
  },
  onReset(liveThreadIds) {
    if (liveThreadIds === undefined) handleFullClear();
    else store.invalidateMissingThreads(liveThreadIds);
  },
  onClear: handleFullClear,
});

/** Monotonic counter bumped whenever auth revocation, identity change, or full clear invalidates all thumbnails. */
export function thumbnailInvalidationVersion(): number {
  return invalidationVersion();
}

/** Current store epoch for checking whether a held `ThumbnailLease` is still valid. */
export function thumbnailCacheEpoch(): number {
  return store.epoch();
}

/** Whether a reusable thumbnail is currently cached within the active authorized identity. */
export function hasCachedThumbnail(descriptor: ThumbnailDescriptor): boolean {
  untracked(syncAuthState);
  if (!canUseCache || !activeIdentity) return false;
  return store.has(activeIdentity, descriptor);
}

/** Acquires a ref-counted display lease for a cached thumbnail, or `null` on miss / unauthorized state. */
export function acquireCachedThumbnail(descriptor: ThumbnailDescriptor, threadId?: string): ThumbnailLease | null {
  untracked(syncAuthState);
  if (!canUseCache || !activeIdentity) return null;
  return store.acquire(activeIdentity, descriptor, threadId);
}

/** Evicts a cached thumbnail entry whose Blob URL failed native decoding. */
export function markThumbnailDecodeFailed(lease: ThumbnailLease): void {
  store.markDecodeFailed(lease.key, lease.url, lease.epoch);
}

/** Invalidates cached thumbnails for an asset (e.g. on explicit manual retry). */
export function invalidateThumbnailAsset(assetKey: string): void {
  store.invalidateAsset(assetKey);
}

/** Clears thumbnails immediately when Host rejects a read with `forbidden`. */
export function reportThumbnailAuthForbidden(): void {
  const current = untracked(() => connection.resourceSession());
  // Clearing re-runs the mounted sources. Repeated denials for the same
  // connection must not schedule yet another round of grant requests.
  if (!current || forbiddenSessionIdentity === current.identity) return;
  forbiddenSessionIdentity = current.identity;
  batch(() => {
    activeIdentity = null;
    canUseCache = false;
    abortAllInFlight();
    store.clear();
  });
}

function isValidSize(size: ThumbnailSize | null | undefined): size is ThumbnailSize {
  return (
    size != null && Number.isFinite(size.width) && Number.isFinite(size.height) && size.width > 0 && size.height > 0
  );
}

export interface WarmThumbnailInput {
  readonly descriptor: ThumbnailDescriptor;
  readonly ticketUrl: string;
  readonly ticketExpiresAt: number;
  readonly threadId?: string;
  readonly naturalHint?: ThumbnailSize | null;
  readonly valid: () => boolean;
}

/**
 * Warms a bounded thumbnail in the background using an already-authorized, unexpired `ticketUrl`.
 * Never mints or extends a ticket; aborts immediately on auth/device invalidation; caps concurrency to 2.
 */
export function warmThumbnail(input: WarmThumbnailInput): void {
  untracked(syncAuthState);
  if (!canUseCache || !activeIdentity) return;
  if (input.descriptor.envId !== activeIdentity.environmentId) return;
  if (input.ticketExpiresAt <= Date.now() + 1_000) return;
  if (store.has(activeIdentity, input.descriptor)) return;

  const capturedIdentity = activeIdentity;
  const capturedEpoch = store.epoch();
  const capturedWarmGeneration = store.warmGeneration();
  const validDevice = deviceCache.capture();
  const workKey = thumbnailCacheKey(capturedIdentity, input.descriptor);

  const isStillValid = () => {
    if (!input.valid() || !validDevice()) return false;
    if (store.epoch() !== capturedEpoch || store.warmGeneration() !== capturedWarmGeneration) return false;
    untracked(syncAuthState);
    return (
      canUseCache &&
      activeIdentity !== null &&
      activeIdentity.environmentId === capturedIdentity.environmentId &&
      activeIdentity.hostInstanceId === capturedIdentity.hostInstanceId
    );
  };

  warmQueue.enqueue(workKey, async () => {
    if (!isStillValid()) return;
    if (input.ticketExpiresAt <= Date.now() + 500) return;
    if (store.has(capturedIdentity, input.descriptor)) return;

    const controller = new AbortController();
    activeControllers.add(controller);
    try {
      const response = await fetch(input.ticketUrl, { signal: controller.signal });
      if (!response.ok) {
        if (response.status === 403 && isStillValid()) reportThumbnailAuthForbidden();
        return;
      }
      const headerLength = Number(response.headers.get("content-length"));
      if (Number.isFinite(headerLength) && headerLength > THUMBNAIL_SOURCE_MAX_BYTES) return;
      const buffer = await response.arrayBuffer();
      if (buffer.byteLength <= 0 || buffer.byteLength > THUMBNAIL_SOURCE_MAX_BYTES) return;
      if (!isStillValid()) return;

      const source = new Uint8Array(buffer);
      const prepared = ImageThumbnail.available()
        ? await ImageThumbnail.prepare(source, input.descriptor.maxPixelSize, THUMBNAIL_CACHE_MAX_ITEM_BYTES)
        : null;
      if (!isStillValid()) return;

      // A multi-frame image may only be reused in its original form. Other
      // unsupported outcomes stay on the existing authorized native path.
      const scaled = prepared?.kind === "thumbnail";
      if (prepared && !scaled && prepared.kind !== "original" && prepared.kind !== "animated") return;
      const bytes = scaled ? prepared.bytes : source;
      if (!bytes || bytes.byteLength > THUMBNAIL_CACHE_MAX_ITEM_BYTES) return;
      const naturalSize = prepared
        ? { width: prepared.naturalWidth, height: prepared.naturalHeight }
        : input.naturalHint;
      if (!isValidSize(naturalSize)) return;

      store.put({
        identity: capturedIdentity,
        descriptor: input.descriptor,
        bytes,
        mime: prepared?.mime || input.descriptor.mime,
        naturalSize,
        thumbSize: prepared ? { width: prepared.width, height: prepared.height } : naturalSize,
        scaled,
        animated: prepared ? prepared.kind === "animated" : input.descriptor.mime === "image/gif",
        threadId: input.threadId,
        expectedEpoch: capturedEpoch,
        expectedWarmGeneration: capturedWarmGeneration,
      });
    } catch {
      // Background warming is strictly best-effort; never disturb the mounted image or record failures.
    } finally {
      activeControllers.delete(controller);
    }
  });
}
