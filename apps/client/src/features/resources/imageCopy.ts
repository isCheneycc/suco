import { ATTACHMENT_MAX_BYTES, type ContentTarget, type ResourceRef } from "@suco/protocol/client";
import { cleanup, computed, effect, signal, untracked } from "nsh";
import { ImageClipboard } from "suco-native";
import { t } from "../../platform/i18n.ts";
import { contentVisible } from "../../platform/visibility.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { deviceCache } from "../../stores/host.ts";
import { dismissToast, showToast } from "../../stores/toast.ts";

type Source =
  | { attachment: ResourceRef; live?: ContentTarget["live"]; filePath?: string; localUrl?: string }
  | { src: string }
  | Blob;

function checkSize(bytes: number) {
  if (bytes > ATTACHMENT_MAX_BYTES)
    throw new Error(t("images.copyTooLarge", { maxMb: ATTACHMENT_MAX_BYTES / 1048576 }));
}

type Endpoint = ReturnType<typeof connection.contentEndpoint> | undefined;

async function original(source: Source, endpoint: Endpoint, abort: AbortSignal): Promise<Blob> {
  if (source instanceof Blob) return source;
  let url = "src" in source ? source.src : source.localUrl;
  if (!url && "attachment" in source) {
    // A displayed thumbnail may outlive its read ticket. Authorize the actual copy independently.
    if (!endpoint) {
      throw new Error(
        connection.capabilities()?.actions.readImages === false
          ? t("images.noReadPermission")
          : t("resources.disabledOffline"),
      );
    }
    const grant = await connection.contentGrant(source.attachment, endpoint, "image", source.live, source.filePath);
    abort.throwIfAborted();
    if (endpoint !== connection.contentEndpoint()) throw new Error(t("resources.disabledOffline"));
    url = grant.url;
  }
  if (!url) throw new Error(t("images.loadFailed"));
  try {
    const response = await fetch(url, { signal: abort });
    if (!response.ok) throw new Error("HTTP " + response.status);
    checkSize(Number(response.headers.get("content-length")));
    return await response.blob();
  } catch (error) {
    // The URL contains a read ticket. Keep the reason, never display the credential.
    throw new Error(
      describeFailure(error)
        .replaceAll(url, "")
        .replace(/ticket=[^&\s"']+/g, "ticket=…")
        .trim() || t("images.loadFailed"),
      { cause: error },
    );
  }
}

// There is one system clipboard, even across separate preview surfaces.
let cancelCurrent: (() => void) | undefined;
deviceCache.onClear(() => cancelCurrent?.());

export function imageCopy(
  identity: () => string | null,
  source: () => Source | undefined,
  feedback: "button" | "toast",
) {
  const visible = contentVisible();
  const key = computed(() => (visible() ? identity() : null));
  // Every authorized connection gets a distinct object, even when it reuses the same port.
  // A local Blob or a direct preview link has no Host read ticket to invalidate.
  const endpoint = computed(() => {
    const image = source();
    return image && "attachment" in image && !image.localUrl ? connection.contentEndpoint() : undefined;
  });
  const state = signal<"idle" | "pending" | "copied">("idle");
  let active: { controller: AbortController; generation?: number } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let notice: number | undefined;
  let mounted = true;

  function reset() {
    if (active) {
      if (active.generation !== undefined) ImageClipboard.cancel(active.generation);
      active.controller.abort();
      active = undefined;
    }
    if (timer !== undefined) clearTimeout(timer);
    if (notice !== undefined) dismissToast(notice);
    notice = undefined;
    if (cancelCurrent === reset) cancelCurrent = undefined;
    state.set("idle");
  }
  cleanup(() => {
    mounted = false;
    reset();
  });
  effect(() => {
    key();
    endpoint();
    cleanup(reset);
  });

  async function copy() {
    const target = untracked(key);
    if (!mounted || target === null || active) return;
    const image = untracked(source);
    if (!image) return;
    const session = untracked(endpoint);
    cancelCurrent?.();
    cancelCurrent = reset;
    const request = new AbortController();
    active = { controller: request };
    const current = () =>
      active?.controller === request && untracked(key) === target && untracked(endpoint) === session;
    timer = setTimeout(() => {
      if (current()) state.set("pending");
    }, 180);
    try {
      const generation = ImageClipboard.begin();
      active.generation = generation;
      const blob = await original(image, session, request.signal);
      if (!current()) return;
      checkSize(blob.size);
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (!current()) return;
      const written = await ImageClipboard.write(bytes, generation);
      if (!current()) return;
      active = undefined;
      clearTimeout(timer);
      if (!written) return reset();
      state.set("copied");
      if (feedback === "toast") notice = showToast(t("images.copied"), { durationMs: 1500 });
      timer = setTimeout(reset, 1500);
    } catch (error) {
      if (!current()) return;
      if (active?.generation !== undefined) ImageClipboard.cancel(active.generation);
      active = undefined;
      clearTimeout(timer);
      state.set("idle");
      notice = showToast(t("images.copyFailed", { reason: describeFailure(error) }), {
        tone: "error",
        action: {
          label: t("common.retry"),
          run: () => {
            if (cancelCurrent === reset && untracked(key) === target) void copy();
          },
        },
      });
    }
  }

  return {
    copy: () => void copy(),
    disabled: () => key() === null || state() === "pending",
    icon: (): "copy" | "check" | "inProgress" =>
      state() === "copied" ? "check" : state() === "pending" ? "inProgress" : "copy",
    menuItem: () => {
      const target = untracked(key);
      return {
        label: t("images.copy"),
        disabled: target === null || !!active,
        onSelect: () => {
          if (target === untracked(key)) void copy();
        },
      };
    },
  };
}
