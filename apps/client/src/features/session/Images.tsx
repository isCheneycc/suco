import { imageCopy } from "../resources/imageCopy.ts";
import { contentVisible } from "../../platform/visibility.ts";
import { Menu as DesktopMenu } from "nsh/desktop";
import { openAttachment } from "../workbench/openFile.ts";
import { copyPathWithToast } from "../workbench/fileMenu.ts";
import { openWithSystem, revealInFinder } from "../../platform/editor.ts";
import { touchMapLru } from "../../stores/boundedCache.ts";
import { formatFileSize as sizeText } from "../../stores/filePresentation.ts";
import { deviceCache } from "../../stores/host.ts";
import { registerManagedCache } from "../../stores/memoryGovernor.ts";
import { showToast } from "../../stores/toast.ts";
import {
  canOpenImageWithSystem,
  isPreviewableLoopbackUrl,
  isRasterImageUrl,
  type LocalImagePreloaded,
} from "../../stores/messageImages.ts";
import {
  hasLocalReadSession,
  probeLocalImageOpenTarget,
  resolveAssetLocatorPreviewImage,
  resolveLocalPreviewImage,
} from "./resolvePreviewImage.ts";
// Images in a conversation: thumbnails, and the preview a
// thumbnail opens, the picture on a dark backdrop with its name under it, its size behind an info button, and the
// other images of the same message a step away.
import { uiFont, uiText } from "../../platform/fonts.ts";
import { dismissOnNewModal, ModalMark } from "../../platform/modals.ts";
import {
  type LayoutAnimationAnimation,
  type Signal,
  batch,
  cleanup,
  computed,
  effect,
  Image,
  keymap,
  platform,
  reduceMotion,
  signal,
  Text,
  untracked,
  View,
  type ViewRef,
  windowSize,
} from "nsh";
import { Button as BaseButton, Dialog, Popover } from "nsh/base";
import {
  ATTACHMENT_MAX_BYTES,
  type ContentTarget,
  type ResourceRef,
  assetIdentityOf,
  resourceName,
  resourceVersion,
} from "@suco/protocol/client";
import {
  IconMenuButton,
  MenuRow,
  PressSurface,
  RADIUS,
  ToastHost,
  Icon,
  type IconName,
  POPUP_ENDING,
  POPUP_MOTION,
  POPUP_STARTING,
  popupOriginFor,
  SURFACE,
  TooltipText,
} from "../../components/index.ts";
import { ResourceActionMenu, resourceContextMenuItems } from "../resources/ResourceActionMenu.tsx";
import {
  canKeepImage,
  canReuseGrant,
  clearImageFailure,
  createImageGrantCache,
  GRANT_REUSE_MARGIN_MS,
  type ImageRequest,
  imageFailureForRequest,
  isRetryableImageGrantError,
  nextImageAutoRetryDelay,
  sameImageRequestIdentity,
  type CachedImageGrant,
} from "./imageRetry.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { deferredError } from "../../stores/errors.ts";
import {
  constrainPreviewZoom,
  estimatedPreviewRoom,
  FIT_ZOOM,
  inlineImageSize,
  isValidSize,
  matchesPreviewRoom,
  type PreviewDrawn,
  previewDrawnSize,
  previewWheelFactor,
  type Size,
  thumbImageSize,
  zoomPreviewAt,
} from "./imagePreviewLayout.ts";
import {
  imageAssetKey,
  resolveThumbnailDescriptor,
  selectThumbnailTier,
  type ThumbnailDescriptor,
} from "./imageThumbnail.ts";
import {
  acquireCachedThumbnail,
  invalidateThumbnailAsset,
  markThumbnailDecodeFailed,
  reportThumbnailAuthForbidden,
  thumbnailCacheEpoch,
  thumbnailInvalidationVersion,
  warmThumbnail,
  type ThumbnailLease,
} from "../../services/thumbnails.ts";
import { isSupportedImageMime } from "@suco/shared";
import { t } from "../../platform/i18n.ts";

/** An image to preview: a Host-managed attachment, a direct preview URL, or a lazily resolved local/workspace target. */
export type PreviewImage =
  | {
      attachment: ResourceRef;
      live?: ContentTarget["live"];
      filePath?: string;
      mime?: string;
      tool?: boolean;
      threadId?: string;
      localUrl?: string;
      ticketUrl?: string;
      ticketExpiresAt?: number;
      /** Takes it out of the composer (an image not sent yet). */
      remove?: () => void;
    }
  | { src: string; name: string }
  | {
      kind: "local_path";
      rawUrl: string;
      rawPath: string;
      name: string;
      threadId?: string;
      previewThreadId?: string;
      turnId?: string;
      preloaded?: LocalImagePreloaded;
    }
  | {
      kind: "asset_locator";
      rawUrl: string;
      name: string;
      threadId?: string;
      previewThreadId?: string;
      turnId?: string;
    };

type LazyPreviewImage = Extract<PreviewImage, { kind: "local_path" | "asset_locator" }>;
type ResolvedPreviewImage = Exclude<PreviewImage, LazyPreviewImage>;

const isLocalPathImage = (image: PreviewImage): image is Extract<PreviewImage, { kind: "local_path" }> =>
  "kind" in image && image.kind === "local_path";
const isLazyPreviewImage = (image: PreviewImage): image is LazyPreviewImage =>
  "kind" in image && (image.kind === "local_path" || image.kind === "asset_locator");

/** Whether an attachment shows as an image: one the models take as an image, or one too large for them. */
export const showsAsImage = (attachment: ResourceRef) => isSupportedImageMime(attachment.mime);

const keyOf = (image: PreviewImage) =>
  "attachment" in image
    ? imageAssetKey(image.attachment, image.filePath)
    : isLocalPathImage(image)
      ? `local:${image.threadId ?? ""}:${image.rawPath}`
      : "kind" in image
        ? `asset:${image.threadId ?? ""}:${image.rawUrl}`
        : image.src;
const nameOf = (image: PreviewImage) => ("attachment" in image ? resourceName(image.attachment) : image.name);

const MAX_IMAGE_ATTEMPTS = 256;
const MAX_IMAGE_SIZES = 256;

interface AttemptEntry {
  readonly value: Signal<number>;
  refs: number;
}

/** Loads asked again by attachment: each a URL of its own, so that no failure the image cache kept answers it.
 * Entries with active subscribers (`refs > 0`) are pinned against LRU eviction so retry clicks always notify
 * the exact signal mounted effects are subscribed to. */
const attempts = new Map<string, AttemptEntry>();

function evictIdleAttempts(limit: number): void {
  const cap = Math.max(0, Math.floor(limit));
  if (attempts.size <= cap) return;
  for (const [id, entry] of attempts) {
    if (attempts.size <= cap) break;
    if (entry.refs === 0) attempts.delete(id);
  }
}

function acquireAttempt(id: string): AttemptEntry {
  let entry = attempts.get(id);
  if (entry) {
    attempts.delete(id);
  } else {
    entry = { value: signal(0), refs: 0 };
  }
  entry.refs++;
  attempts.set(id, entry);
  evictIdleAttempts(MAX_IMAGE_ATTEMPTS);
  return entry;
}

function releaseAttempt(id: string, entry: AttemptEntry): void {
  entry.refs = Math.max(0, entry.refs - 1);
  if (attempts.get(id) === entry && attempts.size > MAX_IMAGE_ATTEMPTS) {
    evictIdleAttempts(MAX_IMAGE_ATTEMPTS);
  }
}

function bumpAttempt(id: string): void {
  let entry = attempts.get(id);
  if (entry) {
    attempts.delete(id);
  } else {
    entry = { value: signal(0), refs: 0 };
  }
  attempts.set(id, entry);
  evictIdleAttempts(MAX_IMAGE_ATTEMPTS);
  entry.value.set(untracked(entry.value) + 1);
}

const recentGrants = createImageGrantCache();

/** Delay before showing "加载中…" in the full preview so local/cached images never flash loading copy. */
const LOADING_HINT_DELAY_MS = 180;

interface ThumbnailSourceTarget {
  readonly descriptor: ThumbnailDescriptor | null;
  readonly threadId?: string;
}

function thumbnailLeaseKey(descriptor: ThumbnailDescriptor, attempt: number): string {
  return JSON.stringify([
    descriptor.envId,
    descriptor.assetKey,
    descriptor.version,
    descriptor.memberPath,
    descriptor.tier,
    attempt,
  ]);
}

function isForbiddenGrantError(reason: unknown): boolean {
  return typeof reason === "object" && reason !== null && (reason as { code?: unknown }).code === "forbidden";
}

function buildImageRequest(
  image: Extract<PreviewImage, { attachment: ResourceRef }>,
  endpoint: ImageRequest["endpoint"],
  attempt: number,
): ImageRequest {
  return {
    asset: imageAssetKey(image.attachment, image.filePath),
    version: resourceVersion(image.attachment),
    endpoint,
    attempt,
    live: image.live,
    filePath: image.filePath,
  };
}

/**
 * Acquires a readable image URL for a thumbnail or preview.
 * - When `thumbnail` is provided (inline thumbnails, never full preview), synchronously reuses a bounded,
 *   authorized Blob URL from `thumbnails.ts` across ticket expirations and warms misses in the background
 *   after native load succeeds.
 * - Full previews (`thumbnail` omitted) always authorize original pixels independently via `recentGrants`
 *   (unexpired margin) or a fresh `contentGrant`.
 */
function imageSource(current: () => ResolvedPreviewImage | null, thumbnail?: () => ThumbnailSourceTarget) {
  const visible = contentVisible();
  let activeLease: ThumbnailLease | null = null;
  let activeLeaseKey: string | null = null;
  let skippedThumbnailKey: string | null = null;
  // Synchronously populate immediately available URLs (`src`, `localUrl`, or cached thumbnail) before the
  // first JSX evaluation so newly pasted/mounted images render on frame 1 without flashing a blank box.
  let initialUrl: string | null = null;
  let initialThumbNatural: Size | null = null;
  if (untracked(visible)) {
    const image = untracked(current);
    if (image) {
      if ("src" in image) {
        initialUrl = image.src;
      } else {
        const asset = imageAssetKey(image.attachment, image.filePath);
        const attemptEntry = attempts.get(asset);
        const attempt = attemptEntry ? untracked(attemptEntry.value) : 0;
        if (image.localUrl) {
          if (!attempt) initialUrl = image.localUrl;
        } else if (thumbnail) {
          const target = untracked(thumbnail);
          if (target.descriptor) {
            const lease = acquireCachedThumbnail(target.descriptor, target.threadId);
            if (lease) {
              activeLease = lease;
              activeLeaseKey = thumbnailLeaseKey(target.descriptor, attempt);
              initialUrl = lease.url;
              initialThumbNatural = lease.naturalSize;
            }
          }
        }
      }
    }
  }
  const url = signal<string | null>(initialUrl);
  const thumbnailNaturalSize = signal<Size | null>(initialThumbNatural);
  const error = signal<unknown | null>(null);
  const refresh = signal(0);
  let granted: CachedImageGrant | undefined;
  let displayed: CachedImageGrant | undefined;
  const releaseActiveLease = () => {
    const lease = activeLease;
    activeLease = null;
    activeLeaseKey = null;
    thumbnailNaturalSize.set(null);
    lease?.release();
  };
  cleanup(releaseActiveLease);
  // The native Image can unmount while its thumbnail or preview owner survives.
  // Register on that branch, not on the lifetime of this source or its request effect.
  const mountImage = () => {
    let active = true;
    cleanup(() => {
      active = false;
      displayed = undefined;
    });
    return (src: string) => {
      if (!active || untracked(url) !== src) return false;
      displayed = granted?.url === src ? granted : undefined;
      return true;
    };
  };
  let reusedUrl: string | null = null;
  let skippedReusedUrl: string | null = null;
  let lastRequest: ImageRequest | null = null;
  let terminal: { request: ImageRequest; reason: string } | undefined;
  let autoRetryCount = 0;
  let autoRetryTimer: ReturnType<typeof setTimeout> | null = null;
  const clearAutoRetry = () => {
    if (autoRetryTimer !== null) {
      clearTimeout(autoRetryTimer);
      autoRetryTimer = null;
    }
  };
  cleanup(clearAutoRetry);
  const scheduleSilentRetry = (): boolean => {
    const delay = nextImageAutoRetryDelay(autoRetryCount, true);
    if (delay === null) return false;
    autoRetryCount++;
    clearAutoRetry();
    autoRetryTimer = setTimeout(() => {
      autoRetryTimer = null;
      refresh.set(untracked(refresh) + 1);
    }, delay);
    return true;
  };
  effect(() => {
    // Observe global thumbnail invalidations even while offscreen so revoked Blob URLs are dropped immediately.
    if (thumbnail) thumbnailInvalidationVersion();
    if (activeLease && activeLease.epoch !== thumbnailCacheEpoch()) {
      const revokedUrl = activeLease.url;
      releaseActiveLease();
      if (untracked(url) === revokedUrl) url.set(null);
    }
    if (!visible()) {
      clearAutoRetry();
      return;
    }
    refresh();
    clearAutoRetry();
    const previous = granted;
    granted = undefined;
    const image = current();
    error.set(null);
    if (!image) {
      releaseActiveLease();
      reusedUrl = null;
      lastRequest = null;
      terminal = undefined;
      autoRetryCount = 0;
      url.set(null);
      return;
    }
    if ("src" in image) {
      releaseActiveLease();
      reusedUrl = null;
      lastRequest = null;
      terminal = undefined;
      autoRetryCount = 0;
      url.set(image.src);
      return;
    }
    const ref = image.attachment;
    const asset = imageAssetKey(ref, image.filePath);
    const attemptEntry = acquireAttempt(asset);
    cleanup(() => releaseAttempt(asset, attemptEntry));
    const attempt = attemptEntry.value();
    const endpoint = connection.contentEndpoint();
    if (image.localUrl) {
      releaseActiveLease();
      reusedUrl = null;
      lastRequest = null;
      terminal = undefined;
      autoRetryCount = 0;
      if (!attempt) {
        url.set(image.localUrl);
        return;
      }
      // The decoder may cache a failed URL. Mint a fresh handle for the same local Blob on each retry.
      url.set(null);
      let active = true;
      let fresh: string | undefined;
      cleanup(() => {
        active = false;
        if (fresh) URL.revokeObjectURL(fresh);
      });
      void fetch(image.localUrl)
        .then((response) => response.blob())
        .then((blob) => {
          if (active) {
            fresh = URL.createObjectURL(blob);
            url.set(fresh);
          }
        })
        .catch(() => {
          if (active) error.set("");
        });
      return;
    }
    if (thumbnail) {
      const target = thumbnail();
      const descriptor = target.descriptor;
      const leaseKey = descriptor ? thumbnailLeaseKey(descriptor, attempt) : null;
      if (
        activeLease &&
        leaseKey !== null &&
        activeLeaseKey === leaseKey &&
        activeLease.epoch === thumbnailCacheEpoch() &&
        skippedThumbnailKey !== leaseKey &&
        untracked(url) === activeLease.url
      ) {
        return;
      }
      if (!autoRetryCount && descriptor !== null && leaseKey !== null && skippedThumbnailKey !== leaseKey) {
        const lease = acquireCachedThumbnail(descriptor, target.threadId);
        if (lease) {
          const prevLease = activeLease;
          activeLease = lease;
          activeLeaseKey = leaseKey;
          thumbnailNaturalSize.set(lease.naturalSize);
          reusedUrl = null;
          displayed = undefined;
          terminal = undefined;
          url.set(lease.url);
          prevLease?.release();
          return;
        }
      }
      releaseActiveLease();
    }
    if (!endpoint) {
      reusedUrl = null;
      lastRequest = null;
      terminal = undefined;
      autoRetryCount = 0;
      url.set(null);
      if (connection.capabilities()?.actions.readImages === false) error.set(deferredError("images.noReadPermission"));
      return;
    }
    const request = buildImageRequest(image, endpoint, attempt);
    const failure = imageFailureForRequest(terminal, request);
    if (failure !== null) {
      error.set(failure);
      return;
    }
    terminal = undefined;
    if (!lastRequest || !sameImageRequestIdentity(lastRequest, request)) {
      lastRequest = request;
      skippedReusedUrl = null;
      skippedThumbnailKey = null;
      autoRetryCount = 0;
    }
    const now = Date.now();
    // Keep the mounted image in place. A decoder error must not itself trigger another request.
    const source = untracked(url);
    if (
      previous &&
      source === previous.url &&
      canKeepImage(
        previous,
        request,
        untracked(() => failureOf(source)),
        now,
        displayed,
      )
    ) {
      granted = previous;
      return;
    }
    displayed = undefined;
    if (
      image.ticketUrl &&
      !attempt &&
      !autoRetryCount &&
      image.ticketUrl !== skippedReusedUrl &&
      untracked(() => failureOf(image.ticketUrl!)) === null &&
      (image.ticketExpiresAt === undefined || image.ticketExpiresAt > now + GRANT_REUSE_MARGIN_MS)
    ) {
      if (image.ticketExpiresAt !== undefined) {
        const nextGrant = {
          ...request,
          valid: deviceCache.capture(),
          expiresAt: image.ticketExpiresAt,
          url: image.ticketUrl,
        };
        granted = nextGrant;
        recentGrants.set(nextGrant);
      }
      reusedUrl = image.ticketUrl;
      url.set(image.ticketUrl);
      return;
    }
    const cached = !autoRetryCount
      ? recentGrants.get(
          request,
          (candidate) => (candidate === skippedReusedUrl ? "skipped" : untracked(() => failureOf(candidate))),
          now,
        )
      : null;
    if (cached) {
      granted = cached;
      reusedUrl = cached.url;
      url.set(cached.url);
      return;
    }
    reusedUrl = null;
    url.set(null);
    let active = true;
    cleanup(() => {
      active = false;
    });
    const valid = deviceCache.capture();
    void connection.contentGrant(ref, endpoint, "image", request.live, request.filePath).then(
      (value) => {
        if (!active || !valid() || connection.contentEndpoint() !== endpoint) return;
        const nextGrant = { ...request, valid, expiresAt: value.expiresAt, url: value.url };
        granted = nextGrant;
        recentGrants.set(nextGrant);
        url.set(value.url);
      },
      (reason) => {
        if (!active || !valid() || connection.contentEndpoint() !== endpoint) return;
        if (isForbiddenGrantError(reason)) reportThumbnailAuthForbidden();
        if (isRetryableImageGrantError(reason) && scheduleSilentRetry()) return;
        error.set(reason);
      },
    );
  });
  /** Returns the current URL only when safe to hand to another `<Image>` mount (valid local Blob, live cached
   * thumbnail lease, or Host grant still eligible under `canReuseGrant` for the current endpoint and request). */
  const reusableUrl = (): string | null => {
    if (error() !== null) return null;
    const src = url();
    if (src === null) return null;
    const image = current();
    if (!image) return null;
    if ("src" in image || image.localUrl) {
      return src.startsWith("blob:") && failureOf(src) === null ? src : null;
    }
    if (activeLease && activeLease.url === src) {
      return activeLease.epoch === thumbnailCacheEpoch() && failureOf(src) === null ? src : null;
    }
    const endpoint = connection.contentEndpoint();
    if (!endpoint || !granted || granted.url !== src || !lastRequest) return null;
    const attemptEntry = attempts.get(imageAssetKey(image.attachment, image.filePath));
    const request = buildImageRequest(image, endpoint, attemptEntry ? attemptEntry.value() : 0);
    if (!sameImageRequestIdentity(lastRequest, request)) return null;
    return canReuseGrant(granted, request, failureOf(src), Date.now()) ? src : null;
  };
  return {
    url,
    reusableUrl,
    thumbnailNaturalSize,
    mountImage,
    onImageLoaded: (loadedUrl: string, naturalSize: Size) => {
      if (!thumbnail || activeLease?.url === loadedUrl) return;
      if (!granted || granted.url !== loadedUrl) return;
      const target = untracked(thumbnail);
      if (!target.descriptor) return;
      warmThumbnail({
        descriptor: target.descriptor,
        ticketUrl: granted.url,
        ticketExpiresAt: granted.expiresAt,
        threadId: target.threadId,
        naturalHint: naturalSize,
        valid: granted.valid,
      });
    },
    failure: () => {
      const e = error();
      if (e !== null) return e === "" ? "" : describeFailure(e);
      // A different view failing the same ticket must not unmount this image.
      return lastRequest || activeLease ? null : failureOf(url());
    },
    onImageError: (failedUrl: string, message: string) => {
      // Ignore late native error events belonging to a superseded URL.
      if (untracked(url) !== failedUrl) return;
      displayed = undefined;
      if (activeLease && failedUrl === activeLease.url) {
        markThumbnailDecodeFailed(activeLease);
        skippedThumbnailKey = activeLeaseKey;
        releaseActiveLease();
        url.set(null);
        refresh.set(untracked(refresh) + 1);
        return;
      }
      const image = untracked(current);
      if (reusedUrl !== null && failedUrl === reusedUrl) {
        if (image && "attachment" in image)
          recentGrants.forget(imageAssetKey(image.attachment, image.filePath), failedUrl);
        granted = undefined;
        skippedReusedUrl = failedUrl;
        reusedUrl = null;
        refresh.set(untracked(refresh) + 1);
        return;
      }
      if (image && "attachment" in image && !image.localUrl) {
        recentGrants.forget(imageAssetKey(image.attachment, image.filePath), failedUrl);
        granted = undefined;
        url.set(null);
        if (scheduleSilentRetry()) return;
        const reason = imageFailureReason(failedUrl, message);
        if (lastRequest) terminal = { request: lastRequest, reason };
        error.set(reason);
        return;
      }
      rememberFailure(failedUrl, message);
    },
  };
}

/**
 * Whether the preview can show the image at `url`: the app reads images from this machine only (`nsh.json`'s
 * `network`), so a picture elsewhere opens where links open instead.
 */
export const previewable = isPreviewableLoopbackUrl;
/** Whether a link leads to an image (a reply's linked picture). */
export const isImageUrl = isRasterImageUrl;

/** Painted thumbnail rectangle in window coordinates used as the same-root shared-element anchor inside `<Dialog>`. */
interface FlightRect {
  x: number;
  y: number;
  width: number;
  height: number;
  radius: number;
}

/** The pressed thumbnail keeps its measurement and live ref accessor for bidirectional shared-element transitions. */
export interface PreviewOrigin {
  readonly thumbId: number;
  readonly key: string;
  readonly size: Size;
  /** Returns the thumbnail's currently valid image URL (never a revoked Blob URL), or `null` if gone. */
  readonly thumbSrc: () => string | null;
  /** Measures the live thumbnail's painted image box in window coordinates, or `null` if unmounted/changed/hidden. */
  readonly measure: () => Promise<FlightRect | null>;
}

interface PreviewSession {
  readonly id: number;
  readonly images: readonly PreviewImage[];
  readonly index: number;
  readonly origin: PreviewOrigin | null;
}

// With unit mass, critical damping preserves velocity on reversal without bouncing.
// NSH 0.12 Spring::settle_ms uses ωt = 9.233 at 0.1% remaining displacement.
function previewSpring(omega: number) {
  const transition: LayoutAnimationAnimation = { type: "spring", stiffness: omega ** 2, damping: 2 * omega, mass: 1 };
  return { transition, settleMs: Math.round(9233 / omega) };
}
const OPEN_FLIGHT = previewSpring(22);
const RETURN_FLIGHT = previewSpring(26);
const CLOSE_UNMOUNT_MARGIN_MS = 30;
const PREVIEW_FADE_OUT_MS = 160;
const PREVIEW_ARM_FALLBACK_MS = 120;
const ZOOM_TRANSITION_MS = 150;
const ZOOM_SETTLE_MARGIN_MS = 10;
const FADE_TRANSITION_CLASS = "transition-opacity ease-out-strong motion-reduce:transition-none";

const transitionDurationMs = (ms: number) => (reduceMotion() ? undefined : ms);

const flightStyle = (rect: FlightRect) => ({
  position: "absolute" as const,
  left: rect.x,
  top: rect.y,
  width: rect.width,
  height: rect.height,
  borderRadius: rect.radius,
  borderCurve: rect.radius > 0 ? ("continuous" as const) : undefined,
  pointerEvents: "none" as const,
});

function thumbImagePresentation(
  box: PreviewDrawn,
  natural: Size | null,
  options: { full?: boolean; square?: boolean; aspectRatio?: number },
) {
  const isTile = options.aspectRatio !== undefined;
  const keepNatural = Boolean(
    options.full && !isTile && isValidSize(natural) && natural.width < box.width && natural.height < box.height,
  );
  return {
    keepNatural,
    fit: isTile ? ("cover" as const) : keepNatural ? ("contain" as const) : box.fit,
    innerRadius: keepNatural ? 0 : options.square || isTile ? 7 : 11,
  };
}

let nextPreviewId = 0;
let nextThumbId = 0;
let previewIntentEpoch = 0;
const preview = signal<PreviewSession | null>(null);
/** Thumbnail currently hidden in place while its preview image is lifted off / flying back. */
const hiddenThumb = signal<PreviewOrigin | null>(null);
/** Preloaded `blob:` URLs handed to `openPreview` that have not yet been claimed by a mounted `PreviewBody`. */
const unclaimedPreloaded = new Map<number, string[]>();

export interface PreviewIntentToken {
  isCurrent(): boolean;
}

/** Invalidates all pending async image preview open intents (on open, close, or session/cache clear). */
function invalidatePreviewIntents(): void {
  previewIntentEpoch++;
}

/** Claims a new preview open intent; invalidated if another preview opens, closes, or clears before completion. */
export function beginPreviewIntent(): PreviewIntentToken {
  const epoch = ++previewIntentEpoch;
  return {
    isCurrent: () => epoch === previewIntentEpoch,
  };
}

function collectPreloadedBlobs(images: readonly PreviewImage[]): string[] {
  const urls: string[] = [];
  for (const image of images) {
    if (isLocalPathImage(image) && image.preloaded) urls.push(image.preloaded.blobUrl);
  }
  return urls;
}

function revokeUnclaimedSession(sessionId: number): void {
  const urls = unclaimedPreloaded.get(sessionId);
  if (!urls) return;
  unclaimedPreloaded.delete(sessionId);
  for (const url of urls) URL.revokeObjectURL(url);
}

/** Preserve source order and open the clicked image, including live or bundle members absent from the gallery. */
export function openOutputGallery(
  attachments: readonly ResourceRef[],
  target: Extract<PreviewImage, { attachment: ResourceRef }>,
  origin?: PreviewOrigin,
): void {
  const images: PreviewImage[] = [];
  const seen = new Set<string>();
  const targetKey = keyOf(target);
  let index = -1;
  for (const attachment of attachments) {
    if (!showsAsImage(attachment)) continue;
    const key = imageAssetKey(attachment);
    if (seen.has(key)) continue;
    seen.add(key);
    if (key === targetKey) index = images.length;
    images.push({ attachment, threadId: target.threadId, tool: true, mime: attachment.mime });
  }
  if (index < 0) {
    index = images.length;
    images.push({ ...target, tool: true });
  }
  openPreview(images, index, origin);
}

/** Opens the preview on `images[index]`, the others a step away. */
export function openPreview(images: readonly PreviewImage[], index: number, origin?: PreviewOrigin): void {
  invalidatePreviewIntents();
  if (images.length === 0) return;
  const preloaded = collectPreloadedBlobs(images);
  const previous = untracked(preview);
  if (previous) revokeUnclaimedSession(previous.id);
  const clamped = Math.min(Math.max(index, 0), images.length - 1);
  const id = ++nextPreviewId;
  if (preloaded.length > 0) unclaimedPreloaded.set(id, preloaded);
  batch(() => {
    hiddenThumb.set(null);
    preview.set({ id, images, index: clamped, origin: origin?.key === keyOf(images[clamped]!) ? origin : null });
  });
}

function paintedImageRect(
  measured: { bounds: { size: Size }; pagePosition: { x: number; y: number } },
  natural: Size,
  fit: "cover" | "contain",
  innerRadius: number,
): FlightRect | null {
  const { width, height } = measured.bounds.size;
  const { x, y } = measured.pagePosition;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !isValidSize({ width, height })) return null;
  if (fit === "contain") {
    const scale = Math.min(width / natural.width, height / natural.height);
    const paintedW = natural.width * scale;
    const paintedH = natural.height * scale;
    if (!isValidSize({ width: paintedW, height: paintedH })) return null;
    const fillsBox = Math.abs(paintedW - width) <= 1 && Math.abs(paintedH - height) <= 1;
    return {
      x: x + (width - paintedW) / 2,
      y: y + (height - paintedH) / 2,
      width: paintedW,
      height: paintedH,
      radius: fillsBox ? innerRadius : 0,
    };
  }
  return { x, y, width, height, radius: innerRadius };
}

const FLIGHT_RECT_TOLERANCE = 2;

function isVisibleFlightRect(rect: FlightRect, win: Size, openedAt?: FlightRect | null): boolean {
  if (
    !Number.isFinite(rect.x) ||
    !Number.isFinite(rect.y) ||
    !isValidSize(rect) ||
    rect.width < 4 ||
    rect.height < 4 ||
    !isValidSize(win)
  ) {
    return false;
  }
  if (rect.x + rect.width <= 0 || rect.x >= win.width || rect.y + rect.height <= 0 || rect.y >= win.height) {
    return false;
  }
  if (openedAt === undefined) return true;
  if (openedAt === null) return false;
  return (
    Math.abs(rect.x - openedAt.x) <= FLIGHT_RECT_TOLERANCE &&
    Math.abs(rect.y - openedAt.y) <= FLIGHT_RECT_TOLERANCE &&
    Math.abs(rect.width - openedAt.width) <= FLIGHT_RECT_TOLERANCE &&
    Math.abs(rect.height - openedAt.height) <= FLIGHT_RECT_TOLERANCE
  );
}

/** Each image's own size in pixels once loaded, by its key: the thumbnail's width follows it, the preview shows it. */
const sizes = signal<ReadonlyMap<string, Size>>(new Map());
/** Why an image did not load, by the URL it was read from (another URL is another try). */
const failures = signal<ReadonlyMap<string, string>>(new Map());

function rememberSize(key: string, size: Size) {
  const current = untracked(sizes);
  const known = current.get(key);
  if (known?.width === size.width && known.height === size.height) return;
  const next = new Map(current);
  touchMapLru(next, key, size, MAX_IMAGE_SIZES);
  sizes.set(next);
}
const MAX_REMEMBERED_FAILURES = 128;

function imageFailureReason(url: string, message: string) {
  // The URL carries the token that reads resources: never shown. What is left of the message is the reason.
  return message
    .replaceAll(url, "")
    .replace(/ticket=[^&\s"']+/g, "ticket=…")
    .replace(/^[\s:：,-]+/, "")
    .trim();
}
function rememberFailure(url: string, message: string) {
  const reason = imageFailureReason(url, message);
  const current = failures();
  if (current.get(url) === reason) return;
  const next = new Map(current);
  next.delete(url);
  next.set(url, reason);
  while (next.size > MAX_REMEMBERED_FAILURES) {
    const oldest = next.keys().next().value;
    if (oldest === undefined) break;
    next.delete(oldest);
  }
  failures.set(next);
}
/** What a failure says: why, when the message told more than the URL. */
const failureText = (reason: string) =>
  reason ? t("images.loadFailedWithReason", { reason }) : t("images.loadFailed");
const sizeOf = (key: string) => sizes().get(key) ?? null;
const failureOf = (url: string | null) => (url === null ? null : (failures().get(url) ?? null));

/** Loads an image again: an attachment from a URL of its own; another image as it was. */
function retry(image: ResolvedPreviewImage, failedUrl: string | null) {
  failures.set(clearImageFailure(failures(), failedUrl));
  if ("attachment" in image) {
    const asset = imageAssetKey(image.attachment, image.filePath);
    invalidateThumbnailAsset(asset);
    bumpAttempt(asset);
  }
}

export { sizeText };

/**
 * An image thumbnail or inline reply image that opens the preview:
 * - `square`: a fixed `height × height` tile with `cover`.
 * - `full`: fits natural pixels proportionally inside `(min(availableWidth, 460), height)` without upscaling or gray letterbox bars.
 * - default: fits proportionally inside `(maxW, height)` so wide thumbnails shrink height instead of cropping edges.
 * `label` names what pressing it does. Until it loads, a compact placeholder tile; one that did not load says so.
 */
export function ImageThumb(props: {
  /** Callers pass at least one source (`ComposerImages` transitions seamlessly from `localUrl`-only to `attachment + localUrl`). */
  attachment?: ResourceRef;
  localUrl?: string;
  ticketUrl?: string;
  ticketExpiresAt?: number;
  height: number;
  /** Fixed-width grid slot. Loading the natural size must not reflow earlier screenshots. */
  width?: number;
  /** Responsive grid tile (`width: 100%`, fixed aspect ratio, `cover` fit) that fills its parent track without measuring. */
  aspectRatio?: number;
  full?: boolean;
  live?: ContentTarget["live"];
  filePath?: string;
  mime?: string;
  version?: number;
  threadId?: string;
  square?: boolean;
  dim?: boolean;
  label: string;
  onPress: (origin?: PreviewOrigin) => void;
  onPin?: () => void;
}) {
  const valid = deviceCache.capture();
  const key = () => (props.attachment ? imageAssetKey(props.attachment, props.filePath) : (props.localUrl ?? null));
  const source = (): ResolvedPreviewImage | null => {
    const attachment = props.attachment;
    if (attachment) {
      return {
        attachment,
        localUrl: props.localUrl,
        ticketUrl: props.ticketUrl,
        ticketExpiresAt: props.ticketExpiresAt,
        live: props.live,
        filePath: props.filePath,
        mime: props.mime,
        threadId: props.threadId,
      };
    }
    return props.localUrl ? { src: props.localUrl, name: props.label } : null;
  };
  const thumbnailTarget = () => {
    const attachment = props.attachment;
    return {
      descriptor: attachment
        ? resolveThumbnailDescriptor({
            attachment,
            live: props.live,
            filePath: props.filePath,
            localUrl: props.localUrl,
            mime: props.mime,
            tier: selectThumbnailTier({
              full: props.full,
              width: props.width,
              height: props.height,
            }),
          })
        : null,
      threadId: props.threadId,
    };
  };
  const { url, reusableUrl, thumbnailNaturalSize, failure, onImageError, onImageLoaded, mountImage } = imageSource(
    source,
    thumbnailTarget,
  );
  const clipboard = imageCopy(key, () => source() ?? undefined, "toast");
  const visible = contentVisible();
  const thumbId = ++nextThumbId;
  let imageRef: ViewRef | null = null;
  // Keep this mounted image's measured natural dimensions locally so global LRU trimming of `sizes` never collapses
  // an already-loaded thumbnail; `sizes` serves only as initial warm-up for newly mounted instances.
  const localSize = signal<{ key: string; size: Size } | null>(null);
  let lastLoaded: { src: string; size: Size } | null = null;
  let mounted = true;
  cleanup(() => {
    mounted = false;
    imageRef = null;
  });
  effect(() => {
    const k = key();
    if (!k) return;
    const attachment = props.attachment;
    if (attachment && lastLoaded && isValidSize(lastLoaded.size) && lastLoaded.src === untracked(url)) {
      if (untracked(localSize)?.key !== k) localSize.set({ key: k, size: lastLoaded.size });
      rememberSize(k, lastLoaded.size);
      return;
    }
    const warm = thumbnailNaturalSize() ?? sizeOf(k);
    if (warm && untracked(localSize)?.key !== k) localSize.set({ key: k, size: warm });
  });
  const natural = () => {
    const k = key();
    if (!k) return null;
    const thumbNat = thumbnailNaturalSize();
    if (isValidSize(thumbNat)) return thumbNat;
    const local = localSize();
    return local?.key === k ? local.size : sizeOf(k);
  };
  const tileAspectRatio = () =>
    props.aspectRatio !== undefined && Number.isFinite(props.aspectRatio) && props.aspectRatio > 0
      ? props.aspectRatio
      : undefined;
  const box = () =>
    tileAspectRatio() !== undefined
      ? { width: 0, height: 0, fit: "cover" as const }
      : props.width !== undefined
        ? { width: props.width, height: props.height, fit: "contain" as const }
        : props.full
          ? inlineImageSize(natural(), { maxHeight: props.height })
          : thumbImageSize(natural(), props.height, { square: props.square });
  const versionedTitle = () => {
    const version = props.full ? props.version : undefined;
    if (version === undefined || !Number.isFinite(version) || version <= 0) return undefined;
    const title = props.label.trim() || (props.attachment ? resourceName(props.attachment).trim() : "");
    return title ? `${title} · v${version}` : `v${version}`;
  };
  const tileLabel = () => {
    if (!props.full || tileAspectRatio() === undefined) return undefined;
    const label = props.label.trim();
    return label !== "" && label !== t("images.loadFailed") ? label : undefined;
  };
  const showBg = () => !props.full || natural() === null || failure() !== null;
  const hiddenByPreview = () => {
    const hidden = hiddenThumb();
    return hidden !== null && hidden.thumbId === thumbId && hidden.key === key();
  };
  const press = () => {
    const src = url();
    const attachment = props.attachment;
    if (failure() !== null) {
      if (attachment) {
        retry({ attachment, filePath: props.filePath }, src);
      } else if (src !== null) {
        failures.set(clearImageFailure(failures(), src));
      }
      return;
    }
    if (!attachment) return;
    const size = natural();
    const k = key();
    if (src === null || !k || !isValidSize(size)) {
      props.onPress();
      return;
    }
    const thumbLive = () => mounted && visible() && key() === k && failure() === null && url() !== null;
    const thumbSrc = () => (thumbLive() ? reusableUrl() : null);
    const measure = async (): Promise<FlightRect | null> => {
      const el = imageRef;
      if (!el || !untracked(thumbLive)) return null;
      let measured: Awaited<ReturnType<ViewRef["measure"]>>;
      try {
        measured = await el.measure();
      } catch {
        return null;
      }
      if (!measured || imageRef !== el || !untracked(thumbLive)) return null;
      const nat = untracked(natural) ?? size;
      if (!isValidSize(nat)) return null;
      const { fit, innerRadius } = thumbImagePresentation(untracked(box), nat, {
        full: props.full,
        square: props.square,
        aspectRatio: untracked(tileAspectRatio),
      });
      return paintedImageRect(measured, nat, fit, innerRadius);
    };
    props.onPress({ thumbId, key: k, size, thumbSrc, measure });
  };
  return (
    <View
      class={props.full && tileAspectRatio() === undefined ? "self-start" : undefined}
      style={(() => {
        const ratio = tileAspectRatio();
        if (ratio !== undefined) {
          return {
            width: "100%" as const,
            minWidth: 0,
            minHeight: 0,
            aspectRatio: ratio,
            userSelect: "none" as const,
          };
        }
        const b = box();
        return props.full && props.width === undefined
          ? {
              width: b.width,
              maxWidth: "100%" as const,
              aspectRatio: b.width / b.height,
              userSelect: "none" as const,
            }
          : { width: b.width, height: b.height, userSelect: "none" as const };
      })()}
      // A selectable TextView can consume Shift+press for selection. The mouse
      // release still reaches the embedded view; leave keyboard activation onPress.
      onMouseUp={
        props.full && props.onPin
          ? (e) => {
              if (e.button === "left" && e.modifiers.shift) props.onPin?.();
            }
          : undefined
      }
      tooltip={(() => {
        const err = failure();
        const text = err !== null ? failureText(err) : (versionedTitle() ?? tileLabel());
        return text === undefined ? undefined : <TooltipText text={text} />;
      })()}
      onContextMenu={(e) => {
        const attachment = props.attachment;
        if (!attachment) return;
        const target = { ref: attachment, surface: "tool_image" as const, live: props.live };
        const actions = props.onPin
          ? [{ label: t("images.pinToRight"), onSelect: () => props.onPin?.() }, ...resourceContextMenuItems(target)]
          : [];
        void DesktopMenu.popup([clipboard.menuItem(), ...actions], e.pagePosition);
      }}
    >
      <PressSurface
        accessibilityLabel={versionedTitle() ?? props.label}
        onPress={(e) => {
          if (!e.modifiers.shift || !props.onPin) press();
          else if (!props.full || !e.clickCount) props.onPin();
        }}
        class={`h-full w-full items-center justify-center overflow-hidden border ${failure() !== null && props.full ? "border-border bg-secondary/40" : `border-foreground/10 ${props.width !== undefined || tileAspectRatio() !== undefined ? "bg-secondary hover:bg-secondary" : showBg() ? "bg-secondary" : "hover:bg-transparent"}`} ${props.square || tileAspectRatio() !== undefined ? RADIUS.lg : SURFACE.card}`}
      >
        <If
          when={failure() === null ? url() : null}
          else={
            <If when={failure() !== null}>
              <If when={props.full} else={<FailedMark />}>
                <View
                  class={`max-w-full items-center justify-center ${tileAspectRatio() !== undefined ? "gap-1 px-2 py-2" : "gap-1.5 px-4 py-3"}`}
                >
                  <View class={`h-7 w-7 items-center justify-center ${RADIUS.md} bg-secondary/80`}>
                    <Icon name="fileMedia" size={16} class="text-faint" />
                  </View>
                  <If when={props.label.trim() !== "" && props.label.trim() !== t("images.loadFailed")}>
                    <Text class={`line-clamp-1 max-w-full text-center ${uiText(12.5, 500, 17)} text-muted-foreground`}>
                      {props.label.trim()}
                    </Text>
                  </If>
                  <Text class={`line-clamp-1 max-w-full text-center ${uiText("xs")} text-faint`}>
                    {t("images.loadFailed")}
                  </Text>
                </View>
              </If>
            </If>
          }
        >
          {(src) => {
            const loaded = mountImage();
            let branchRef: ViewRef | null = null;
            cleanup(() => {
              if (branchRef !== null && imageRef === branchRef) imageRef = null;
            });
            return (
              <Image
                ref={(el) => {
                  branchRef = el;
                  imageRef = el;
                }}
                src={src()}
                fadeDuration={0}
                onLoad={({ size }) => {
                  if (!valid() || !loaded(src())) return;
                  const k = untracked(key);
                  const measured = untracked(thumbnailNaturalSize) ?? size;
                  lastLoaded = { src: src(), size: measured };
                  if (k) {
                    localSize.set({ key: k, size: measured });
                    if (untracked(() => props.attachment)) rememberSize(k, measured);
                  }
                  onImageLoaded(src(), measured);
                }}
                onError={({ message }) => {
                  if (valid()) onImageError(src(), message);
                }}
                style={(() => {
                  const ratio = tileAspectRatio();
                  const nat = ratio === undefined ? natural() : null;
                  const { keepNatural, fit } = thumbImagePresentation(box(), nat, {
                    full: props.full,
                    square: props.square,
                    aspectRatio: ratio,
                  });
                  return {
                    width: keepNatural && nat ? nat.width : "100%",
                    height: keepNatural && nat ? nat.height : "100%",
                    objectFit: fit,
                    opacity: hiddenByPreview() ? 0 : props.dim ? 0.6 : 1,
                  };
                })()}
              />
            );
          }}
        </If>
      </PressSurface>
    </View>
  );
}

function FailedMark() {
  return <Icon name="warning" size={16} class="text-faint" />;
}

/**
 * Images in the conversation, smaller when there are more than two: a message's above its bubble (`end`), a tool's
 * under its row (`start`).
 */
export function MessageImages(props: {
  threadId: string;
  images: readonly ResourceRef[];
  tool?: boolean;
  align?: "start" | "end";
  dim?: boolean;
  class?: string;
}) {
  const shown = () => props.images.map((attachment) => ({ attachment, tool: props.tool, threadId: props.threadId }));
  return (
    <If when={props.images.length > 0}>
      <View
        class={`max-w-[78%] flex-row flex-wrap gap-1.5 ${props.align === "start" ? "justify-start" : "justify-end"} ${props.class ?? ""}`}
      >
        <Each of={props.images} key={assetIdentityOf}>
          {(image, index) => (
            <ImageThumb
              attachment={image()}
              threadId={props.threadId}
              height={props.images.length > 2 ? 60 : 84}
              dim={props.dim}
              label={t("attachments.previewNamed", { name: resourceName(image()) })}
              onPin={() => openAttachment(props.threadId, image(), true, props.tool)}
              onPress={(origin) => openPreview(shown(), index(), origin)}
            />
          )}
        </Each>
      </View>
    </If>
  );
}

function PreviewButton(props: {
  icon: IconName;
  label: string;
  disabled?: boolean;
  selected?: boolean;
  /** Without one, what it is in does the pressing (a popover's trigger). */
  onPress?: () => void;
}) {
  return (
    <BaseButton
      accessibilityLabel={props.label}
      tooltip={<TooltipText text={props.label} />}
      disabled={props.disabled}
      selected={props.selected}
      onPress={props.onPress}
      class={`h-8 w-8 items-center justify-center ${RADIUS.lg} ${props.disabled ? "opacity-25" : "opacity-80 hover:bg-white/15 hover:opacity-100 selected:bg-white/15 selected:opacity-100"}`}
    >
      <Icon name={props.icon} size={20} class="text-white" />
    </BaseButton>
  );
}

/** The preview, over the whole window while an image is open (`openPreview`). Keyed by session id so opening a new
 * preview while an older one is closing tears down the old Dialog cleanly without remounting during paging. */
export function ImagePreview() {
  return (
    <Each of={preview() ? [preview()!] : []} key={(s) => s.id}>
      {(open) => <PreviewDialog session={open} />}
    </Each>
  );
}

function PreviewDialog(props: { session: () => PreviewSession }) {
  const dialogOpened = signal(false);
  let onEscape: (() => void) | null = null;
  let onForceDismiss: (() => void) | null = null;
  return (
    <>
      <ModalMark onClose={() => onEscape?.()} />
      <Dialog
        accessibilityLabel={t("images.previewTitle")}
        animation="none"
        closeOnEscape={false}
        closeOnBackdropPress={false}
        onOpen={() => dialogOpened.set(true)}
        onCancel={() => onEscape?.()}
        onOpenChange={({ open: stays }) => {
          if (!stays) onForceDismiss?.();
        }}
        class={`h-full w-full ${uiFont()}`}
      >
        <PreviewBody
          session={props.session}
          dialogOpened={dialogOpened()}
          registerHandlers={(handlers) => {
            onEscape = handlers.onEscape;
            onForceDismiss = handlers.onForceDismiss;
          }}
        />
        <ToastHost />
      </Dialog>
    </>
  );
}

type PreviewPhase =
  | { kind: "arming" }
  | { kind: "open"; paired: boolean }
  | { kind: "closing-measure" }
  | { kind: "closing-fly"; target: FlightRect; src: string; placeholder?: string }
  | { kind: "closing-fade" };

type LocalSlideState =
  | { kind: "loading" }
  | {
      kind: "ready_external";
      blobUrl: string;
      absolutePath: string;
      resolvedPath: string | null;
      size: number;
    }
  | {
      kind: "upgraded_workspace";
      image: Extract<PreviewImage, { attachment: ResourceRef }>;
    }
  | {
      kind: "error";
      reason: string;
      canRetry?: boolean;
      openWithSystemPath?: string;
      menuPath?: string;
    };

function readyExternalFromPreloaded(
  preloaded: LocalImagePreloaded,
): Extract<LocalSlideState, { kind: "ready_external" }> {
  return {
    kind: "ready_external",
    blobUrl: preloaded.blobUrl,
    absolutePath: preloaded.absolutePath,
    resolvedPath: preloaded.resolvedPath ?? null,
    size: preloaded.size,
  };
}

function PreviewBody(props: {
  session: () => PreviewSession;
  dialogOpened: boolean;
  registerHandlers: (handlers: { onEscape: () => void; onForceDismiss: () => void }) => void;
}) {
  const sessionId = untracked(() => props.session().id);
  const initialOrigin = untracked(() => props.session().origin);
  const initialReduced = untracked(reduceMotion);
  const canTryOpenFlight = initialOrigin !== null && !initialReduced;
  const images = () => props.session().images;
  const index = () => props.session().index;
  const current = () => images()[index()]!;
  const key = () => keyOf(current());
  const pictureKey = () => `${index()}:${key()}`;

  // Manage `blob:` URLs for `local_path` slides across slide transitions, lightbox dismissal, and `deviceCache.onClear`.
  const ownedBlobUrls = new Set<string>();
  const registerBlobUrl = (blobUrl: string) => {
    ownedBlobUrls.add(blobUrl);
  };
  const revokeBlobUrl = (blobUrl: string) => {
    if (!ownedBlobUrls.delete(blobUrl)) return;
    URL.revokeObjectURL(blobUrl);
  };
  const revokeAllOwnedBlobs = () => {
    for (const blobUrl of ownedBlobUrls) revokeBlobUrl(blobUrl);
  };
  unclaimedPreloaded.delete(sessionId);
  for (const blobUrl of collectPreloadedBlobs(untracked(() => props.session().images))) {
    registerBlobUrl(blobUrl);
  }
  cleanup(revokeAllOwnedBlobs);
  cleanup(deviceCache.onClear(revokeAllOwnedBlobs));

  const initialImage = untracked(current);
  const initialLocalSlide: LocalSlideState | null =
    isLocalPathImage(initialImage) && initialImage.preloaded
      ? readyExternalFromPreloaded(initialImage.preloaded)
      : isLazyPreviewImage(initialImage)
        ? { kind: "loading" }
        : null;
  const localSlide = signal<LocalSlideState | null>(initialLocalSlide);
  const localRetry = signal<{ key: string; count: number }>({ key: "", count: 0 });

  effect(() => {
    const slideKey = pictureKey();
    const retryState = localRetry();
    const isRetry = retryState.key === slideKey && retryState.count > 0;
    const image = current();
    if (!isLazyPreviewImage(image)) {
      localSlide.set(null);
      return;
    }
    if (!isRetry && isLocalPathImage(image) && image.preloaded && ownedBlobUrls.has(image.preloaded.blobUrl)) {
      const preloaded = image.preloaded;
      localSlide.set(readyExternalFromPreloaded(preloaded));
      cleanup(() => revokeBlobUrl(preloaded.blobUrl));
      return;
    }
    localSlide.set({ kind: "loading" });
    let active = true;
    let slideBlobUrl: string | null = null;
    cleanup(() => {
      active = false;
      if (slideBlobUrl) {
        revokeBlobUrl(slideBlobUrl);
        slideBlobUrl = null;
      }
    });
    const session = connection.resourceSession();
    if (!session) {
      localSlide.set({ kind: "error", reason: t("resources.disabledOffline"), canRetry: true });
      return;
    }
    const sessionIdentity = session.identity;
    const valid = deviceCache.capture();
    const stillCurrent = () => active && valid() && connection.resourceSession()?.identity === sessionIdentity;
    const maxMb = ATTACHMENT_MAX_BYTES / 1048576;

    void (async () => {
      const resolved =
        image.kind === "asset_locator"
          ? await resolveAssetLocatorPreviewImage(
              {
                threadId: image.threadId,
                previewThreadId: image.previewThreadId,
                turnId: image.turnId,
                rawUrl: image.rawUrl,
              },
              stillCurrent,
            )
          : await resolveLocalPreviewImage(
              {
                threadId: image.threadId,
                previewThreadId: image.previewThreadId,
                turnId: image.turnId,
                rawPath: image.rawPath,
              },
              stillCurrent,
            );
      if (!resolved || !stillCurrent()) return;

      switch (resolved.kind) {
        case "managed":
          localSlide.set({
            kind: "upgraded_workspace",
            image: {
              attachment: resolved.attachment,
              live: resolved.live,
              filePath: resolved.filePath,
              mime: resolved.mime,
              tool: true,
              threadId: resolved.threadId,
              ticketUrl: resolved.ticketUrl,
              ticketExpiresAt: resolved.ticketExpiresAt,
            },
          });
          return;
        case "local_bytes": {
          const blobUrl = URL.createObjectURL(new Blob([resolved.bytes], { type: resolved.mime }));
          let transferred = false;
          try {
            if (!stillCurrent()) return;
            slideBlobUrl = blobUrl;
            registerBlobUrl(blobUrl);
            transferred = true;
            localSlide.set({
              kind: "ready_external",
              blobUrl,
              absolutePath: resolved.absolutePath,
              resolvedPath: resolved.resolvedPath,
              size: resolved.size,
            });
          } finally {
            if (!transferred) URL.revokeObjectURL(blobUrl);
          }
          return;
        }
        case "degraded":
          localSlide.set({
            kind: "error",
            reason:
              resolved.reasonKind === "too_large"
                ? t("images.tooLargeCannotPreview", { maxMb })
                : t("images.unsupportedCannotPreview"),
            openWithSystemPath: resolved.canOpenWithSystem ? resolved.absolutePath : undefined,
            menuPath: hasLocalReadSession() ? resolved.absolutePath : undefined,
          });
          return;
        case "ambiguous":
          localSlide.set({ kind: "error", reason: t("message.multipleFilesFound") });
          return;
        case "error":
          localSlide.set({ kind: "error", reason: resolved.message, canRetry: resolved.canRetry });
          return;
      }
    })();
  });

  const effectiveCurrent = (): ResolvedPreviewImage | null => {
    const image = current();
    if (!isLazyPreviewImage(image)) return image;
    const slide = localSlide();
    if (slide?.kind === "upgraded_workspace") return slide.image;
    if (slide?.kind === "ready_external") return { src: slide.blobUrl, name: image.name };
    return null;
  };
  const { url, reusableUrl, failure, onImageError, mountImage } = imageSource(effectiveCurrent);
  const clipboard = imageCopy(
    () => (effectiveCurrent() ? pictureKey() : null),
    () => effectiveCurrent() ?? undefined,
    "button",
  );
  const localSizes = signal<ReadonlyMap<string, Size>>(
    new Map(initialOrigin ? [[initialOrigin.key, initialOrigin.size]] : []),
  );
  const naturalOf = (k: string) => localSizes().get(k) ?? sizeOf(k);
  const recordLocalSize = (k: string, size: Size) => {
    const prev = untracked(localSizes).get(k);
    if (prev?.width === size.width && prev.height === size.height) return;
    localSizes.set(new Map(untracked(localSizes)).set(k, size));
  };
  effect(() => {
    const k = key();
    if (localSizes().has(k)) return;
    const warm = sizeOf(k);
    if (isValidSize(warm)) {
      recordLocalSize(k, warm);
      return;
    }
    // A 1pt placeholder can leave NSH displaying a tiny decode after resize. Read the header
    // first for unmeasured gallery entries and links, then mount at the actual preview size.
    const src = url();
    if (!src || failure() !== null) return;
    const valid = deviceCache.capture();
    let active = true;
    cleanup(() => {
      active = false;
    });
    void Image.getSize(src).then(
      (size) => {
        if (!active || !valid()) return;
        if (!isValidSize(size)) {
          onImageError(src, "");
          return;
        }
        recordLocalSize(k, size);
      },
      (error) => {
        if (active && valid()) onImageError(src, describeFailure(error));
      },
    );
  });
  const many = () => images().length > 1;
  // NSH 0.12 isolates `sharedElement` by layout root (`Kind::Modal`), so both the start/return thumbnail proxy and
  // the full preview `<Image>` live inside this `<Dialog>` and pair via this shared key in the same commit.
  const flightKey = `suco-image-flight-${sessionId}`;
  const phase = signal<PreviewPhase>(initialReduced ? { kind: "open", paired: false } : { kind: "arming" });
  const openOriginRect = signal<FlightRect | null | undefined>(canTryOpenFlight ? undefined : null);
  const anchorLaidOut = signal(false);
  const shownSrc = signal<string | null>(null);
  // A retained image can get a fresh URL. Replaced images clear this on unmount.
  effect(() => {
    url();
    shownSrc.set(null);
  });
  let checkAtFitZoom: (() => boolean) | null = null;
  const registerFitZoomCheck = (fn: () => boolean) => {
    checkAtFitZoom = fn;
    return () => {
      if (checkAtFitZoom === fn) checkAtFitZoom = null;
    };
  };
  let lastLayout: Size | null = null;
  // Undefined until the window layout is confirmed. On timeout, null allows the estimate until the next layout.
  const measuredRoom = signal<Size | null | undefined>(undefined);
  const room = () => measuredRoom() ?? estimatedPreviewRoom(windowSize());
  const drawn = () => previewDrawnSize(room(), naturalOf(key()));
  let alive = true;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  const finishClose = () => {
    invalidatePreviewIntents();
    if (untracked(preview)?.id === sessionId) preview.set(null);
  };
  cleanup(() => {
    alive = false;
    clearTimeout(closeTimer);
    if (untracked(hiddenThumb) === initialOrigin) hiddenThumb.set(null);
  });
  // During measurement the image stays paired and visible, but no further input can change it.
  const closeLocked = () => phase().kind !== "arming" && phase().kind !== "open";
  const isExiting = () => phase().kind === "closing-fly" || phase().kind === "closing-fade";
  const controlsVisible = () => phase().kind !== "arming" && !isExiting();
  const pointerEvents = () => (closeLocked() ? ("none" as const) : ("box-none" as const));
  const paired = () => {
    const p = phase();
    return p.kind === "closing-fly" || p.kind === "closing-measure" || (p.kind === "open" && p.paired);
  };
  effect(() => {
    hiddenThumb.set(paired() && activeError() === null ? props.session().origin : null);
  });
  const enterOpenWithoutFlight = () => phase.set({ kind: "open", paired: false });
  const showImage = (nextImages: readonly PreviewImage[], nextIndex: number) => {
    batch(() => {
      enterOpenWithoutFlight();
      preview.set({ id: sessionId, images: nextImages, index: nextIndex, origin: null });
    });
  };
  const startFadeClose = () => {
    if (untracked(reduceMotion)) return finishClose();
    phase.set({ kind: "closing-fade" });
    closeTimer = setTimeout(finishClose, PREVIEW_FADE_OUT_MS + CLOSE_UNMOUNT_MARGIN_MS);
  };
  // Shared frames exclude zoom and pan transforms. A return from a transformed image would jump.
  const atFit = () => checkAtFitZoom?.() === true && untracked(activeError) === null && untracked(drawn) !== null;
  const requestClose = (mode: "auto" | "fade" = "auto") => {
    if (untracked(closeLocked)) return;
    invalidatePreviewIntents();
    if (untracked(infoOpen)) infoOpen.set(false);
    if (untracked(phase).kind === "arming" || untracked(reduceMotion)) return finishClose();
    const origin = untracked(() => props.session().origin);
    if (mode === "fade" || !origin || !untracked(paired) || !atFit()) return startFadeClose();
    phase.set({ kind: "closing-measure" });
    void origin.measure().then((target) => {
      if (!alive || untracked(preview)?.id !== sessionId || untracked(phase).kind !== "closing-measure") return;
      const full = untracked(() => {
        const shown = shownSrc();
        return shown !== null && reusableUrl() === shown ? shown : null;
      });
      const thumb = untracked(origin.thumbSrc);
      const src = full ?? thumb;
      if (
        !target ||
        !src ||
        !atFit() ||
        untracked(reduceMotion) ||
        !isVisibleFlightRect(target, untracked(windowSize), untracked(openOriginRect) ?? null)
      ) {
        startFadeClose();
        return;
      }
      phase.set({ kind: "closing-fly", target, src, placeholder: thumb && src !== thumb ? thumb : undefined });
      closeTimer = setTimeout(finishClose, RETURN_FLIGHT.settleMs + CLOSE_UNMOUNT_MARGIN_MS);
    });
  };
  if (canTryOpenFlight) {
    void initialOrigin.measure().then((rect) => {
      if (!alive || untracked(phase).kind !== "arming") return;
      openOriginRect.set(rect && isVisibleFlightRect(rect, untracked(windowSize)) ? rect : null);
    });
  }
  const go = (step: number) => {
    if (untracked(closeLocked)) return;
    const list = images();
    const next = index() + step;
    if (next >= 0 && next < list.length) showImage(list, next);
  };
  const managedImage = () => {
    const image = effectiveCurrent();
    return image && "attachment" in image && !image.localUrl && !image.remove ? image : null;
  };
  const externalMenu = () => {
    if (managedImage() || !hasLocalReadSession()) return null;
    const slide = isLazyPreviewImage(current()) ? localSlide() : null;
    if (slide?.kind === "ready_external") {
      return {
        path: slide.absolutePath,
        canOpenDefault: canOpenImageWithSystem(slide.absolutePath, undefined, slide.resolvedPath),
      };
    }
    if (slide?.kind === "error" && slide.menuPath) {
      return { path: slide.menuPath, canOpenDefault: Boolean(slide.openWithSystemPath) };
    }
    return null;
  };
  const activeError = () => {
    const slide = isLazyPreviewImage(current()) ? localSlide() : null;
    if (slide?.kind === "error") {
      return {
        message: slide.reason,
        canRetry: slide.canRetry === true,
        openWithSystemPath: slide.openWithSystemPath,
      };
    }
    const fail = failure();
    if (fail !== null) {
      const openPath =
        slide?.kind === "ready_external" &&
        hasLocalReadSession() &&
        canOpenImageWithSystem(slide.absolutePath, undefined, slide.resolvedPath)
          ? slide.absolutePath
          : undefined;
      return {
        message: failureText(fail),
        canRetry: true,
        openWithSystemPath: openPath,
      };
    }
    return null;
  };
  const openExternalImageWithProbe = (absolutePath: string) => {
    if (untracked(closeLocked)) return;
    if (!hasLocalReadSession()) {
      showToast(t("resources.openFailed", { reason: t("resources.reasons.remote_environment") }), { tone: "error" });
      return;
    }
    const sessionIdentity = connection.resourceSession()?.identity;
    const valid = deviceCache.capture();
    void (async () => {
      try {
        const probe = await probeLocalImageOpenTarget(absolutePath);
        if (
          !alive ||
          !valid() ||
          connection.resourceSession()?.identity !== sessionIdentity ||
          !hasLocalReadSession()
        ) {
          return;
        }
        if (!probe.ok) {
          showToast(t("resources.openFailed", { reason: probe.reason }), { tone: "error" });
          return;
        }
        openWithSystem(absolutePath);
      } catch (error) {
        if (alive && valid()) {
          showToast(t("resources.openFailed", { reason: describeFailure(error) }), { tone: "error" });
        }
      }
    })();
  };
  const retryCurrent = () => {
    const cur = current();
    const slide = isLazyPreviewImage(cur) ? localSlide() : null;
    if (isLazyPreviewImage(cur) && slide?.kind !== "upgraded_workspace") {
      failures.set(clearImageFailure(failures(), url()));
      const slideKey = pictureKey();
      const prev = untracked(localRetry);
      localRetry.set({ key: slideKey, count: prev.key === slideKey ? prev.count + 1 : 1 });
      return;
    }
    const resolved = effectiveCurrent();
    if (resolved) retry(resolved, url());
  };
  const removable = () => {
    const image = current();
    return "attachment" in image ? (image.remove ?? null) : null;
  };
  const remove = () => {
    if (untracked(closeLocked)) return;
    removable()?.();
    const list = images();
    const currentIndex = index();
    const rest = list.filter((_, i) => i !== currentIndex);
    if (rest.length === 0) requestClose("fade");
    else showImage(rest, Math.min(currentIndex, rest.length - 1));
  };
  const infoOpen = signal(false);
  let infoClosedAt = 0;
  const setInfoOpen = (open: boolean) => {
    if (open && untracked(closeLocked)) return;
    if (!open && untracked(infoOpen)) infoClosedAt = Date.now();
    infoOpen.set(open);
  };
  // Closing the info popover can deliver the same click to the backdrop. Escape has no such delay.
  const dismiss = (backdrop = false) => {
    if (untracked(closeLocked)) return;
    if (infoOpen()) setInfoOpen(false);
    else if (!backdrop || Date.now() - infoClosedAt >= 200) requestClose();
  };
  const pressBackdrop = () => dismiss(true);
  dismissOnNewModal(infoOpen, () => setInfoOpen(false));
  const infoOrigin = popupOriginFor("top", "start", infoOpen);
  // The window's own Escape (the composer stops a turn with it) must not get past the preview: it closes the info
  // first, then the preview (and absorbs repeats while closing so Esc never aborts a running turn).
  const escape = () => dismiss();
  props.registerHandlers({ onEscape: escape, onForceDismiss: finishClose });
  const copy = () => {
    if (!untracked(closeLocked)) clipboard.copy();
  };
  cleanup(keymap.bind("mod+c", copy, { when: "always", overFocused: true }));
  cleanup(keymap.bind({ escape, left: () => go(-1), right: () => go(1) }, { when: "always" }));
  const originThumbSrc = () => {
    const origin = props.session().origin;
    return origin && origin.key === key() ? origin.thumbSrc() : null;
  };
  // Undefined means measurement is pending, null means there is no viable start anchor.
  effect(() => {
    if (phase().kind !== "arming" || measuredRoom() === undefined) return;
    const rect = openOriginRect();
    if (rect === null || activeError() !== null || reduceMotion()) enterOpenWithoutFlight();
    else if (rect && anchorLaidOut()) phase.set({ kind: "open", paired: drawn() !== null });
  });
  // onOpen can precede the final window layout. A resize between the two must not leave the dialog transparent.
  effect(() => {
    if (!props.dialogOpened || phase().kind !== "arming") return;
    const timer = setTimeout(() => {
      if (!alive || untracked(phase).kind !== "arming") return;
      batch(() => {
        measuredRoom.set(lastLayout);
        enterOpenWithoutFlight();
      });
    }, PREVIEW_ARM_FALLBACK_MS);
    cleanup(() => clearTimeout(timer));
  });
  /** What the info button shows: the image's size in pixels once loaded, and in bytes when known. */
  const info = () => {
    const size = naturalOf(key());
    const image = effectiveCurrent();
    const slide = isLazyPreviewImage(current()) ? localSlide() : null;
    const bytes =
      image && "attachment" in image ? image.attachment.size : slide?.kind === "ready_external" ? slide.size : null;
    return [size ? `${size.width} × ${size.height}` : null, bytes !== null ? sizeText(bytes) : null].filter(
      (line) => line !== null,
    );
  };
  // The fade-only exit uses the same duration on all three layers.
  const fadeDuration = (enterMs: number, returnMs = enterMs) => {
    const kind = phase().kind;
    if (kind === "closing-fade") return transitionDurationMs(PREVIEW_FADE_OUT_MS);
    return transitionDurationMs(kind === "closing-fly" ? returnMs : enterMs);
  };
  const chromeStyle = () => ({
    opacity: controlsVisible() ? 1 : 0,
    pointerEvents: pointerEvents(),
    transitionDuration: fadeDuration(200, 130),
  });
  return (
    <View class="relative h-full w-full">
      {/* Animated dark scrim: independent of the flying image so open/close flights stay at full opacity while the
          backdrop coordinates cleanly underneath. */}
      <View
        class={`absolute inset-0 ${FADE_TRANSITION_CLASS}`}
        style={{
          backgroundColor: "rgba(12, 12, 12, 0.7)",
          opacity: controlsVisible() ? 1 : 0,
          transitionDuration: fadeDuration(canTryOpenFlight ? 240 : 180, 220),
        }}
        focusable={false}
        accessibilityElementsHidden
        onPress={pressBackdrop}
      />
      {/* The window's controls stay over the preview at its top left: only the actions, at the right. */}
      <View
        class={`min-h-[52px] flex-row items-center justify-end gap-3 pr-3 pt-2.5 ${FADE_TRANSITION_CLASS}`}
        style={chromeStyle()}
      >
        <PreviewButton
          icon={clipboard.icon()}
          label={t("images.copyShortcut")}
          disabled={clipboard.disabled()}
          onPress={copy}
        />
        <If when={managedImage()?.threadId}>
          <BaseButton
            accessibilityLabel={t("images.pinToRight")}
            class={`h-8 flex-row items-center gap-1 ${RADIUS.lg} px-2 hover:bg-white/15`}
            onPress={() => {
              if (untracked(closeLocked)) return;
              const image = managedImage();
              if (
                image?.threadId &&
                openAttachment(image.threadId, image.attachment, true, image.tool, image.live?.revision)
              ) {
                requestClose("fade");
              }
            }}
          >
            <Icon name="pin" size={16} class="text-white" />
            <Text class="text-sm text-white">{t("images.pinToRight")}</Text>
          </BaseButton>
        </If>
        <If when={removable()}>
          <PreviewButton icon="trash" label={t("images.removeThisImage")} onPress={remove} />
        </If>
        <PreviewButton icon="close" label={t("images.closePreview")} onPress={() => requestClose("auto")} />
      </View>
      <View class="flex-1 flex-row items-center pt-3" style={{ pointerEvents: pointerEvents() }}>
        <View class={`w-[60px] items-center ${FADE_TRANSITION_CLASS}`} style={chromeStyle()}>
          <If when={many()}>
            <PreviewButton
              icon="chevronLeft"
              label={t("images.previousImage")}
              disabled={index() === 0}
              onPress={() => go(-1)}
            />
          </If>
        </View>
        <View
          class={`h-full flex-1 items-center justify-center ${FADE_TRANSITION_CLASS}`}
          style={{
            opacity: isExiting() || (phase().kind === "arming" && !openOriginRect()) ? 0 : 1,
            pointerEvents: pointerEvents(),
            transitionDuration: fadeDuration(180),
          }}
          onLayout={({ bounds }) => {
            const next = { width: bounds.size.width, height: bounds.size.height };
            lastLayout = next;
            const prev = measuredRoom();
            if (prev === undefined && !matchesPreviewRoom(next, windowSize())) return;
            if (prev?.width !== next.width || prev.height !== next.height) measuredRoom.set(next);
          }}
        >
          <If when={phase().kind !== "closing-fly"}>
            <If
              when={activeError()}
              else={
                <PreviewPicture
                  pictureKey={pictureKey()}
                  src={url()}
                  shownSrc={shownSrc}
                  originThumbSrc={originThumbSrc()}
                  image={current()}
                  drawn={drawn()}
                  room={room()}
                  onBackdropPress={pressBackdrop}
                  onContextMenu={(e) => {
                    if (!untracked(closeLocked)) void DesktopMenu.popup([clipboard.menuItem()], e.pagePosition);
                  }}
                  flightKey={paired() ? flightKey : null}
                  visible={phase().kind !== "arming"}
                  closing={closeLocked()}
                  onMeasured={recordLocalSize}
                  registerFitZoomCheck={registerFitZoomCheck}
                  mountImage={mountImage}
                  onImageError={onImageError}
                />
              }
            >
              {(error) => (
                <View class="items-center gap-3" onPress={() => {}}>
                  <Text class={`${uiText("sm")} text-white/80`}>{error().message}</Text>
                  <If when={error().openWithSystemPath || error().canRetry}>
                    <View class="flex-row items-center gap-2">
                      <If when={error().openWithSystemPath}>
                        {(path) => (
                          <BaseButton
                            accessibilityLabel={t("images.openWithDefaultApp")}
                            onPress={() => openExternalImageWithProbe(path())}
                            class={`${RADIUS.lg} border border-white/30 px-3 py-1.5 hover:bg-white/15`}
                          >
                            <Text class={`${uiText("sm")} text-white`}>{t("images.openWithDefaultApp")}</Text>
                          </BaseButton>
                        )}
                      </If>
                      <If when={error().canRetry}>
                        <BaseButton
                          accessibilityLabel={t("common.retry")}
                          onPress={() => {
                            if (!untracked(closeLocked)) retryCurrent();
                          }}
                          class={`${RADIUS.lg} border border-white/30 px-3 py-1.5 hover:bg-white/15`}
                        >
                          <Text class={`${uiText("sm")} text-white`}>{t("common.retry")}</Text>
                        </BaseButton>
                      </If>
                    </View>
                  </If>
                </View>
              )}
            </If>
          </If>
        </View>
        <View class={`w-[60px] items-center ${FADE_TRANSITION_CLASS}`} style={chromeStyle()}>
          <If when={many()}>
            <PreviewButton
              icon="chevronRight"
              label={t("images.nextImage")}
              disabled={index() === images().length - 1}
              onPress={() => go(1)}
            />
          </If>
        </View>
      </View>
      <View class={`min-h-[60px] flex-row items-center pb-3 ${FADE_TRANSITION_CLASS}`} style={chromeStyle()}>
        <View class="w-[60px] items-center" style={{ pointerEvents: pointerEvents() }}>
          <If when={info().length > 0}>
            <Popover
              open={infoOpen()}
              onOpenChange={({ open }) => setInfoOpen(open)}
              placement="top"
              align="start"
              offset={6}
              onPosition={infoOrigin.onPosition}
              onClose={infoOrigin.onClose}
              popupClass={`gap-1 ${RADIUS.lg} border border-white/10 bg-[#262626] px-3 py-2 shadow-lg ${POPUP_MOTION} ${uiFont()}`}
              popupStyle={infoOrigin.style()}
              popupStartingClass={POPUP_STARTING}
              popupEndingClass={POPUP_ENDING}
              trigger={<PreviewButton icon="info" label={t("images.imageInfo")} selected={infoOpen()} />}
            >
              <Each of={info()} key={(line) => line}>
                {(line) => <Text class={`${uiText(12.5)} text-white/85`}>{line()}</Text>}
              </Each>
            </Popover>
          </If>
        </View>
        <View class="flex-1 flex-row items-center justify-center" style={{ pointerEvents: pointerEvents() }}>
          <View class="max-w-full flex-row items-center gap-2 px-2 py-1" onPress={() => {}}>
            <Text class={`line-clamp-1 shrink ${uiText(13, 500)} text-white/90`}>{nameOf(current())}</Text>
            <If when={many()}>
              <Text class={`${uiText(13)} text-white/50`}>{`${index() + 1} / ${images().length}`}</Text>
            </If>
          </View>
        </View>
        <View class="w-[60px] items-center" style={{ pointerEvents: pointerEvents() }}>
          <Each of={managedImage() ? [managedImage()!] : []} key={keyOf}>
            {(image) => (
              <ResourceActionMenu
                resource={image().attachment}
                live={image().live}
                surface={image().tool ? "tool_image" : "image_preview"}
              />
            )}
          </Each>
          <Each of={externalMenu() ? [externalMenu()!] : []} key={(m) => m.path}>
            {(menu) => (
              <IconMenuButton
                label={t("resources.moreActions")}
                icon="more"
                tooltip
                size="md"
                align="end"
                placement="top"
                class="text-white hover:bg-white/15 hover:text-white"
                openClass="bg-white/15 text-white"
              >
                <If when={platform.name === "macos"}>
                  <MenuRow
                    label={t("resources.action.reveal_in_finder")}
                    icon="finder"
                    onSelect={() => void revealInFinder(menu().path)}
                  />
                </If>
                <If when={menu().canOpenDefault}>
                  <MenuRow
                    label={t("images.openWithDefaultApp")}
                    icon="openExternal"
                    onSelect={() => openExternalImageWithProbe(menu().path)}
                  />
                </If>
                <MenuRow
                  label={t("resources.action.copy_path")}
                  icon="copy"
                  onSelect={() => copyPathWithToast(menu().path, false)}
                />
              </IconMenuButton>
            )}
          </Each>
        </View>
      </View>
      {/* Same-root start anchor inside `<Dialog>`: laid out once at the thumbnail's exact window rect while the dialog
          is still transparent, then unmounted in the same commit that assigns `flightKey` to `PreviewPicture`. */}
      <If when={phase().kind === "arming" ? openOriginRect() : null}>
        {(rect) => (
          <View
            sharedElement={flightKey}
            importantForAccessibility="no"
            onLayout={({ bounds }) => {
              if (bounds.size.width > 0 && bounds.size.height > 0) anchorLaidOut.set(true);
            }}
            style={flightStyle(rect())}
          />
        )}
      </If>
      {/* Unclipped same-root return image: mounts in the exact same commit that unmounts `PreviewPicture`, taking over
          both its current mid-flight frame and spring velocity (`MountItem::FrameFrom`) back to the measured thumbnail. */}
      <If
        when={(() => {
          const p = phase();
          return p.kind === "closing-fly" ? p : null;
        })()}
      >
        {(closing) => (
          <Image
            src={closing().src}
            placeholder={closing().placeholder}
            fadeDuration={0}
            sharedElement={flightKey}
            sharedTransition={RETURN_FLIGHT.transition}
            accessible={false}
            style={{ ...flightStyle(closing().target), objectFit: "cover" }}
          />
        )}
      </If>
    </View>
  );
}

/** The picture, at its own shape; shows "loading" only if still decoding past `LOADING_HINT_DELAY_MS`. */
function PreviewPicture(props: {
  pictureKey: string;
  src: string | null;
  shownSrc: Signal<string | null>;
  originThumbSrc: string | null;
  image: PreviewImage;
  drawn: PreviewDrawn | null;
  room: Size | null;
  onBackdropPress: () => void;
  onContextMenu: (e: import("nsh").ContextMenuEvent) => void;
  flightKey: string | null;
  visible: boolean;
  closing: boolean;
  onMeasured: (key: string, size: Size) => void;
  registerFitZoomCheck: (fn: () => boolean) => () => void;
  mountImage: () => (src: string) => boolean;
  onImageError: (url: string, message: string) => void;
}) {
  const valid = deviceCache.capture();
  const key = () => keyOf(props.image);
  const sharedKey = () => (props.drawn && props.flightKey ? props.flightKey : undefined);
  const loaded = () => props.src !== null && props.shownSrc() === props.src;
  const waiting = computed(() => props.visible && (!loaded() || !props.drawn));
  const showLoading = signal(false);
  effect(() => {
    void props.pictureKey;
    showLoading.set(false);
    if (!waiting()) return;
    const timer = setTimeout(() => showLoading.set(true), LOADING_HINT_DELAY_MS);
    cleanup(() => clearTimeout(timer));
  });
  return (
    <Each of={[props.pictureKey]} key={(k) => k}>
      {() => {
        const zoom = signal(FIT_ZOOM);
        const animate = signal(false);
        const dragging = signal(false);
        // Keep overflow unclipped until zoom is activated so shared-element open flights originating outside the
        // inset preview room (e.g. composer thumbnails at the bottom edge) are never clipped.
        const clipZoom = signal(false);
        let zoomTransitionEndsAt = 0;
        const view = computed(() =>
          props.drawn && props.room ? constrainPreviewZoom(zoom(), props.drawn, props.room) : FIT_ZOOM,
        );
        cleanup(
          props.registerFitZoomCheck(() => {
            const v = untracked(view);
            return (
              Math.abs(v.scale - 1) < 0.001 &&
              Math.abs(v.x) < 0.5 &&
              Math.abs(v.y) < 0.5 &&
              Date.now() >= zoomTransitionEndsAt
            );
          }),
        );
        const magnify = (factor: number, pointer: { x: number; y: number }) => {
          if (props.closing || !loaded() || !props.drawn || !props.room || factor === 1) return;
          animate.set(false);
          zoomTransitionEndsAt = 0;
          const next = zoomPreviewAt(view(), view().scale * factor, pointer, props.drawn, props.room);
          if (next.scale > 1) clipZoom.set(true);
          zoom.set(next);
        };
        let start = { x: 0, y: 0 };
        let moved = false;
        const imageAvailable = () => props.src !== null || props.originThumbSrc !== null;
        return (
          <View
            class={`h-full w-full items-center justify-center ${clipZoom() ? "overflow-hidden" : "overflow-visible"}`}
            style={{ pointerEvents: props.closing ? "none" : "box-none" }}
            onPinch={({ delta, position }) => magnify(1 + delta, position)}
            onWheel={({ delta, deltaMode, position }) => magnify(previewWheelFactor(delta.y, deltaMode), position)}
          >
            {/* Keep receiving wheel and pinch events here even when the image shrinks away from the pointer. */}
            <View
              class="absolute inset-0"
              focusable={false}
              accessibilityElementsHidden
              onPress={props.onBackdropPress}
            />
            <View
              role="imagebutton"
              onContextMenu={props.onContextMenu}
              accessibilityLabel={nameOf(props.image)}
              accessibilityValue={{ text: `${Math.round(view().scale * 100)}%` }}
              accessibilityHint={view().scale > 1 ? t("workbench.fitWindow") : t("workbench.zoomIn")}
              class={`shrink-0 items-center justify-center ${animate() ? "transition-transform ease-out-strong motion-reduce:transition-none" : ""}`}
              style={{
                translate: [view().x, view().y],
                scale: view().scale,
                cursor: dragging() ? "grabbing" : view().scale > 1 ? "zoom-out" : "zoom-in",
                transitionDuration: animate() ? transitionDurationMs(ZOOM_TRANSITION_MS) : undefined,
              }}
              onTouchStart={({ pageX, pageY }) => {
                start = { x: pageX - view().x, y: pageY - view().y };
                moved = false;
              }}
              onTouchMove={({ pageX, pageY }) => {
                if (props.closing || !props.drawn || !props.room || view().scale <= 1) return;
                const x = pageX - start.x;
                const y = pageY - start.y;
                if (!moved && Math.hypot(x - view().x, y - view().y) < 4) return;
                moved = true;
                dragging.set(true);
                animate.set(false);
                zoomTransitionEndsAt = 0;
                zoom.set(constrainPreviewZoom({ scale: view().scale, x, y }, props.drawn, props.room));
              }}
              onTouchEnd={() => dragging.set(false)}
              onTouchCancel={() => dragging.set(false)}
              onPress={({ position, clickCount }) => {
                if (props.closing || !loaded() || !props.drawn || !props.room || (clickCount && moved)) return;
                animate.set(true);
                zoomTransitionEndsAt = untracked(reduceMotion)
                  ? 0
                  : Date.now() + ZOOM_TRANSITION_MS + ZOOM_SETTLE_MARGIN_MS;
                if (view().scale > 1) {
                  zoom.set(FIT_ZOOM);
                  return;
                }
                clipZoom.set(true);
                // A press is local to the untransformed image. At or below fit it is centered.
                const pointer = {
                  x: props.room.width / 2 + (clickCount ? position.x - props.drawn.width / 2 : 0) * view().scale,
                  y: props.room.height / 2 + (clickCount ? position.y - props.drawn.height / 2 : 0) * view().scale,
                };
                zoom.set(zoomPreviewAt(view(), 2, pointer, props.drawn, props.room));
              }}
            >
              <If when={imageAvailable() && props.drawn ? props.drawn : null}>
                {(drawn) => {
                  const markLoaded = props.mountImage();
                  cleanup(() => props.shownSrc.set(null));
                  let lastPlaceholder: string | undefined;
                  const placeholder = () => {
                    const s = props.src;
                    if (s !== null && untracked(props.shownSrc) === s) return lastPlaceholder;
                    lastPlaceholder = props.originThumbSrc ?? undefined;
                    return lastPlaceholder;
                  };
                  return (
                    <Image
                      src={props.src ?? undefined}
                      placeholder={placeholder()}
                      fadeDuration={0}
                      sharedElement={sharedKey()}
                      sharedTransition={sharedKey() ? OPEN_FLIGHT.transition : undefined}
                      accessible={false}
                      onLoad={({ size }) => {
                        const loadedUrl = untracked(() => props.src);
                        if (!loadedUrl || !valid() || !markLoaded(loadedUrl)) return;
                        const k = untracked(key);
                        props.onMeasured(k, size);
                        rememberSize(k, size);
                        props.shownSrc.set(loadedUrl);
                      }}
                      onError={({ message }) => {
                        const failedUrl = untracked(() => props.src);
                        if (failedUrl && valid()) props.onImageError(failedUrl, message);
                      }}
                      style={{
                        width: drawn().width,
                        height: drawn().height,
                        opacity: props.visible ? 1 : 0,
                        objectFit: drawn().fit,
                        borderRadius: 0,
                        borderCurve: "continuous",
                      }}
                    />
                  );
                }}
              </If>
            </View>
            <If when={showLoading() && waiting()}>
              <View class="absolute inset-0 items-center justify-center">
                <Text class={`${uiText("sm")} text-white/60`}>{t("images.loading")}</Text>
              </View>
            </If>
          </View>
        );
      }}
    </Each>
  );
}

registerManagedCache({
  name: "session.images",
  estimatedBytes: () => (attempts.size + recentGrants.size() + untracked(sizes).size + untracked(failures).size) * 128,
  onClear() {
    invalidatePreviewIntents();
    for (const id of unclaimedPreloaded.keys()) revokeUnclaimedSession(id);
    batch(() => {
      hiddenThumb.set(null);
      preview.set(null);
      attempts.clear();
      recentGrants.clear();
      sizes.set(new Map());
      failures.set(new Map());
    });
  },
  // `attempts`, `sizes`, `failures`, and `recentGrants` are tiny bounded UI-state/metadata maps (256/256/128/128);
  // keep mounted failure/size/retry state and valid grants intact under pressure, pruning only expired/invalidated grants.
  trim() {
    recentGrants.prune(Date.now());
  },
});
