import { imageCopy } from "../resources/imageCopy.ts";
import { contentVisible } from "../../platform/visibility.ts";
import { actionsFor, executeResourceAction } from "../resources/executor.ts";
import { Menu as DesktopMenu } from "nsh/desktop";
import { openAttachment } from "../workbench/openFile.ts";
import { touchMapLru } from "../../stores/boundedCache.ts";
import { formatFileSize as sizeText } from "../../stores/filePresentation.ts";
import { deviceCache } from "../../stores/host.ts";
import { registerManagedCache } from "../../stores/memoryGovernor.ts";
// Images in a conversation: thumbnails, and the preview a
// thumbnail opens, the picture on a dark backdrop with its name under it, its size behind an info button, and the
// other images of the same message a step away.
import { uiFont, uiText } from "../../platform/fonts.ts";
import { dismissOnNewModal, ModalMark } from "../../platform/modals.ts";
import {
  type Signal,
  batch,
  cleanup,
  computed,
  effect,
  Image,
  keymap,
  signal,
  Text,
  untracked,
  View,
  windowSize,
} from "nsh";
import { Button as BaseButton, Dialog, Popover } from "nsh/base";
import {
  type ContentTarget,
  type ResourceRef,
  assetIdentityOf,
  resourceName,
  resourceVersion,
} from "@suco/protocol/client";
import {
  PressSurface,
  RADIUS,
  ToastHost,
  Icon,
  type IconName,
  POPUP_ENDING,
  POPUP_MOTION,
  POPUP_STARTING,
  popupOriginFor,
  SHARED_IMAGE_TRANSITION,
  SURFACE,
  TooltipText,
} from "../../components/index.ts";
import { ResourceActionMenu } from "../resources/ResourceActionMenu.tsx";
import {
  canKeepImage,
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

/** An image to preview: an attachment the Host keeps, or one a reply shows from a URL of its own. */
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
  | { src: string; name: string };

/** Whether an attachment shows as an image: one the models take as an image, or one too large for them. */
export const showsAsImage = (attachment: ResourceRef) => isSupportedImageMime(attachment.mime);

const keyOf = (image: PreviewImage) =>
  "attachment" in image ? imageAssetKey(image.attachment, image.filePath) : image.src;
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

/**
 * Acquires a readable image URL for a thumbnail or preview.
 * - When `thumbnail` is provided (inline thumbnails, never full preview), synchronously reuses a bounded,
 *   authorized Blob URL from `thumbnails.ts` across ticket expirations and warms misses in the background
 *   after native load succeeds.
 * - Full previews (`thumbnail` omitted) always authorize original pixels independently via `recentGrants`
 *   (unexpired margin) or a fresh `contentGrant`.
 */
function imageSource(current: () => PreviewImage | null, thumbnail?: () => ThumbnailSourceTarget) {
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
    const request: ImageRequest = {
      asset,
      version: resourceVersion(ref),
      endpoint,
      attempt,
      live: image.live,
      filePath: image.filePath,
    };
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
  return {
    url,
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
export const previewable = (url: string) => /^http:\/\/127\.0\.0\.1(:\d+)?\//.test(url);
/** Whether a link leads to an image (a reply's linked picture). */
export const isImageUrl = (url: string) => /^[a-z]+:\/\/[^?#]+\.(png|jpe?g|gif|webp)([?#]|$)/i.test(url);

/** The pressed thumbnail keeps its measurement even after the global size cache has been trimmed. */
export interface PreviewOrigin {
  key: string;
  size: Size;
  /** Unlinks the thumbnail marker once the dialog has received its real window size. */
  takeFlight: () => string | null;
}

const preview = signal<{
  images: readonly PreviewImage[];
  index: number;
  origin: PreviewOrigin | null;
} | null>(null);

/** Opens the preview on `images[index]`, the others a step away. */
export function openPreview(images: readonly PreviewImage[], index: number, origin?: PreviewOrigin): void {
  if (images.length === 0) return;
  const clamped = Math.min(Math.max(index, 0), images.length - 1);
  preview.set({ images, index: clamped, origin: origin?.key === keyOf(images[clamped]!) ? origin : null });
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
function retry(image: PreviewImage, failedUrl: string | null) {
  failures.set(clearImageFailure(failures(), failedUrl));
  if ("attachment" in image) {
    const asset = imageAssetKey(image.attachment, image.filePath);
    invalidateThumbnailAsset(asset);
    bumpAttempt(asset);
  }
}

export { sizeText };

let nextThumbFlight = 0;
const newFlightKey = () => `suco-image-thumb-${++nextThumbFlight}`;

/**
 * An image thumbnail or inline reply image that opens the preview:
 * - `square`: a fixed `height × height` tile with `cover`.
 * - `full`: fits natural pixels proportionally inside `(460, height)` without upscaling or gray letterbox bars.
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
  full?: boolean;
  live?: ContentTarget["live"];
  filePath?: string;
  mime?: string;
  threadId?: string;
  square?: boolean;
  dim?: boolean;
  label: string;
  onPress: (origin?: PreviewOrigin) => void;
  onPin?: () => void;
}) {
  const valid = deviceCache.capture();
  const key = () => (props.attachment ? imageAssetKey(props.attachment, props.filePath) : (props.localUrl ?? null));
  const source = (): PreviewImage | null => {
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
              square: props.square,
            }),
          })
        : null,
      threadId: props.threadId,
    };
  };
  const { url, thumbnailNaturalSize, failure, onImageError, onImageLoaded, mountImage } = imageSource(
    source,
    thumbnailTarget,
  );
  const clipboard = imageCopy(key, () => source() ?? undefined, "toast");
  // Unique one-shot marker key for this mounted thumbnail instance: when the preview Dialog finishes receiving the
  // window's real size, `takeFlight` rotates the marker in the same commit as assigning the preview image's
  // `sharedElement` key, keeping the thumbnail Image mounted while preventing any reverse pairing on close or page.
  const markerKey = signal(newFlightKey());
  // Keep this mounted image's measured natural dimensions locally so global LRU trimming of `sizes` never collapses
  // an already-loaded thumbnail; `sizes` serves only as initial warm-up for newly mounted instances.
  const localSize = signal<{ key: string; size: Size } | null>(null);
  let lastLoaded: { src: string; size: Size } | null = null;
  let mounted = true;
  cleanup(() => {
    mounted = false;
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
  const box = () =>
    props.width !== undefined
      ? { width: props.width, height: props.height, fit: "contain" as const }
      : props.full
        ? inlineImageSize(natural(), { maxHeight: props.height })
        : thumbImageSize(natural(), props.height, { square: props.square });
  const showBg = () => !props.full || natural() === null || failure() !== null;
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
    let taken = false;
    const takeFlight = () => {
      if (taken || !mounted || url() !== src) return null;
      taken = true;
      const flightKey = markerKey();
      markerKey.set(newFlightKey());
      return flightKey;
    };
    props.onPress({ key: k, size, takeFlight });
  };
  return (
    <View
      class={props.full ? "self-start" : undefined}
      style={{ width: box().width, height: box().height, userSelect: "none" }}
      // A selectable TextView can consume Shift+press for selection. The mouse
      // release still reaches the embedded view; leave keyboard activation onPress.
      onMouseUp={
        props.full && props.onPin
          ? (e) => {
              if (e.button === "left" && e.modifiers.shift) props.onPin?.();
            }
          : undefined
      }
      tooltip={failure() === null ? undefined : <TooltipText text={failureText(failure()!)} />}
      onContextMenu={(e) => {
        const attachment = props.attachment;
        if (!attachment) return;
        const target = { ref: attachment, surface: "tool_image" as const, live: props.live };
        const actions = props.onPin
          ? [
              { label: t("images.pinToRight"), onSelect: () => props.onPin?.() },
              ...actionsFor(target).map((action) => ({
                label: action.label,
                disabled: !action.enabled,
                onSelect: () => void executeResourceAction(target, action.id),
              })),
            ]
          : [];
        void DesktopMenu.popup([clipboard.menuItem(), ...actions], e.pagePosition);
      }}
    >
      <PressSurface
        accessibilityLabel={props.label}
        onPress={(e) => {
          if (!e.modifiers.shift || !props.onPin) press();
          else if (!props.full || !e.clickCount) props.onPin();
        }}
        class={`h-full w-full items-center justify-center overflow-hidden border ${failure() !== null && props.full ? "border-border bg-secondary/40" : `border-foreground/10 ${props.width !== undefined ? "bg-secondary hover:bg-secondary" : showBg() ? "bg-secondary" : "hover:bg-transparent"}`} ${props.square ? RADIUS.lg : SURFACE.card}`}
      >
        <If
          when={failure() === null ? url() : null}
          else={
            <If when={failure() !== null}>
              <If when={props.full} else={<FailedMark />}>
                <View class="max-w-full items-center justify-center gap-1.5 px-4 py-3">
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
            return (
              <Image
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
                  const b = box();
                  const nat = natural();
                  const keepNatural = props.full && nat !== null && nat.width < b.width && nat.height < b.height;
                  return {
                    width: keepNatural ? nat.width : "100%",
                    height: keepNatural ? nat.height : "100%",
                    objectFit: keepNatural ? "contain" : b.fit,
                    opacity: props.dim ? 0.6 : 1,
                  };
                })()}
              />
            );
          }}
        </If>
        <Each of={[markerKey()]} key={(k) => k}>
          {(k) => (
            <View
              sharedElement={k()}
              importantForAccessibility="no"
              class="absolute inset-0"
              style={{ pointerEvents: "none" }}
            />
          )}
        </Each>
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

const closePreview = () => preview.set(null);

/** The preview, over the whole window while an image is open (`openPreview`). */
export function ImagePreview() {
  return (
    <If when={preview()}>
      {(open) => {
        const dialogOpened = signal(false);
        return (
          <>
            <ModalMark onClose={closePreview} />
            <Dialog
              accessibilityLabel={t("images.previewTitle")}
              animation="fade"
              onOpen={() => dialogOpened.set(true)}
              onCancel={closePreview}
              onOpenChange={({ open: stays }) => {
                if (!stays) closePreview();
              }}
              backdropStyle={{ backgroundColor: "rgba(12, 12, 12, 0.7)" }}
              class={`h-full w-full ${uiFont()}`}
            >
              <PreviewBody
                images={open().images}
                index={open().index}
                origin={open().origin}
                dialogOpened={dialogOpened()}
              />
              <ToastHost />
            </Dialog>
          </>
        );
      }}
    </If>
  );
}

function PreviewBody(props: {
  images: readonly PreviewImage[];
  index: number;
  origin: PreviewOrigin | null;
  dialogOpened: boolean;
}) {
  const current = () => props.images[props.index]!;
  const { url, failure, onImageError, mountImage } = imageSource(current);
  const key = () => keyOf(current());
  const clipboard = imageCopy(() => props.index + ":" + key(), current, "button");
  const origin = props.origin;
  const localSizes = signal<ReadonlyMap<string, Size>>(new Map(origin ? [[origin.key, origin.size]] : []));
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
  const many = () => props.images.length > 1;
  const flightKey = signal<string | null>(null);
  const settled = signal(false);
  let lastLayout: Size | null = null;
  const measuredRoom = signal<Size | null>(null);
  const reveal = (measured?: Size) => {
    batch(() => {
      if (measured) measuredRoom.set(measured);
      if (!settled()) {
        settled.set(true);
        const nextKey = props.origin?.takeFlight() ?? null;
        if (nextKey) flightKey.set(nextKey);
      }
    });
  };
  const go = (step: number) => {
    const next = props.index + step;
    if (next >= 0 && next < props.images.length) {
      batch(() => {
        flightKey.set(null);
        preview.set({ images: props.images, index: next, origin: null });
      });
    }
  };
  const managedImage = () => {
    const image = current();
    return "attachment" in image && !image.localUrl && !image.remove ? image : null;
  };
  const removable = () => {
    const image = current();
    return "attachment" in image ? (image.remove ?? null) : null;
  };
  const remove = () => {
    removable()?.();
    const rest = props.images.filter((_, i) => i !== props.index);
    if (rest.length === 0) closePreview();
    else {
      batch(() => {
        flightKey.set(null);
        preview.set({ images: rest, index: Math.min(props.index, rest.length - 1), origin: null });
      });
    }
  };
  const infoOpen = signal(false);
  let infoClosedAt = 0;
  const setInfoOpen = (open: boolean) => {
    if (!open && untracked(infoOpen)) infoClosedAt = Date.now();
    infoOpen.set(open);
  };
  const pressBackdrop = () => {
    // The popover can close before the same click reaches the backdrop. Only dismiss one layer per click.
    if (infoOpen()) setInfoOpen(false);
    else if (Date.now() - infoClosedAt >= 200) closePreview();
  };
  dismissOnNewModal(infoOpen, () => setInfoOpen(false));
  const infoOrigin = popupOriginFor("top", "start", infoOpen);
  // The window's own Escape (the composer stops a turn with it) must not get past the preview: it closes the info
  // first, then the preview.
  const escape = () => (infoOpen() ? setInfoOpen(false) : closePreview());
  cleanup(keymap.bind("mod+c", clipboard.copy, { when: "always", overFocused: true }));
  cleanup(keymap.bind({ escape, left: () => go(-1), right: () => go(1) }, { when: "always" }));
  /** The room the picture has: estimated synchronously from `windowSize()` on frame 1 so the image starts decoding at
   * its real size bucket, then locked to the real `onLayout` bounds once macOS attaches the Dialog to its `<Window>`. */
  const room = () => measuredRoom() ?? estimatedPreviewRoom(windowSize());
  const drawn = () => previewDrawnSize(room(), naturalOf(key()));
  // Fallback in case the window resized mid-open so `onLayout` never matched `estimatedPreviewRoom(windowSize())`:
  // once Dialog reports `onOpen`, reveal using the latest measured layout so the preview never stays hidden.
  effect(() => {
    if (props.dialogOpened && !untracked(settled)) untracked(() => reveal(lastLayout ?? undefined));
  });
  /** What the info button shows: the image's size in pixels once loaded, and in bytes for an attachment. */
  const info = () => {
    const size = naturalOf(key());
    const image = current();
    return [
      size ? `${size.width} × ${size.height}` : null,
      "attachment" in image ? sizeText(image.attachment.size) : null,
    ].filter((line) => line !== null);
  };
  return (
    <View class="relative h-full w-full">
      {/* Clicking any empty dark backdrop area around the picture and controls closes the preview (or closes the
          info popover first if open). */}
      <View class="absolute inset-0" focusable={false} accessibilityElementsHidden onPress={pressBackdrop} />
      {/* The window's controls stay over the preview at its top left: only the actions, at the right. */}
      <View
        class="min-h-[52px] flex-row items-center justify-end gap-3 pr-3 pt-2.5"
        style={{ pointerEvents: "box-none" }}
      >
        <PreviewButton
          icon={clipboard.icon()}
          label={t("images.copyShortcut")}
          disabled={clipboard.disabled()}
          onPress={clipboard.copy}
        />
        <If when={managedImage()?.threadId}>
          <BaseButton
            accessibilityLabel={t("images.pinToRight")}
            class={`h-8 flex-row items-center gap-1 ${RADIUS.lg} px-2 hover:bg-white/15`}
            onPress={() => {
              const image = managedImage();
              if (image?.threadId && openAttachment(image.threadId, image.attachment, true, image.tool)) closePreview();
            }}
          >
            <Icon name="pin" size={16} class="text-white" />
            <Text class="text-sm text-white">{t("images.pinToRight")}</Text>
          </BaseButton>
        </If>
        <If when={removable()}>
          <PreviewButton icon="trash" label={t("images.removeThisImage")} onPress={remove} />
        </If>
        <PreviewButton icon="close" label={t("images.closePreview")} onPress={closePreview} />
      </View>
      <View class="flex-1 flex-row items-center pt-3" style={{ pointerEvents: "box-none" }}>
        <View class="w-[60px] items-center" style={{ pointerEvents: "box-none" }}>
          <If when={many()}>
            <PreviewButton
              icon="chevronLeft"
              label={t("images.previousImage")}
              disabled={props.index === 0}
              onPress={() => go(-1)}
            />
          </If>
        </View>
        <View
          class="h-full flex-1 items-center justify-center"
          style={{ pointerEvents: "box-none" }}
          onLayout={({ bounds }) => {
            const next = { width: bounds.size.width, height: bounds.size.height };
            lastLayout = next;
            if (settled()) {
              const prev = measuredRoom();
              if (prev?.width === next.width && prev?.height === next.height) return;
              measuredRoom.set(next);
              return;
            }
            // Wait until the Dialog has been sized to the real <Window> (filtering out NSH 0.9's initial 390×844
            // root-viewport pass) so the shared-element open is not immediately cancelled by the modal-resize batch.
            if (matchesPreviewRoom(next, windowSize())) reveal(next);
          }}
        >
          <If
            when={failure() === null ? null : failureText(failure()!)}
            else={
              <PreviewPicture
                src={url()}
                image={current()}
                drawn={drawn()}
                room={room()}
                onBackdropPress={pressBackdrop}
                onContextMenu={(e) => void DesktopMenu.popup([clipboard.menuItem()], e.pagePosition)}
                flightKey={flightKey()}
                settled={settled()}
                onMeasured={recordLocalSize}
                mountImage={mountImage}
                onImageError={onImageError}
              />
            }
          >
            {(error) => (
              <View class="items-center gap-3" onPress={() => {}}>
                <Text class={`${uiText("sm")} text-white/80`}>{error()}</Text>
                <BaseButton
                  accessibilityLabel={t("common.retry")}
                  onPress={() => retry(current(), url())}
                  class={`${RADIUS.lg} border border-white/30 px-3 py-1.5 hover:bg-white/15`}
                >
                  <Text class={`${uiText("sm")} text-white`}>{t("common.retry")}</Text>
                </BaseButton>
              </View>
            )}
          </If>
        </View>
        <View class="w-[60px] items-center" style={{ pointerEvents: "box-none" }}>
          <If when={many()}>
            <PreviewButton
              icon="chevronRight"
              label={t("images.nextImage")}
              disabled={props.index === props.images.length - 1}
              onPress={() => go(1)}
            />
          </If>
        </View>
      </View>
      <View class="min-h-[60px] flex-row items-center pb-3" style={{ pointerEvents: "box-none" }}>
        <View class="w-[60px] items-center" style={{ pointerEvents: "box-none" }}>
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
        <View class="flex-1 flex-row items-center justify-center" style={{ pointerEvents: "box-none" }}>
          <View class="max-w-full flex-row items-center gap-2 px-2 py-1" onPress={() => {}}>
            <Text class={`line-clamp-1 shrink ${uiText(13, 500)} text-white/90`}>{nameOf(current())}</Text>
            <If when={many()}>
              <Text class={`${uiText(13)} text-white/50`}>{`${props.index + 1} / ${props.images.length}`}</Text>
            </If>
          </View>
        </View>
        <View class="w-[60px] items-center" style={{ pointerEvents: "box-none" }}>
          <Each of={managedImage() ? [managedImage()!] : []} key={keyOf}>
            {(image) => (
              <ResourceActionMenu
                resource={image().attachment}
                live={image().live}
                surface={image().tool ? "tool_image" : "image_preview"}
              />
            )}
          </Each>
        </View>
      </View>
    </View>
  );
}

/** The picture, at its own shape; shows "loading" only if still decoding past `LOADING_HINT_DELAY_MS`. */
function PreviewPicture(props: {
  src: string | null;
  image: PreviewImage;
  drawn: PreviewDrawn | null;
  room: Size | null;
  onBackdropPress: () => void;
  onContextMenu: (e: import("nsh").ContextMenuEvent) => void;
  flightKey: string | null;
  settled: boolean;
  onMeasured: (key: string, size: Size) => void;
  mountImage: () => (src: string) => boolean;
  onImageError: (url: string, message: string) => void;
}) {
  const valid = deviceCache.capture();
  const key = () => keyOf(props.image);
  const sharedKey = () => (props.drawn && props.flightKey ? props.flightKey : undefined);
  const shownSrc = signal<string | null>(null);
  const loaded = () => props.src !== null && shownSrc() === props.src;
  const waiting = computed(() => props.settled && (!loaded() || !props.drawn));
  const showLoading = signal(false);
  effect(() => {
    key();
    if (!waiting()) {
      showLoading.set(false);
      return;
    }
    showLoading.set(false);
    const timer = setTimeout(() => showLoading.set(true), LOADING_HINT_DELAY_MS);
    cleanup(() => clearTimeout(timer));
  });
  return (
    <Each of={[props.src]} key={(src) => src}>
      {(src) => {
        const currentSrc = untracked(src);
        cleanup(() => {
          if (currentSrc !== null && untracked(shownSrc) === currentSrc) shownSrc.set(null);
        });
        const zoom = signal(FIT_ZOOM);
        const animate = signal(false);
        const dragging = signal(false);
        const view = computed(() =>
          props.drawn && props.room ? constrainPreviewZoom(zoom(), props.drawn, props.room) : FIT_ZOOM,
        );
        const magnify = (factor: number, pointer: { x: number; y: number }) => {
          if (!loaded() || !props.drawn || !props.room || factor === 1) return;
          animate.set(false);
          zoom.set(zoomPreviewAt(view(), view().scale * factor, pointer, props.drawn, props.room));
        };
        let start = { x: 0, y: 0 };
        let moved = false;
        return (
          <View
            class="h-full w-full items-center justify-center overflow-hidden"
            style={{ pointerEvents: "box-none" }}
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
              class={`shrink-0 items-center justify-center ${animate() ? "transition-transform duration-150 ease-out-strong motion-reduce:transition-none" : ""}`}
              style={{
                translate: [view().x, view().y],
                scale: view().scale,
                cursor: dragging() ? "grabbing" : view().scale > 1 ? "zoom-out" : "zoom-in",
              }}
              onTouchStart={({ pageX, pageY }) => {
                start = { x: pageX - view().x, y: pageY - view().y };
                moved = false;
              }}
              onTouchMove={({ pageX, pageY }) => {
                if (!props.drawn || !props.room || view().scale <= 1) return;
                const x = pageX - start.x;
                const y = pageY - start.y;
                if (!moved && Math.hypot(x - view().x, y - view().y) < 4) return;
                moved = true;
                dragging.set(true);
                animate.set(false);
                zoom.set(constrainPreviewZoom({ scale: view().scale, x, y }, props.drawn, props.room));
              }}
              onTouchEnd={() => dragging.set(false)}
              onTouchCancel={() => dragging.set(false)}
              onPress={({ position, clickCount }) => {
                if (!loaded() || !props.drawn || !props.room || (clickCount && moved)) return;
                animate.set(true);
                if (view().scale > 1) {
                  zoom.set(FIT_ZOOM);
                  return;
                }
                // A press is local to the untransformed image. At or below fit it is centered.
                const pointer = {
                  x: props.room.width / 2 + (clickCount ? position.x - props.drawn.width / 2 : 0) * view().scale,
                  y: props.room.height / 2 + (clickCount ? position.y - props.drawn.height / 2 : 0) * view().scale,
                };
                zoom.set(zoomPreviewAt(view(), 2, pointer, props.drawn, props.room));
              }}
            >
              <If when={src()}>
                {(url) => (
                  <If when={props.drawn}>
                    {(drawn) => {
                      const markLoaded = props.mountImage();
                      return (
                        <Image
                          src={url()}
                          fadeDuration={0}
                          sharedElement={sharedKey()}
                          sharedTransition={sharedKey() ? SHARED_IMAGE_TRANSITION : undefined}
                          accessible={false}
                          onLoad={({ size }) => {
                            if (!valid() || !markLoaded(url())) return;
                            const k = untracked(key);
                            props.onMeasured(k, size);
                            rememberSize(k, size);
                            shownSrc.set(url());
                          }}
                          onError={({ message }) => {
                            if (valid()) props.onImageError(url(), message);
                          }}
                          style={{
                            width: drawn().width,
                            height: drawn().height,
                            opacity: props.settled ? 1 : 0,
                            objectFit: drawn().fit,
                          }}
                        />
                      );
                    }}
                  </If>
                )}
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
    batch(() => {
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
