import { imageCopy } from "../resources/imageCopy.ts";
import { Menu as DesktopMenu } from "nsh/desktop";
import { modalOpen } from "../../platform/modals.ts";
import {
  cleanup,
  computed,
  effect,
  Image,
  keymap,
  type ViewRef,
  Scroll,
  type ScrollRef,
  signal,
  Text,
  untracked,
  View,
  WebView,
  type WebViewRef,
} from "nsh";
import {
  ATTACHMENT_MAX_BYTES,
  FILE_PREVIEW_BYTES,
  resourceName,
  type RpcParams,
  type RpcResult,
} from "@suco/protocol/client";
import { ErrorState, Hint, IconButton, PressSurface, TooltipText } from "../../components/index.ts";
import { activeLocale, t } from "../../platform/i18n.ts";
import { contentVisible } from "../../platform/visibility.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { deferredError } from "../../stores/errors.ts";
import { onOrchestrationEvent, onOrchestrationReset, orchestration } from "../../stores/host.ts";
import { showToast } from "../../stores/toast.ts";
import { pdfMessage } from "../../stores/pdfMessage.ts";
import { pinTab, saveFileMode, type Tab } from "../../stores/workbench.ts";
import {
  classifyTabPreviewContent,
  fileModeSegments,
  isArtifactTab,
  isHtmlArtifactResource,
  isRichTextPreviewKind,
} from "../../stores/surfaceSpecs.ts";
import {
  getSurfaceState,
  reportWorkbenchTabKind,
  saveImageZoomScale,
  savePdfReadingPosition,
  surfaceStateKey,
} from "../../stores/workbenchSurfaceState.ts";
import { ownerId as activeOwnerId, updateWorkbench } from "../../stores/workbenchState.ts";
import { readFailure } from "../changes/data.ts";
import { ResourceActionMenu } from "../resources/ResourceActionMenu.tsx";
import { QuoteCapsule, RichTextViewer, type Selection } from "./FileViewers.tsx";
import { LoadingHint } from "./LoadingHint.tsx";
import { revokeFile } from "./openFile.ts";
import { VersionMenu } from "./VersionMenu.tsx";
import { WorkbenchSegmentedControl, WorkbenchSubBar } from "./WorkbenchSubBar.tsx";

type Grant = NonNullable<RpcResult<"preview.openFile">>;
type Position = { page: number; total: number; zoom: number };
type Props = { tab: Tab; ownerId?: string; source: RpcParams<"preview.openFile">["source"]; standalone?: boolean };
const base = (grant: Grant) => grant.origin + "/p/" + grant.id + "/";
const headers = (grant: Grant) => ({ Authorization: "Bearer " + grant.nonce });

export function MediaViewer(props: Props) {
  const tab = props.tab;
  const threadId = tab.sourceThreadId;
  const owner = props.ownerId ?? untracked(activeOwnerId) ?? threadId;
  const resource = "key" in tab ? tab.key.resource : null;
  const version = computed(() => JSON.stringify(props.source));
  // Tracks the actual effective source resolved by `preview.openFile` (including refreshed workspace revisions).
  const resolvedSourceKey = signal<string>(untracked(version));
  const persistedKey = computed(() => surfaceStateKey(owner, tab.id, resolvedSourceKey()));
  const grant = signal<Grant | null>(null);
  const error = signal<ReturnType<typeof readFailure> | null>(null);
  const missing = signal(false);
  const currentRevision = signal<string | undefined>(undefined);
  const refresh = signal(0);
  const restarting = signal(false);
  const position = signal<Position | null>(getSurfaceState(untracked(persistedKey))?.pdf ?? null);
  effect(() => {
    resolvedSourceKey.set(version());
  });
  effect(() => {
    const key = persistedKey();
    position.set(getSurfaceState(key)?.pdf ?? null);
  });
  const pin = () => updateWorkbench((s) => pinTab(s, tab.id));
  let crashes = 0;
  const retry = () => refresh.set(untracked(refresh) + 1);
  // A resource may still be referenced elsewhere in this thread. Drop the
  // displayed grant before asking the Host to check the updated projection.
  if (props.source.kind === "resource") {
    cleanup(onOrchestrationReset(retry));
    cleanup(
      onOrchestrationEvent((event) => {
        if (
          (event.type === "queue.removed" || event.type === "thread.rolledBack") &&
          event.payload.threadId === threadId
        )
          retry();
      }),
    );
  }
  const fail = (reason: unknown, forbidden = false) => {
    const failure = readFailure(reason);
    error.set({ ...failure, forbidden: forbidden || failure.forbidden });
    grant.set(null);
    currentRevision.set(undefined);
  };
  effect(() => {
    const identity = connection.resourceSession()?.identity;
    const source = untracked(() => props.source);
    version();
    const refreshCount = refresh();
    grant.set(null);
    error.set(null);
    missing.set(false);
    currentRevision.set(undefined);
    if (!identity || connection.status().phase !== "ready") {
      fail(deferredError("resources.disabledOffline"));
      return;
    }
    let active = true;
    let issued: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    cleanup(() => {
      active = false;
      if (timer) clearTimeout(timer);
      if (issued) revokeFile(issued);
    });
    const stillValid = () => active && identity === connection.resourceSession()?.identity;
    const canStatWorkspace = () =>
      source.kind === "workspace" && untracked(orchestration).threads.get(threadId)?.workspaceId === source.workspaceId;
    const statWorkspaceRevision = async (): Promise<
      { ok: true; revision: string } | { ok: false; missing?: boolean }
    > => {
      if (source.kind !== "workspace") return { ok: false };
      const stat = await connection.request("files.stat", { threadId, path: source.path });
      if (!stillValid()) return { ok: false };
      if (!stat.exists) return { ok: false, missing: true };
      if (stat.kind !== "file") return { ok: false };
      return { ok: true, revision: stat.revision };
    };
    void (async () => {
      try {
        let effectiveSource = source;
        if (source.kind === "workspace" && refreshCount > 0 && canStatWorkspace()) {
          const fresh = await statWorkspaceRevision();
          if (!stillValid()) return;
          if (!fresh.ok) {
            if (fresh.missing) missing.set(true);
            currentRevision.set(undefined);
            fail(deferredError(fresh.missing ? "resources.reasons.resource_missing" : "workbench.cannotPreview"));
            return;
          }
          effectiveSource = { ...source, revision: fresh.revision };
        }
        let result: RpcResult<"preview.openFile">;
        try {
          result = await connection.request("preview.openFile", { threadId, source: effectiveSource });
        } catch (initialError) {
          if (stillValid() && source.kind === "workspace" && refreshCount === 0 && canStatWorkspace()) {
            const fresh = await statWorkspaceRevision().catch(() => ({ ok: false as const }));
            if (!stillValid()) return;
            if (fresh.ok && fresh.revision !== source.revision) {
              effectiveSource = { ...source, revision: fresh.revision };
              result = await connection.request("preview.openFile", { threadId, source: effectiveSource });
            } else if (!fresh.ok && "missing" in fresh && fresh.missing) {
              missing.set(true);
              currentRevision.set(undefined);
              fail(deferredError("resources.reasons.resource_missing"));
              return;
            } else {
              throw initialError;
            }
          } else {
            throw initialError;
          }
        }
        if (!stillValid()) {
          if (result) revokeFile(result.id);
          return;
        }
        if (!result) return fail(deferredError("workbench.cannotPreview"));
        issued = result.id;
        missing.set(false);
        if (effectiveSource.kind === "workspace") currentRevision.set(effectiveSource.revision);
        const external = effectiveSource.kind === "external";
        timer = setTimeout(
          () => {
            if (!active) return;
            if (external || result.expiresAt - Date.now() <= 0) fail(deferredError("workbench.noAccessFile"), true);
            else retry();
          },
          Math.max(0, result.expiresAt - Date.now() - (external || result.expiresAt - Date.now() < 5000 ? 0 : 1000)),
        );
        resolvedSourceKey.set(JSON.stringify(effectiveSource));
        reportWorkbenchTabKind(
          owner,
          tab,
          isHtmlArtifactResource(resource)
            ? "html_artifact"
            : result.kind === "pdf" || result.kind === "image"
              ? "media"
              : result.kind === "binary"
                ? "binary"
                : "text",
        );
        grant.set(result);
      } catch (reason: unknown) {
        if (active) fail(reason);
      }
    })();
  });
  const failureTitle = () => (error()?.forbidden ? t("workbench.noAccessFile") : t("workbench.cannotPreview"));
  const title = () => grant()?.name ?? (tab.kind === "external" ? tab.name : resource ? resourceName(resource) : "");
  const mode = signal<"preview" | "source">(
    "manualMode" in tab && (tab.manualMode === "source" || tab.manualMode === "diff") ? "source" : "preview",
  );
  const contentKind = computed(() =>
    classifyTabPreviewContent(tab, {
      name: title(),
      mime: resource?.mime,
      binary: grant() ? grant()!.kind === "binary" : undefined,
    }),
  );
  const richText = () => isRichTextPreviewKind(contentKind());
  const restart = () => {
    if (++crashes > 2) return fail(deferredError("workbench.pdfLoadFailed"));
    restarting.set(true);
    retry();
  };
  const modeItems = computed(() =>
    fileModeSegments(contentKind()).map((item) => ({
      id: item.id as "preview" | "source",
      label: t(item.labelKey),
    })),
  );
  return (
    <View class="flex-1">
      <If when={props.standalone}>
        <WorkbenchSubBar class="gap-1.5">
          <View class="min-w-0 flex-1 flex-row items-center gap-1">
            <View class="min-w-0 shrink" tooltip={<TooltipText text={title()} />}>
              <Text class="line-clamp-1 text-xs text-muted-foreground">{title()}</Text>
            </View>
            <If when={isArtifactTab(tab) ? tab : null}>{(shown) => <VersionMenu ownerId={owner} tab={shown()} />}</If>
          </View>
          <If when={grant()?.kind === "text" && richText()}>
            <WorkbenchSegmentedControl
              items={modeItems()}
              value={mode()}
              onChange={(id) => {
                mode.set(id);
                updateWorkbench((s) => saveFileMode(s, tab.id, id));
              }}
            />
          </If>
          <IconButton icon="refresh" label={t("workbench.refreshFile")} size="xs" tooltip onPress={retry} />
          <If when={resource}>
            {(r) => {
              const live = () => {
                const ref = r();
                const rev = currentRevision();
                return rev && ref.kind === "workspace_file" && !ref.digest
                  ? { workspaceId: ref.workspaceId, revision: rev }
                  : undefined;
              };
              return (
                <ResourceActionMenu
                  resource={r()}
                  deleted={missing()}
                  live={live()}
                  size="xs"
                  surface={"key" in tab && tab.tool ? "tool_file" : "message_file"}
                />
              );
            }}
          </If>
        </WorkbenchSubBar>
      </If>
      <If when={error()}>
        {(e) => (
          <ErrorState
            title={failureTitle()}
            error={describeFailure(e().error)}
            onRetry={() => {
              crashes = 0;
              retry();
            }}
          />
        )}
      </If>
      <If when={!grant() && !error()}>
        <If when={restarting()} else={<LoadingHint class="py-6 text-center" />}>
          <Hint class="py-6 text-center" text={t("workbench.previewRestarting")} />
        </If>
      </If>
      <Each of={grant() ? [grant()!] : []} key={(g) => g.id}>
        {(item) => {
          const g = item();
          if (!g.size) return <Hint text={t("workbench.fileEmpty")} class="py-6 text-center" />;
          if (g.kind === "image")
            return (
              <ImageViewer
                grant={g}
                initialScale={getSurfaceState(persistedKey())?.imageScale ?? null}
                onScaleChange={(nextScale) => saveImageZoomScale(untracked(persistedKey), nextScale)}
                fail={fail}
              />
            );
          if (g.kind === "pdf")
            return (
              <PdfViewer
                grant={g}
                position={position()}
                pin={pin}
                threadId={threadId}
                onReady={(next) => {
                  position.set(next);
                  savePdfReadingPosition(untracked(persistedKey), next);
                  restarting.set(false);
                }}
                onRestart={restart}
                fail={fail}
              />
            );
          if (g.kind !== "text" || g.text === undefined)
            return <Hint text={t("workbench.binaryUnsupported")} class="py-6 text-center" />;
          return (
            <RichTextViewer
              contentKind={contentKind()}
              mode={mode()}
              text={g.text}
              path={g.name}
              mime={resource?.mime}
              threadId={threadId}
              stateKey={persistedKey()}
              truncated={g.size > FILE_PREVIEW_BYTES}
              pin={pin}
            />
          );
        }}
      </Each>
    </View>
  );
}

type Failure = (reason: unknown, forbidden?: boolean) => void;
function ZoomButton(props: { label: string; text: string; press: () => void; disabled?: boolean }) {
  return (
    <PressSurface
      accessibilityLabel={props.label}
      tooltip={<TooltipText text={props.label} />}
      class="h-6 min-w-6 items-center justify-center rounded px-1"
      disabled={props.disabled}
      onPress={props.press}
    >
      <Text class="text-xs text-foreground">{props.text}</Text>
    </PressSurface>
  );
}
function ImageViewer(props: {
  grant: Grant;
  initialScale?: number | null;
  onScaleChange?: (scale: number) => void;
  fail: Failure;
}) {
  let scroll: ScrollRef | undefined;
  const size = signal({ width: 0, height: 0 });
  const viewport = signal({ width: 0, height: 0 });
  const scale = signal(1);
  const url = signal<string | null>(null);
  const grant = props.grant;
  let active = true;
  let initialized = false;
  let objectUrl: string | undefined;
  let imageArea: ViewRef | undefined;
  const focused = signal(false);
  const visible = contentVisible();
  let original: Blob | undefined;
  const clipboard = imageCopy(url, () => original, "button");
  effect(() => {
    if (visible() && focused() && url() && !modalOpen())
      cleanup(keymap.bind("mod+c", clipboard.copy, { when: "notEditing" }));
  });
  cleanup(() => {
    active = false;
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  });
  async function load() {
    if (grant.size > ATTACHMENT_MAX_BYTES) return props.fail(deferredError("workbench.cannotPreview"));
    const response = await fetch(base(grant) + "content", { headers: headers(grant) });
    if (!active) return;
    if (!response.ok) return props.fail("HTTP " + response.status, response.status === 403);
    const blob = await response.blob();
    if (!active) return;
    original = blob;
    objectUrl = URL.createObjectURL(blob);
    url.set(objectUrl);
  }
  void load().catch((error) => {
    if (active) props.fail(error);
  });
  const fit = computed(() => Math.min(viewport().width / size().width, viewport().height / size().height, 1) || 1);
  const zoom = (n: number) => scroll?.zoomTo({ scale: n });
  effect(() => {
    const target = fit();
    if (size().width && viewport().width && viewport().height) {
      const timer = setTimeout(() => {
        const nextScale = !initialized && props.initialScale ? props.initialScale : target;
        initialized = true;
        zoom(nextScale);
      }, 0);
      cleanup(() => clearTimeout(timer));
    }
  });
  return (
    <View class="flex-1">
      <View class="h-8 flex-row items-center justify-center gap-1 border-b border-border">
        <ZoomButton label={t("workbench.zoomOut")} text="−" press={() => zoom(scale() / 1.25)} />
        <ZoomButton label={t("workbench.actualSize")} text={Math.round(scale() * 100) + "%"} press={() => zoom(1)} />
        <ZoomButton label={t("workbench.zoomIn")} text="+" press={() => zoom(scale() * 1.25)} />
        <ZoomButton label={t("workbench.fitWindow")} text={t("workbench.fitWindowShort")} press={() => zoom(fit())} />
        <IconButton
          size="xs"
          icon={clipboard.icon()}
          label={t("images.copy")}
          tooltip={t("images.copyShortcut")}
          disabled={clipboard.disabled()}
          onPress={clipboard.copy}
        />
      </View>
      <View
        class="relative flex-1 bg-muted"
        onLayout={({ bounds }) => viewport.set(bounds.size)}
        ref={(node) => (imageArea = node)}
        focusable
        onFocus={() => focused.set(true)}
        onBlur={() => focused.set(false)}
        onMouseUp={(e) => {
          if (e.button === "left") imageArea?.focus();
        }}
        onContextMenu={(e) => void DesktopMenu.popup([clipboard.menuItem()], e.pagePosition)}
      >
        <Scroll
          ref={(node) => (scroll = node)}
          class="flex-1"
          minimumZoomScale={0.001}
          maximumZoomScale={12}
          centerContent
          zoomable
          onScroll={(event) => {
            scale.set(event.zoomScale);
            if (initialized) props.onScaleChange?.(event.zoomScale);
          }}
        >
          <If when={url()}>
            {(src) => (
              <Image
                src={src()}
                accessibilityLabel={grant.name}
                style={{ width: size().width || 1, height: size().height || 1, objectFit: "contain" }}
                onLoad={(e) => size.set(e.size)}
                onError={(e) => {
                  if (active) props.fail(e.message.replaceAll(src(), ""));
                }}
              />
            )}
          </If>
        </Scroll>
        <If when={!size().width}>
          <LoadingHint class="absolute inset-0 py-6 text-center" />
        </If>
      </View>
    </View>
  );
}

function PdfViewer(props: {
  grant: Grant;
  position: Position | null;
  pin: () => void;
  threadId: string;
  onReady: (p: Position) => void;
  onRestart: () => void;
  fail: Failure;
}) {
  const shown = contentVisible();
  const g = props.grant;
  const web = signal<WebViewRef | null>(null);
  const state = signal<Position | null>(null);
  const loading = signal(true);
  const empty = signal(false);
  const selection = signal<Selection | null>(null);
  let sequence = 0,
    active = true,
    first = true;
  const clear = () => {
    sequence++;
    selection.set(null);
  };
  effect(() => {
    if (!shown()) clear();
  });
  const fail = (error: unknown, denied = false) => {
    if (active)
      props.fail(deferredError("workbench.pdfLoadFailedWithError", { cause: error, redact: g.nonce }), denied);
  };
  cleanup(() => {
    active = false;
    clear();
  });
  effect(() => {
    const node = web();
    if (!node) return;
    const lang = untracked(activeLocale);
    const timer = setTimeout(
      () => node.load({ src: base(g) + "viewer.html?lang=" + encodeURIComponent(lang), headers: headers(g) }),
      0,
    );
    cleanup(() => clearTimeout(timer));
  });
  effect(() => {
    const lang = activeLocale();
    web()?.postMessage(JSON.stringify({ proof: g.nonce, lang }));
  });
  effect(() => {
    if (!loading()) return;
    const timeout = setTimeout(() => {
      if (active) props.fail(deferredError("workbench.pdfLoadFailed"));
    }, 45000);
    cleanup(() => clearTimeout(timeout));
  });
  const change = (page: number, zoom: number) => {
    clear();
    loading.set(true);
    web()?.postMessage(JSON.stringify({ proof: g.nonce, page, zoom }));
  };
  async function receive(data: string) {
    if (!active) return;
    const message = pdfMessage(data, g.nonce, loading() ? null : (state()?.page ?? null));
    if (!message) return;
    clear();
    if (message.type === "loading") loading.set(true);
    if (message.type === "failed") fail(message.message, message.forbidden);
    if (message.type === "empty") {
      empty.set(true);
      loading.set(false);
      web()?.postMessage(JSON.stringify({ proof: g.nonce, lang: untracked(activeLocale) }));
    }
    if (message.type === "ready") {
      const resume = first ? props.position : null;
      first = false;
      web()?.postMessage(JSON.stringify({ proof: g.nonce, lang: untracked(activeLocale) }));
      if (resume && (resume.page !== message.page || resume.zoom !== message.zoom))
        return change(Math.min(resume.page, message.total), resume.zoom);
      const next = { page: message.page, total: message.total, zoom: message.zoom };
      state.set(next);
      props.onReady(next);
      loading.set(false);
    }
    if (message.type === "oversized") showToast(t("workbench.selectionTooLong"), { tone: "error" });
    if (message.type !== "selection" || !untracked(shown)) return;
    const seq = sequence;
    const measured = await web()?.measure();
    if (!active || !untracked(shown) || seq !== sequence || !measured) return;
    const { pagePosition, bounds } = measured;
    const { x, y, width, height } = message;
    if (x >= bounds.size.width || y >= bounds.size.height) return;
    selection.set({
      start: null,
      end: null,
      text: message.text,
      page: message.page,
      bounds: {
        origin: { x: pagePosition.x + x, y: pagePosition.y + y },
        size: { width: Math.min(width, bounds.size.width - x), height: Math.min(height, bounds.size.height - y) },
      },
    });
  }
  return (
    <View class="flex-1">
      <If when={state()}>
        {(p) => (
          <View class="h-8 flex-row items-center justify-center gap-1 border-b border-border">
            <IconButton
              icon="chevronLeft"
              label={t("workbench.prevPage")}
              tooltip
              size="xs"
              disabled={loading() || p().page <= 1}
              onPress={() => change(p().page - 1, p().zoom)}
            />
            <Text class="text-xs text-foreground">{t("workbench.pageOf", { page: p().page, total: p().total })}</Text>
            <IconButton
              icon="chevronRight"
              label={t("workbench.nextPage")}
              tooltip
              size="xs"
              disabled={loading() || p().page >= p().total}
              onPress={() => change(p().page + 1, p().zoom)}
            />
            <ZoomButton
              label={t("workbench.zoomOut")}
              text="−"
              disabled={loading() || p().zoom <= 25}
              press={() => change(p().page, p().zoom - 25)}
            />
            <ZoomButton
              label={t("workbench.fitWindow")}
              text={p().zoom + "%"}
              disabled={loading()}
              press={() => change(p().page, 100)}
            />
            <ZoomButton
              label={t("workbench.zoomIn")}
              text="+"
              disabled={loading() || p().zoom >= 400}
              press={() => change(p().page, p().zoom + 25)}
            />
          </View>
        )}
      </If>
      <If
        when={empty()}
        else={
          <If when={loading()}>
            <LoadingHint class="text-center" />
          </If>
        }
      >
        <Hint text={t("workbench.fileEmpty")} class="text-center" />
      </If>
      <WebView
        class="flex-1"
        allowOrigin={g.origin}
        ref={(node) => web.set(node)}
        incognito
        onMessage={(event) => void receive(event.data).catch(fail)}
        onError={(e) => {
          if (!active) return;
          if (e.code === "ERR_NSH_WEBVIEW_TERMINATED") props.onRestart();
          else fail(e.message, e.code === "ERR_ACCESS_DENIED");
        }}
      />
      <If when={selection()}>
        {(s) => (
          <QuoteCapsule
            selection={s()}
            viewer={{ path: g.name, threadId: props.threadId, pin: props.pin }}
            dismiss={clear}
          />
        )}
      </If>
    </View>
  );
}
