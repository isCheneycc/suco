import { deviceCache } from "../../stores/host.ts";
// Files going with the next message: picked, pasted (files, or text above 32 KiB) or dropped on
// the composer. Each is sent to the Host as soon as it is added; the message carries what the Host kept. They
// stay with the conversation's draft while the user looks elsewhere.
import { uiText } from "../../platform/fonts.ts";
import {
  Animated,
  AnimatedValue,
  cleanup,
  colorScheme,
  computed,
  effect,
  Picker,
  reduceMotion,
  signal,
  Text,
  View,
} from "nsh";
import { Button as BaseButton } from "nsh/base";
import {
  ATTACHMENT_FOLDER_REASON,
  ATTACHMENT_MAX_BYTES,
  type ResourceRef,
  resourceName,
  resourceKey,
  type UserInputRef,
  MESSAGE_MAX_ATTACHMENTS,
  PASTE_ATTACHMENT_BYTES,
} from "@suco/protocol/client";
import { sniffImageMime } from "@suco/shared";
import { openAttachment } from "../workbench/openFile.ts";
import { createSharedLoop, PressSurface, HOVER_REVEAL, Icon, IconButton, TooltipText } from "../../components/index.ts";
import { RequestError } from "../../services/connection.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { showToast } from "../../stores/toast.ts";
import { folderName, isFolderUrl } from "../projects/paths.ts";
import { ResourceActionMenu } from "../resources/ResourceActionMenu.tsx";
import { FILE_CATEGORY_TONE, fileCategory, fileIcon, resourceMetaPath } from "../../stores/filePresentation.ts";
import { ImageThumb, openPreview, showsAsImage, sizeText, type PreviewOrigin } from "./Images.tsx";
import { canPopStashAttachments } from "../../stores/composerStash.ts";
import {
  collectUnusedLocalUrls,
  isImageFileName,
  isPendingImage,
  pendingLocalUrl,
  type PendingAttachment,
} from "../../stores/pendingAttachments.ts";
import { t, tp } from "../../platform/i18n.ts";

export type { PendingAttachment } from "../../stores/pendingAttachments.ts";

/** By composer (thread id, or the home page's key). */
const pending = signal<ReadonlyMap<unknown, readonly PendingAttachment[]>>(new Map());
let nextLocalId = 0;

export const attachmentsOf = (key: unknown): readonly PendingAttachment[] => pending().get(key) ?? [];

export const hasUploadingAttachments = (key: unknown): boolean =>
  attachmentsOf(key).some((e) => e.status === "uploading");

const attachmentMutationListeners = new Set<(key: unknown) => void>();
/** Notifies listeners whenever a composer key's pending attachments change (add/remove/restore). */
export function onAttachmentMutation(listener: (key: unknown) => void): () => void {
  attachmentMutationListeners.add(listener);
  return () => attachmentMutationListeners.delete(listener);
}

function update(key: unknown, change: (list: readonly PendingAttachment[]) => readonly PendingAttachment[]) {
  const next = new Map(pending());
  const previous = next.get(key) ?? [];
  const list = change(previous);
  if (list.length > 0) next.set(key, list);
  else next.delete(key);
  revokeUnusedUrls(previous, next.values());
  pending.set(next);
  if (list !== previous) {
    for (const listener of attachmentMutationListeners) listener(key);
  }
}

/** By composer: room kept for resources on their way to it (`reserveAttachments`). */
const reserved = new Map<unknown, number>();
const roomTaken = (key: unknown) => attachmentsOf(key).length + (reserved.get(key) ?? 0);

/** Number of attachment slots currently occupied or reserved for `key`. */
export const attachmentSlotCount = (key: unknown): number => roomTaken(key);

/**
 * Keeps room in the composer for `count` resources on their way to it (a queued message taken back to edit), so
 * none added meanwhile takes it; `null`, with the reason shown, when there is none. Release it once they are in, or
 * are not coming.
 */
export function reserveAttachments(key: unknown, count: number): (() => void) | null {
  if (roomTaken(key) + count > MESSAGE_MAX_ATTACHMENTS) {
    showToast(t("attachments.maxCount", { count: MESSAGE_MAX_ATTACHMENTS }), { tone: "error" });
    return null;
  }
  const current = deviceCache.capture();
  reserved.set(key, (reserved.get(key) ?? 0) + count);
  let released = false;
  return () => {
    if (!current() || released) return;
    released = true;
    const left = (reserved.get(key) ?? 0) - count;
    if (left > 0) reserved.set(key, left);
    else reserved.delete(key);
  };
}

/** Adds an attachment that becomes ready once `keep` resolves with what the Host kept. */
function add(key: unknown, name: string, keep: () => Promise<UserInputRef>, bytes?: Uint8Array): void {
  if (roomTaken(key) >= MESSAGE_MAX_ATTACHMENTS) {
    showToast(t("attachments.maxCount", { count: MESSAGE_MAX_ATTACHMENTS }), { tone: "error" });
    return;
  }
  const currentDevice = deviceCache.capture();
  const detectedMime = bytes ? sniffImageMime(bytes) : undefined;
  const isImage = bytes ? detectedMime !== undefined : isImageFileName(name);
  const initialLocalUrl =
    bytes && detectedMime ? URL.createObjectURL(new Blob([bytes], { type: detectedMime })) : undefined;
  const localId = ++nextLocalId;
  update(key, (list) => [
    ...list,
    { localId, name, status: "uploading", isImage, ...(initialLocalUrl ? { localUrl: initialLocalUrl } : {}) },
  ]);
  // By its own id, wherever it is now: the home page's resources move to the new conversation meanwhile. `null`
  // takes it away.
  const settle = (entry: PendingAttachment | null) => {
    const next = new Map(pending());
    const replaced: PendingAttachment[] = [];
    for (const [owner, list] of next) {
      if (!list.some((e) => e.localId === localId)) continue;
      for (const e of list) if (e.localId === localId) replaced.push(e);
      const kept = list.flatMap((e) => (e.localId !== localId ? [e] : entry ? [entry] : []));
      if (kept.length > 0) next.set(owner, kept);
      else next.delete(owner);
    }
    if (replaced.length === 0) return;
    revokeUnusedUrls(replaced, next.values());
    pending.set(next);
  };
  keep().then(
    (attachment) => {
      if (!currentDevice() || ![...pending().values()].some((list) => list.some((e) => e.localId === localId))) return;
      const localUrl = showsAsImage(attachment) ? initialLocalUrl : undefined;
      settle({
        localId,
        name: attachment.name,
        status: "ready",
        attachment,
        ...(localUrl ? { localUrl } : {}),
      });
    },
    (error: unknown) => {
      if (!currentDevice()) return;
      // A folder whose URL did not say so (no trailing `/`, a link to one, an app bundle): the Host told.
      if (error instanceof RequestError && error.reason === ATTACHMENT_FOLDER_REASON) {
        settle(null);
        return folderRefused(name);
      }
      settle({ localId, name, status: "failed", error });
    },
  );
}

function folderRefused(name: string): void {
  showToast(t("attachments.folderRefused", { name }), { tone: "error" });
}

export function addBytes(key: unknown, name: string, mime: string, bytes: Uint8Array): void {
  if (bytes.byteLength > ATTACHMENT_MAX_BYTES) return tooLarge(name);
  add(key, name, () => connection.upload(name, mime, bytes), bytes);
}

/** A local file (dropped, or pasted from the file manager): the Host keeps a copy. */
export function addLocalFile(key: unknown, uri: string): void {
  const path = pathOfFileUrl(uri);
  if (!path) return;
  // A folder goes with no message: it is added as a project instead. The file manager marks most.
  if (isFolderUrl(uri)) return folderRefused(folderName(path));
  add(key, path.slice(path.lastIndexOf("/") + 1), () => connection.request("resources.import", { path }));
}

function toReadyPendingAttachments(resources: readonly ResourceRef[]): PendingAttachment[] {
  return resources.map((attachment) => ({
    localId: ++nextLocalId,
    name: resourceName(attachment),
    status: "ready",
    attachment,
  }));
}

/** Attachments the Host keeps already (a queued message taken back to edit), before the composer's own. */
export function restoreAttachments(key: unknown, resources: readonly ResourceRef[]): void {
  if (resources.length === 0) return;
  const room = MESSAGE_MAX_ATTACHMENTS - attachmentsOf(key).length;
  if (resources.length > room)
    showToast(t("attachments.maxCount", { count: MESSAGE_MAX_ATTACHMENTS }), { tone: "error" });
  const kept = toReadyPendingAttachments(resources.slice(0, Math.max(0, room)));
  update(key, (list) => [...kept, ...list]);
}

/** Appends all `resources` after the composer's own without truncation; returns `false` without partial adds if full. */
export function appendAttachmentsExact(key: unknown, resources: readonly ResourceRef[]): boolean {
  if (!canPopStashAttachments(roomTaken(key), resources.length)) return false;
  if (resources.length === 0) return true;
  const kept = toReadyPendingAttachments(resources);
  update(key, (list) => [...list, ...kept]);
  return true;
}

export function removeAttachment(key: unknown, localId: number): void {
  update(key, (list) => list.filter((e) => e.localId !== localId));
}

/** After a send was accepted: what it carried is gone from the composer. */
export function clearSentAttachments(key: unknown, sent: readonly ResourceRef[]): void {
  const ids = new Set(sent.map(resourceKey));
  update(key, (list) => list.filter((e) => e.status !== "ready" || !ids.has(resourceKey(e.attachment))));
}

/** Moves pending attachments from `from` to `to`, keeping existing target items and respecting the max count. */
export function moveAttachments(from: unknown, to: unknown): void {
  if (from === to) return;
  const list = attachmentsOf(from);
  if (list.length === 0) return;
  const next = new Map(pending());
  const current = next.get(to) ?? [];
  const room = Math.max(0, MESSAGE_MAX_ATTACHMENTS - current.length);
  if (list.length > room) {
    showToast(t("attachments.maxCount", { count: MESSAGE_MAX_ATTACHMENTS }), { tone: "error" });
  }
  const kept = list.slice(0, room);
  const dropped = list.slice(room);
  const merged = [...current, ...kept];
  next.delete(from);
  if (merged.length > 0) next.set(to, merged);
  else next.delete(to);
  revokeUnusedUrls(dropped, next.values());
  pending.set(next);
}

function revokeUnusedUrls(
  dropped: readonly PendingAttachment[],
  remaining: Iterable<readonly PendingAttachment[]>,
): void {
  for (const url of collectUnusedLocalUrls(dropped, remaining)) URL.revokeObjectURL(url);
}

/** Moves only the `sent` ready attachments from `from` to `to`, keeping any newer attachments added during send on `from`. */
export function moveSentAttachments(from: unknown, to: unknown, sent: readonly ResourceRef[]): void {
  if (from === to || sent.length === 0) return;
  const list = attachmentsOf(from);
  if (list.length === 0) return;
  const ids = new Set(sent.map(resourceKey));
  const moving: PendingAttachment[] = [];
  const staying: PendingAttachment[] = [];
  for (const entry of list) {
    if (entry.status === "ready" && ids.has(resourceKey(entry.attachment))) moving.push(entry);
    else staying.push(entry);
  }
  if (moving.length === 0) return;
  const next = new Map(pending());
  const current = next.get(to) ?? [];
  const room = Math.max(0, MESSAGE_MAX_ATTACHMENTS - current.length);
  if (moving.length > room) {
    showToast(t("attachments.maxCount", { count: MESSAGE_MAX_ATTACHMENTS }), { tone: "error" });
  }
  const kept = moving.slice(0, room);
  const dropped = moving.slice(room);
  const merged = [...current, ...kept];
  if (staying.length > 0) next.set(from, staying);
  else next.delete(from);
  if (merged.length > 0) next.set(to, merged);
  else next.delete(to);
  revokeUnusedUrls(dropped, next.values());
  pending.set(next);
}

/** Drops all pending attachments for `key` and revokes any object URLs no longer referenced elsewhere. */
export function clearAttachments(key: unknown): void {
  const current = attachmentsOf(key);
  if (current.length === 0) return;
  const next = new Map(pending());
  next.delete(key);
  revokeUnusedUrls(current, next.values());
  pending.set(next);
}

/** Atomically replaces `to`'s attachments with `from`'s (even if `from` is empty) without truncation (R1-6). */
export function replaceAttachments(from: unknown, to: unknown): void {
  if (from === to) return;
  const next = new Map(pending());
  const source = next.get(from) ?? [];
  const dropped = next.get(to) ?? [];
  next.delete(from);
  if (source.length > 0) next.set(to, source);
  else next.delete(to);
  revokeUnusedUrls(dropped, next.values());
  pending.set(next);
}

/** Appends `from`'s attachments to `to` without truncation (caller guarantees combined count <= limit). */
export function mergeAttachmentsExact(from: unknown, to: unknown): void {
  if (from === to) return;
  const next = new Map(pending());
  const source = next.get(from) ?? [];
  if (source.length === 0) return;
  const target = next.get(to) ?? [];
  next.delete(from);
  next.set(to, [...target, ...source]);
  pending.set(next);
}

/**
 * What a send carries, or why it must wait: an upload still running, or one that failed (removed by the user
 * first, rather than sent without it).
 */
export function readyAttachments(key: unknown): { resources: ResourceRef[] } | { problem: string } {
  const list = attachmentsOf(key);
  if (list.some((e) => e.status === "uploading")) return { problem: t("attachments.waitUploading") };
  if (list.some((e) => e.status === "failed")) return { problem: t("attachments.removeFailedFirst") };
  return { resources: list.flatMap((e) => (e.status === "ready" ? [e.attachment] : [])) };
}

/** Pasted text this long goes as a text file rather than into the message. */
export function pasteBecomesAttachment(text: string): boolean {
  return new TextEncoder().encode(text).byteLength > PASTE_ATTACHMENT_BYTES;
}

let pasteCount = 0;
export function addPastedText(key: unknown, text: string): void {
  addBytes(key, `pasted-${++pasteCount}.txt`, "text/plain", new TextEncoder().encode(text));
}

export async function pickAttachments(key: unknown): Promise<void> {
  let picked;
  try {
    picked = await Picker.pickFiles({ multiple: true, maxSize: ATTACHMENT_MAX_BYTES });
  } catch (error) {
    showToast(t("attachments.pickFailed", { error: describeFailure(error) }), { tone: "error" });
    return;
  }
  for (const file of picked) {
    if (file.status === "tooLarge" || !file.file) {
      tooLarge(file.name);
      continue;
    }
    const bytes = new Uint8Array(await file.file.arrayBuffer());
    addBytes(key, file.name, file.type, bytes);
  }
}

export function tooLarge(name: string): void {
  showToast(t("attachments.tooLarge", { name, maxMb: ATTACHMENT_MAX_BYTES / 1024 / 1024 }), { tone: "error" });
}

function pathOfFileUrl(uri: string): string | null {
  if (!uri.startsWith("file://")) return null;
  try {
    return decodeURIComponent(new URL(uri).pathname);
  } catch {
    return null;
  }
}

/** Delay before showing the uploading shimmer so fast local uploads (<180 ms) never flash. */
const UPLOAD_SHIMMER_DELAY_MS = 180;
const UPLOAD_SHIMMER_BAND = 96;
const UPLOAD_SHIMMER_OFFSET = 84;
const UPLOAD_SHIMMER_TRAVEL = 120;
const UPLOAD_SHIMMER_SWEEP_MS = 950;
const UPLOAD_SHIMMER_PAUSE_MS = 350;
// Wide 96×48 strip with zero-alpha outer margins (0–26% and 74–100%) so the 108deg diagonal sheen
// reaches exact 0 alpha well before the vertical edges of the moving box (no clipped vertical seam).
const uploadShimmerGradient = (peakAlpha: number) =>
  `linear-gradient(108deg, rgba(255, 255, 255, 0) 0%, rgba(255, 255, 255, 0) 26%, rgba(255, 255, 255, ${peakAlpha}) 50%, rgba(255, 255, 255, 0) 74%, rgba(255, 255, 255, 0) 100%)`;
const UPLOAD_SHIMMER_PREVIEW_GRADIENT = uploadShimmerGradient(0.5);
const UPLOAD_SHIMMER_DARK_SURFACE_GRADIENT = uploadShimmerGradient(0.2);
const UPLOAD_SHIMMER_LIGHT_SURFACE_GRADIENT = uploadShimmerGradient(0.82);

const uploadShimmerPhase = new AnimatedValue(0);

const useUploadShimmerPhase = createSharedLoop(() => {
  uploadShimmerPhase.set(0);
  const loop = Animated.loop(
    Animated.sequence([
      Animated.timing(uploadShimmerPhase, {
        toValue: 1,
        duration: UPLOAD_SHIMMER_SWEEP_MS,
        easing: "easeInOut",
        frameRate: 30,
      }),
      Animated.delay(UPLOAD_SHIMMER_PAUSE_MS),
    ]),
    { resetBeforeIteration: true },
  );
  void loop.start();
  return loop;
});

/** How many images the composer shows; the rest are one button that opens the preview at the next. */
const IMAGES_SHOWN = 6;

const canRenderThumb = (entry: PendingAttachment) =>
  entry.status === "ready" || (entry.status === "uploading" && entry.localUrl !== undefined);

/**
 * Delayed uploading indicator overlaid on a 48×48 composer image tile (both local-byte previews and
 * fallback tiles without local bytes). Stays hidden for `UPLOAD_SHIMMER_DELAY_MS` so fast loopback
 * uploads complete silently, then sweeps a synchronized shimmer (or shows a static icon under reduced motion).
 */
function UploadShimmerOverlay(props: { active: () => boolean; hasPreview: () => boolean }) {
  const shown = signal(false);
  effect(() => {
    if (!props.active()) {
      shown.set(false);
      return;
    }
    const timer = setTimeout(() => shown.set(true), UPLOAD_SHIMMER_DELAY_MS);
    cleanup(() => clearTimeout(timer));
  });
  const playing = useUploadShimmerPhase(shown);
  const sweepX = uploadShimmerPhase.mul(UPLOAD_SHIMMER_TRAVEL).sub(UPLOAD_SHIMMER_OFFSET);
  const bandGradient = () =>
    props.hasPreview()
      ? UPLOAD_SHIMMER_PREVIEW_GRADIENT
      : colorScheme() === "dark"
        ? UPLOAD_SHIMMER_DARK_SURFACE_GRADIENT
        : UPLOAD_SHIMMER_LIGHT_SURFACE_GRADIENT;
  return (
    <If when={shown()}>
      <View
        importantForAccessibility="no-hide-descendants"
        accessibilityElementsHidden
        style={{ pointerEvents: "none" }}
        class={`absolute inset-0 items-center justify-center overflow-hidden rounded-lg corner-squircle ${
          props.hasPreview() ? "bg-black/22" : "bg-black/[0.04] dark:bg-transparent"
        }`}
      >
        <If
          when={playing()}
          else={
            <If when={reduceMotion()}>
              <If when={props.hasPreview()} else={<Icon name="inProgress" size={14} class="text-muted-foreground" />}>
                <View class="h-5 w-5 items-center justify-center rounded-full bg-black/55">
                  <Icon name="inProgress" size={12} class="text-white" />
                </View>
              </If>
            </If>
          }
        >
          <View
            class="absolute inset-y-0 left-0"
            style={{
              width: UPLOAD_SHIMMER_BAND,
              backgroundImage: bandGradient(),
              transform: [{ translateX: sweepX }],
            }}
          />
        </If>
      </View>
    </If>
  );
}

/** The composer's images, above its text: each opens the preview, or is removed. */
export function ComposerImages(props: { composerKey: unknown }) {
  const images = () => attachmentsOf(props.composerKey).filter(isPendingImage);
  const more = () => images().length - IMAGES_SHOWN;
  /** The ones the preview pages through: those kept already, each removable from it. */
  const kept = () => images().flatMap((e) => (e.status === "ready" ? [e] : []));
  const open = (localId: number, origin?: PreviewOrigin) =>
    openPreview(
      kept().map((e) => ({
        attachment: e.attachment,
        localUrl: e.localUrl,
        remove: () => removeAttachment(props.composerKey, e.localId),
      })),
      kept().findIndex((e) => e.localId === localId),
      origin,
    );
  return (
    <If when={images().length > 0}>
      <View class="flex-row flex-wrap gap-2 px-1 pb-1.5 pt-1">
        <Each of={images().slice(0, IMAGES_SHOWN)} key={(e) => e.localId}>
          {(entry) => (
            <View
              class="group relative"
              tooltip={
                entry().status === "uploading" ? (
                  <TooltipText text={t("attachments.uploadingNamed", { name: entry().name })} />
                ) : undefined
              }
            >
              <If
                when={canRenderThumb(entry())}
                else={
                  <View
                    accessibilityLabel={t("attachments.uploadingNamed", { name: entry().name })}
                    class="h-12 w-12 rounded-lg corner-squircle border border-foreground/10 bg-secondary"
                  />
                }
              >
                <ImageThumb
                  attachment={(() => {
                    const e = entry();
                    return e.status === "ready" ? e.attachment : undefined;
                  })()}
                  localUrl={pendingLocalUrl(entry())}
                  height={48}
                  square
                  label={
                    entry().status === "ready"
                      ? t("attachments.previewNamed", { name: entry().name })
                      : t("attachments.uploadingNamed", { name: entry().name })
                  }
                  onPress={(origin) => {
                    const e = entry();
                    if (e.status === "ready") open(e.localId, origin);
                  }}
                />
              </If>
              <UploadShimmerOverlay
                active={() => entry().status === "uploading"}
                hasPreview={() => canRenderThumb(entry())}
              />
              <BaseButton
                accessibilityLabel={t("attachments.removeNamed", { name: entry().name })}
                tooltip={<TooltipText text={t("attachments.remove")} />}
                onPress={() => removeAttachment(props.composerKey, entry().localId)}
                class={`absolute -right-[5px] -top-[5px] h-4 w-4 items-center justify-center rounded-full bg-foreground opacity-0 group-hover:opacity-100 ${HOVER_REVEAL}`}
                focusVisibleStyle={{ opacity: 1 }}
              >
                <Icon name="close" size={12} class="text-background" />
              </BaseButton>
            </View>
          )}
        </Each>
        <If when={more() > 0}>
          <BaseButton
            accessibilityLabel={tp("attachments.moreImagesA11y.one", "attachments.moreImagesA11y.other", more())}
            onPress={() => {
              // The first of those not shown that is in already (one still on its way cannot show yet).
              const next = images()
                .slice(IMAGES_SHOWN)
                .find((e) => e.status === "ready");
              if (next) open(next.localId);
            }}
            class="group h-12 w-12 items-center justify-center rounded-lg corner-squircle bg-secondary"
          >
            <Text class={`${uiText(13)} text-muted-foreground group-hover:text-foreground`}>{`+${more()}`}</Text>
          </BaseButton>
        </If>
      </View>
    </If>
  );
}

// In NSH 0.9, max-width alone clips the text but leaves the chip sized for the unabridged name.
const attachmentNameClass = () => `line-clamp-1 min-w-0 shrink max-w-[220px] ${uiText("xs")} text-foreground`;

function AttachmentIcon(props: { source: PendingAttachment | ResourceRef }) {
  const appearance = computed(() => {
    const source = props.source;
    if ("status" in source && source.status !== "ready") {
      return {
        icon: fileIcon(source.name),
        color: source.status === "failed" ? "text-destructive" : "text-faint",
      } as const;
    }
    const ref = "status" in source ? source.attachment : source;
    const path = resourceMetaPath(ref);
    const category = fileCategory(path, ref.mime);
    return { icon: fileIcon(path, category), color: FILE_CATEGORY_TONE[category].text } as const;
  });
  return <Icon name={appearance().icon} size={12} class={appearance().color} />;
}

/** The resources above the composer's text that are not images, each with its state and a remove button. */
export function AttachmentBar(props: { composerKey: unknown }) {
  const list = () => attachmentsOf(props.composerKey).filter((e) => !isPendingImage(e));
  return (
    <If when={list().length > 0}>
      <View class="flex-row flex-wrap gap-1.5 px-1 pb-1">
        <Each of={list()} key={(e) => e.localId}>
          {(entry) => (
            <View
              class={`min-h-7 max-w-full min-w-0 flex-row items-center gap-1.5 rounded-md corner-squircle border pl-2 pr-1 ${
                entry().status === "failed" ? "border-destructive" : "border-border"
              }`}
              tooltip={(() => {
                const e = entry();
                return e.status === "failed" ? (
                  <TooltipText text={t("attachments.failedWithError", { error: describeFailure(e.error) })} />
                ) : undefined;
              })()}
            >
              <AttachmentIcon source={entry()} />
              <Text class={attachmentNameClass()}>{entry().name}</Text>
              <Text class={`${uiText("xs")} ${entry().status === "failed" ? "text-destructive" : "text-faint"}`}>
                {(() => {
                  const e = entry();
                  if (e.status === "uploading") return t("attachments.uploading");
                  if (e.status === "failed") return t("attachments.failed");
                  return sizeText(e.attachment.size);
                })()}
              </Text>
              <IconButton
                icon="close"
                size="2xs"
                label={t("attachments.removeNamed", { name: entry().name })}
                tooltip={t("attachments.remove")}
                onPress={() => removeAttachment(props.composerKey, entry().localId)}
              />
            </View>
          )}
        </Each>
      </View>
    </If>
  );
}

/** The files a sent message carries, under its text (its images show above it, `MessageImages`). */
export function SentAttachments(props: { threadId: string; resources: readonly ResourceRef[]; flat?: boolean }) {
  const files = () => props.resources.filter((a) => !showsAsImage(a));
  return (
    <If when={files().length > 0}>
      <View class="flex-row flex-wrap justify-end gap-1.5">
        <Each of={files()} key={resourceKey}>
          {(a) => (
            <View
              class={`min-h-7 flex-row items-center gap-1.5 ${props.flat ? "max-w-full" : "rounded-md corner-squircle border border-border pl-2 pr-1"}`}
            >
              <PressSurface
                accessibilityLabel={resourceName(a())}
                class="min-w-0 shrink flex-row items-center gap-1.5 rounded-md corner-squircle"
                onPress={(event) => openAttachment(props.threadId, a(), event.modifiers.shift)}
              >
                <AttachmentIcon source={a()} />
                <Text class={attachmentNameClass()}>{resourceName(a())}</Text>
                <Text class={`${uiText("xs")} text-faint`}>{sizeText(a().size)}</Text>
              </PressSurface>
              <ResourceActionMenu resource={a()} surface="message_file" />
            </View>
          )}
        </Each>
      </View>
    </If>
  );
}

deviceCache.onClear(() => {
  const all: PendingAttachment[] = [];
  for (const list of pending().values()) all.push(...list);
  revokeUnusedUrls(all, []);
  pending.set(new Map());
  reserved.clear();
});
