import { contentVisible } from "../../platform/visibility.ts";
import { cleanup, computed, effect, signal, Text, untracked, View } from "nsh";
import { Menu as DesktopMenu } from "nsh/desktop";
import {
  parseAssetLocator,
  resourceContentPath,
  resourceName,
  resourceVersion,
  type ResolvedAssetItem,
  type ResourceRef,
} from "@suco/protocol/client";
import { connection } from "../../services/host.ts";
import { hasCachedThumbnail } from "../../services/thumbnails.ts";
import { deviceCache, onOrchestrationEvent } from "../../stores/host.ts";
import { createClientAssets, recordedAsset } from "../../stores/assets.ts";
import { touchMapLru } from "../../stores/boundedCache.ts";
import { t } from "../../platform/i18n.ts";
import { codeFont, inlineMetrics, inlineMonoText, inlineTextClass, readingFont, uiText } from "../../platform/fonts.ts";
import type { InlineBlockKind, InlineHost } from "../../stores/typography.ts";
import { Icon, PressSurface, RADIUS, SURFACE, TooltipText } from "../../components/index.ts";
import { actionsFor, canRetryResource, executeResourceAction, retryResource } from "../resources/executor.ts";
import { OutputLabel, OutputActions } from "../resources/OutputLabel.tsx";
import { outputVersion } from "../resources/outputs.ts";
import { resolveAssetFileSource } from "../../stores/fileContextMenu.ts";
import { invalidateFileMenu, openInlineFileContextMenu, openReadOnlyCopyMenu } from "../workbench/fileMenu.ts";
import { openAttachment, openResolvedFile } from "../workbench/openFile.ts";
import {
  formatFileTargetPath,
  INLINE_REF_BUBBLE_MAX_WIDTH,
  INLINE_REF_MAX_WIDTH,
  isHostFilePath,
  linkTarget,
  truncateInlineFileLabel,
} from "../../stores/fileLinks.ts";
import { fileCategory, fileFormatLabel, isPathLikeLabel, resourceMetaPath } from "../../stores/filePresentation.ts";
import { registerManagedCache } from "../../stores/memoryGovernor.ts";
import { InlineFileLabel, inlineFileClass } from "./InlineFileLabel.tsx";
import { ImageThumb, openPreview, showsAsImage, sizeText, type PreviewImage } from "../session/Images.tsx";
import { imageAssetKey, resolveThumbnailDescriptor } from "../session/imageThumbnail.ts";

const assets = createClientAssets((params) => connection.request("assets.resolve", params));
// Bounded cache of immutable resolved image descriptors (never storing grant tickets) so remounting
// a Markdown image with a warm cached thumbnail renders synchronously on frame 1 without skeleton flash.
const MAX_IMMUTABLE_IMAGE_RESOLUTIONS = 128;
const immutableImageResolutions = new Map<
  string,
  { readonly threadId: string; readonly item: Extract<ResolvedAssetItem, { kind: "resolved" }> }
>();
function evictImmutableResolutionsForThread(threadId: string) {
  for (const [key, entry] of immutableImageResolutions) {
    if (entry.threadId === threadId) immutableImageResolutions.delete(key);
  }
}
// Resolver results can carry endpoint-bound tickets, including across a same-port reconnect.
type ContentEndpoint = ReturnType<typeof connection.contentEndpoint>;
let resolverEndpoint: ContentEndpoint = null;
function assetsFor(endpoint: NonNullable<ContentEndpoint>) {
  if (resolverEndpoint !== endpoint) {
    assets.clear();
    immutableImageResolutions.clear();
    resolverEndpoint = endpoint;
  }
  return assets;
}
// A delivery can make a previously unavailable link readable. A rollback can
// revoke it again. Invalidate mounted links and cached RPC results together.
let nextVersion = 0;
const artifactAccess = signal({ baseline: 0, versions: new Map<string, number>() });
function resetArtifactAccess() {
  immutableImageResolutions.clear();
  artifactAccess.set({ baseline: ++nextVersion, versions: new Map() });
}
onOrchestrationEvent((event) => {
  let id: string;
  if (event.type === "thread.rolledBack") id = event.payload.threadId;
  else if (event.type === "turn.requested") {
    const { message } = event.payload;
    if (message.kind !== "user_message" || message.session?.kind !== "incoming" || !message.resources.length) return;
    id = message.threadId;
  } else return;
  evictImmutableResolutionsForThread(id);
  artifactAccess.update(({ baseline, versions }) => ({ baseline, versions: new Map(versions).set(id, ++nextVersion) }));
});
registerManagedCache({
  name: "markdown.assets",
  onThreadDeleted: evictImmutableResolutionsForThread,
  onReset: resetArtifactAccess,
  onClear: () => {
    assets.clear();
    resetArtifactAccess();
  },
});
export interface MarkdownContext {
  sourceThreadId?: string;
  previewThreadId?: string;
  workspacePath?: string | null;
  recordedOnly?: boolean;
  assetWorkspaceId?: string;
  threadId?: string;
  turnId?: string;
  streaming?: boolean;
  resources?: readonly ResourceRef[];
  assetTargets?: readonly string[];
}
function UnavailableAsset(props: {
  reason: Extract<ResolvedAssetItem, { kind: "error" }>["reason"];
  label: string;
  chip?: boolean;
  image?: boolean;
  inBubble?: boolean;
  block?: InlineBlockKind;
  maxWidth?: () => number;
}) {
  const reasonText = () => t(`resources.reasons.${props.reason}`);
  const title = () => props.label.trim();
  const hasDistinctTitle = () => title() !== "" && title() !== reasonText();
  const tooltipText = () => (hasDistinctTitle() ? `${title()} · ${reasonText()}` : reasonText());
  const host = (): InlineHost => (props.inBubble ? "message" : "reply");
  const inline = () => inlineMetrics(host(), props.block);
  const widthCap = () => props.maxWidth?.() ?? (props.inBubble ? INLINE_REF_BUBBLE_MAX_WIDTH : INLINE_REF_MAX_WIDTH);
  const rawChipText = () => title() || reasonText();
  const chipMono = () => isPathLikeLabel(rawChipText());
  const chipMetrics = () => (chipMono() ? inlineMonoText(host(), props.block) : inline().label);
  const iconSize = () => inline().compactIconSize;
  const shownChipText = () =>
    truncateInlineFileLabel(rawChipText(), {
      maxWidth: widthCap(),
      mono: chipMono(),
      fontSize: chipMetrics().size,
      // Warning icon + 4pt gap + 6pt horizontal padding (`px-[3px]` × 2).
      chromeWidth: iconSize() + 10,
    });
  return (
    <If
      when={props.chip}
      else={
        <If
          when={props.image}
          else={
            <View
              tooltip={<TooltipText text={tooltipText()} />}
              class="h-8 min-w-0 max-w-full self-start flex-row items-center gap-2"
            >
              <Icon name="warning" size={16} class="shrink-0 text-faint" />
              <If when={hasDistinctTitle()}>
                <Text class={`line-clamp-1 min-w-0 shrink ${uiText(13, 500, 17)} text-muted-foreground`}>
                  {title()}
                </Text>
              </If>
              <Text class={`line-clamp-1 shrink-0 ${uiText("xs")} text-muted-foreground`}>{reasonText()}</Text>
            </View>
          }
        >
          <View
            tooltip={<TooltipText text={tooltipText()} />}
            style={{ width: 220, height: 112 }}
            class={`self-start items-center justify-center gap-1.5 ${SURFACE.card} border border-border bg-secondary/40 px-4 py-3`}
          >
            <View class={`h-7 w-7 items-center justify-center ${RADIUS.md} bg-secondary/80`}>
              <Icon name="fileMedia" size={16} class="text-faint" />
            </View>
            <If when={hasDistinctTitle()}>
              <Text class={`line-clamp-1 max-w-full text-center ${uiText(12.5, 500, 17)} text-muted-foreground`}>
                {title()}
              </Text>
            </If>
            <Text class={`line-clamp-1 max-w-full text-center ${uiText("xs")} text-faint`}>{reasonText()}</Text>
          </View>
        </If>
      }
    >
      <View
        tooltip={<TooltipText text={tooltipText()} />}
        style={{ maxWidth: widthCap() }}
        class="group min-w-0 flex-row items-center gap-1 rounded-sm px-[3px] hover:bg-warning/10"
      >
        <Icon name="warning" size={iconSize()} class="shrink-0 text-warning" />
        <Text
          style={{
            userSelect: "none",
            fontSize: chipMetrics().size,
            lineHeight: chipMetrics().lineHeight,
            fontWeight: chipMetrics().weight,
            textDecorationLine: "underline",
            textDecorationStyle: "dotted",
            textUnderlineOffset: 3,
          }}
          class={`line-clamp-1 min-w-0 shrink text-warning decoration-warning/65 ${chipMono() ? codeFont() : readingFont()}`}
        >
          {shownChipText()}
        </Text>
      </View>
    </If>
  );
}

export function MarkdownAsset(props: {
  context: MarkdownContext;
  raw: string;
  label?: string;
  chip?: boolean;
  /** True when rendered for Markdown image syntax (`![alt](src)`), sizing the resolving skeleton to match. */
  image?: boolean;
  /** True when rendered inside a user message bubble. */
  inBubble?: boolean;
  /** Enclosing TextView block (`body`, `h1`–`h6`, `table`, `th`) for inline chips. */
  block?: InlineBlockKind;
  /** Reactive width ceiling (pt) for inline chips (`props.chip`). */
  maxWidth?: () => number;
  external: (url: string) => void;
}) {
  const host = (): InlineHost => (props.inBubble ? "message" : "reply");
  const inline = () => inlineMetrics(host(), props.block);
  const binding = () => resolveAssetFileSource(props.context);
  const previewThread = () => binding().previewThreadId;
  const resolveThread = () => binding().resolveThreadId;
  const visible = contentVisible();
  let mounted = true;
  cleanup(() => {
    mounted = false;
  });
  const accessVersion = computed(() => {
    const id = props.context.threadId;
    if (!id || parseAssetLocator(props.raw).kind !== "suco_artifact") return undefined;
    const { baseline, versions } = artifactAccess();
    return versions.get(id) ?? baseline;
  });
  const resolveSync = (
    context: MarkdownContext,
    raw: string,
    version: number | undefined,
    key: string,
    endpoint: ContentEndpoint,
  ): Extract<ResolvedAssetItem, { kind: "resolved" }> | null => {
    const { threadId, turnId, resources, assetTargets, streaming } = context;
    if (!threadId || !endpoint) return null;
    const loc = parseAssetLocator(raw, { streaming });
    if (loc.kind === "incomplete_stream" || loc.kind === "external_url") return null;
    const recorded = recordedAsset({
      threadId,
      turnId,
      accessVersion: version,
      resources,
      workspacePath: context.workspacePath,
      assetWorkspaceId: context.assetWorkspaceId,
      recordedOnly: context.recordedOnly,
      assetTargets,
      raw,
      streaming,
    });
    if (recorded) return { kind: "resolved", ref: recorded, mime: recorded.mime };
    if (streaming || resolverEndpoint !== endpoint) return null;
    const cached = immutableImageResolutions.get(key);
    if (!cached) return null;
    const descriptor = resolveThumbnailDescriptor({
      attachment: cached.item.ref,
      filePath: cached.item.filePath,
      mime: cached.item.mime,
      tier: "inline",
    });
    if (!descriptor || !hasCachedThumbnail(descriptor)) return null;
    touchMapLru(immutableImageResolutions, key, cached, MAX_IMMUTABLE_IMAGE_RESOLUTIONS);
    return cached.item;
  };
  // A retained list may become visible again after its read ticket expires.
  // Keep only a successful immutable resolution for these exact inputs.
  let retained: { context: MarkdownContext; valid: () => boolean } | undefined;
  let previousEndpoint: ContentEndpoint = null;
  let previousKey = "";
  let initialResult: ResolvedAssetItem | null = null;
  if (untracked(visible)) {
    const initEndpoint = untracked(connection.contentEndpoint);
    const initContext = props.context;
    const initRaw = props.raw;
    const initVersion = untracked(accessVersion);
    const initKey = JSON.stringify([
      initContext.threadId,
      initContext.turnId,
      initContext.assetWorkspaceId,
      initContext.recordedOnly,
      initRaw,
      initVersion,
    ]);
    const syncItem = resolveSync(initContext, initRaw, initVersion, initKey, initEndpoint);
    if (syncItem) {
      initialResult = syncItem;
      previousEndpoint = initEndpoint;
      previousKey = initKey;
      if (!initContext.streaming && syncItem.mime.startsWith("image/") && resourceVersion(syncItem.ref)) {
        retained = { context: initContext, valid: deviceCache.capture() };
      }
    }
  }
  const result = signal<ResolvedAssetItem | null>(initialResult);
  effect(() => {
    if (!visible()) return;
    const endpoint = connection.contentEndpoint();
    const context = props.context;
    const { threadId, turnId, resources, assetTargets, streaming } = context;
    const raw = props.raw;
    const version = accessVersion();
    const key = JSON.stringify([
      threadId,
      turnId,
      props.context.assetWorkspaceId,
      props.context.recordedOnly,
      raw,
      version,
    ]);
    if (key !== previousKey || previousEndpoint !== endpoint) {
      retained = undefined;
      previousEndpoint = endpoint;
      previousKey = key;
      result.set(null);
    }
    if (!threadId) {
      result.set({ kind: "error", reason: "outside_scope" });
      return;
    }
    if (!endpoint) {
      result.set(
        connection.capabilities()?.actions.readImages === false ? { kind: "error", reason: "outside_scope" } : null,
      );
      return;
    }
    if (retained?.context === context && retained.valid()) return;
    retained = undefined;
    const syncItem = resolveSync(context, raw, version, key, endpoint);
    if (syncItem) {
      if (!streaming && syncItem.mime.startsWith("image/") && resourceVersion(syncItem.ref)) {
        retained = { context, valid: deviceCache.capture() };
      }
      result.set(syncItem);
      return;
    }
    let active = true;
    cleanup(() => {
      active = false;
    });
    const valid = deviceCache.capture();
    void assetsFor(endpoint)
      .resolve({
        threadId,
        turnId,
        accessVersion: version,
        resources,
        workspacePath: props.context.workspacePath,
        assetWorkspaceId: props.context.assetWorkspaceId,
        recordedOnly: props.context.recordedOnly,
        assetTargets,
        raw,
        streaming,
      })
      .then((value) => {
        if (!active || !valid()) return;
        if (
          !streaming &&
          value?.kind === "resolved" &&
          value.mime.startsWith("image/") &&
          !value.revision &&
          resourceVersion(value.ref)
        ) {
          retained = { context, valid };
          touchMapLru(
            immutableImageResolutions,
            key,
            {
              threadId,
              item: {
                kind: "resolved",
                ref: value.ref,
                ...(value.filePath ? { filePath: value.filePath } : {}),
                mime: value.mime,
              },
            },
            MAX_IMMUTABLE_IMAGE_RESOLUTIONS,
          );
        }
        result.set(value);
      });
  });
  const resolved = () => {
    const value = result();
    return value?.kind === "resolved" ? value : null;
  };
  const error = () => {
    const value = result();
    return value?.kind === "error" ? value.reason : null;
  };
  const live = () => {
    const value = resolved();
    return value?.ref.kind === "workspace_file" && value.revision
      ? { workspaceId: value.ref.workspaceId, revision: value.revision }
      : undefined;
  };
  const grantUrl = () => {
    const grant = resolved()?.grant;
    const endpoint = connection.contentEndpoint();
    return grant && endpoint && endpoint === previousEndpoint
      ? "http://127.0.0.1:" + endpoint.port + resourceContentPath(grant.ticket)
      : undefined;
  };
  const pin = (ref: ResourceRef) => openAttachment(previewThread(), ref, true, true, live()?.revision);
  const gallery = (ref: ResourceRef) => {
    const list: PreviewImage[] = [];
    const seen = new Set<string>();
    let index = -1;
    const targetKey = imageAssetKey(ref, resolved()?.filePath);
    for (const attachment of props.context.resources ?? []) {
      const key = imageAssetKey(attachment);
      if (!showsAsImage(attachment) || seen.has(key)) continue;
      seen.add(key);
      if (key === targetKey) index = list.length;
      list.push({ attachment, threadId: previewThread(), tool: true });
    }
    if (index < 0) {
      index = list.length;
      list.push({
        attachment: ref,
        threadId: previewThread(),
        tool: true,
        live: live(),
        filePath: resolved()?.filePath,
        mime: resolved()?.mime,
      });
    }
    return { list, index };
  };
  const widthCap = () => props.maxWidth?.() ?? (props.inBubble ? INLINE_REF_BUBBLE_MAX_WIDTH : INLINE_REF_MAX_WIDTH);
  const chipCopy = () => (props.chip ? (props.label ?? "") : undefined);
  const fallbackLocalTarget = () => linkTarget(props.raw);
  const localOutsideTarget = () => {
    if (error() !== "outside_scope" || !resolveThread()) return null;
    const session = connection.resourceSession();
    if (!session?.sameMachine || !session.scopes.includes("read")) return null;
    const target = fallbackLocalTarget();
    return target && isHostFilePath(target.path) ? target : null;
  };
  const openResourceContextMenu = (ref: ResourceRef, pagePosition: { x: number; y: number }) => {
    invalidateFileMenu();
    const target = { ref, surface: "message_file" as const, live: live() };
    void DesktopMenu.popup(
      [
        ...actionsFor(target).map((action) => ({
          label: action.label,
          disabled: !action.enabled,
          onSelect: () => void executeResourceAction(target, action.id),
        })),
        ...(canRetryResource(target) ? [{ label: t("common.retry"), onSelect: () => void retryResource(target) }] : []),
      ],
      pagePosition,
    );
  };
  return (
    <If
      when={resolved()}
      else={
        <If
          when={result()?.kind === "external_url"}
          else={
            <If
              when={error()}
              else={
                <View
                  copyText={chipCopy()}
                  class={
                    props.chip
                      ? `rounded-sm ${props.inBubble ? "bg-background/60" : "bg-secondary"}`
                      : `self-start ${SURFACE.card} bg-secondary`
                  }
                  style={{
                    width: props.chip ? 90 : 220,
                    height: props.chip ? inline().skeletonHeight : props.image ? 140 : 32,
                    verticalAlign: props.chip ? "middle" : undefined,
                  }}
                />
              }
            >
              {(reason) => (
                <If
                  when={localOutsideTarget()}
                  else={
                    <View
                      copyText={chipCopy()}
                      style={{ userSelect: "none" }}
                      onContextMenu={(e) => {
                        const target = fallbackLocalTarget();
                        if (!target) return;
                        const tid = resolveThread();
                        if (!tid) {
                          openReadOnlyCopyMenu({
                            path: target.path,
                            line: target.line,
                            folder: null,
                            pagePosition: e.pagePosition,
                          });
                          return;
                        }
                        void openInlineFileContextMenu({
                          path: target.path,
                          line: target.line,
                          folder: props.context.workspacePath ?? null,
                          threadId: tid,
                          pagePosition: e.pagePosition,
                          isCurrent: () => mounted && visible(),
                        });
                      }}
                    >
                      <UnavailableAsset
                        reason={reason()}
                        label={props.label?.trim() || fallbackLocalTarget()?.path.split("/").pop() || ""}
                        chip={props.chip}
                        image={props.image}
                        inBubble={props.inBubble}
                        block={props.block}
                        maxWidth={props.maxWidth}
                      />
                    </View>
                  }
                >
                  {(target) => {
                    const display = () => props.label?.trim() || target().path.split("/").pop() || target().path;
                    const fullPath = () => formatFileTargetPath(target());
                    const category = () => fileCategory(target().path);
                    const openTarget = () => {
                      const tid = resolveThread();
                      if (tid) void openResolvedFile(tid, target().path, { line: target().line });
                    };
                    const openMenu = (pagePosition: { x: number; y: number }) => {
                      const tid = resolveThread();
                      if (!tid) return;
                      void openInlineFileContextMenu({
                        path: target().path,
                        line: target().line,
                        folder: props.context.workspacePath ?? null,
                        threadId: tid,
                        pagePosition,
                        isCurrent: () => mounted && visible(),
                      });
                    };
                    return (
                      <If
                        when={props.chip}
                        else={
                          <View
                            tooltip={<TooltipText text={fullPath()} />}
                            style={{ userSelect: "none" }}
                            onContextMenu={(e) => openMenu(e.pagePosition)}
                            class="group h-8 max-w-full self-start flex-row items-center"
                          >
                            <PressSurface
                              accessibilityLabel={fullPath()}
                              class="h-full min-w-0 shrink flex-row items-center gap-1.5 hover:bg-transparent"
                              onPress={openTarget}
                            >
                              <OutputLabel title={display()} path={target().path} />
                            </PressSurface>
                          </View>
                        }
                      >
                        <View
                          focusable
                          role="link"
                          copyText={display()}
                          accessibilityLabel={fullPath()}
                          tooltip={<TooltipText text={fullPath()} />}
                          style={{ maxWidth: widthCap() }}
                          onPress={openTarget}
                          onContextMenu={(e) => openMenu(e.pagePosition)}
                          class={inlineFileClass}
                        >
                          <InlineFileLabel
                            label={display()}
                            path={target().path}
                            category={category()}
                            maxWidth={widthCap()}
                            host={host()}
                            block={props.block}
                          />
                        </View>
                      </If>
                    );
                  }}
                </If>
              )}
            </If>
          }
        >
          <View copyText={chipCopy()}>
            <If
              when={props.chip}
              else={
                <PressSurface
                  accessibilityLabel={t("resources.openExternalImage")}
                  class="group self-start flex-row items-center gap-1 rounded-full bg-secondary px-3 py-1"
                  onPress={() => props.external(props.raw)}
                >
                  <Icon name="externalLink" size={16} class="text-link group-hover:text-link-hover" />
                  <Text class="text-link group-hover:text-link-hover">{t("resources.openExternalImage")}</Text>
                </PressSurface>
              }
            >
              <PressSurface
                accessibilityLabel={t("resources.openExternalImage")}
                class={`group self-start flex-row items-center gap-1 rounded-full bg-secondary px-2 ${
                  inline().bordered.padY === 1 ? "py-px" : ""
                }`}
                onPress={() => props.external(props.raw)}
              >
                <Icon
                  name="externalLink"
                  size={inline().compactIconSize}
                  class="shrink-0 text-link group-hover:text-link-hover"
                />
                <Text
                  class={`${readingFont()} ${inlineTextClass(inline().bordered.label)} text-link group-hover:text-link-hover`}
                >
                  {t("resources.openExternalImage")}
                </Text>
              </PressSurface>
            </If>
          </View>
        </If>
      }
    >
      {(value) => {
        const name = () => resourceName(value().ref);
        const title = () => props.label || name();
        const metaPath = () => resourceMetaPath(value().ref, value().filePath);
        const category = () => fileCategory(metaPath(), value().mime);
        const subtitle = () => {
          const fmt = fileFormatLabel(metaPath(), value().mime);
          const sz = sizeText(value().ref.size);
          return fmt ? `${fmt} · ${sz}` : sz;
        };
        return (
          <If
            when={!props.chip && value().mime.startsWith("image/")}
            else={
              <If
                when={props.chip}
                else={
                  <View
                    style={{ userSelect: "none" }}
                    onMouseUp={(e) => {
                      if (e.button === "left" && e.modifiers.shift)
                        openAttachment(previewThread(), value().ref, true, false, live()?.revision);
                    }}
                    onContextMenu={(e) => openResourceContextMenu(value().ref, e.pagePosition)}
                    class="group h-8 max-w-full self-start flex-row items-center gap-1.5"
                  >
                    <PressSurface
                      accessibilityLabel={title()}
                      tooltip={<TooltipText text={`${title()} · ${subtitle()}`} />}
                      class="h-full min-w-0 shrink flex-row items-center gap-1.5 hover:bg-transparent"
                      onPress={(e) => {
                        if (!e.modifiers.shift || !e.clickCount)
                          openAttachment(previewThread(), value().ref, e.modifiers.shift, false, live()?.revision);
                      }}
                    >
                      <OutputLabel
                        title={title()}
                        path={metaPath()}
                        mime={value().mime}
                        version={outputVersion(previewThread(), value().ref)}
                      />
                    </PressSurface>
                    <OutputActions resource={value().ref} live={live()} />
                  </View>
                }
              >
                <View
                  focusable
                  role="link"
                  copyText={title()}
                  accessibilityLabel={title()}
                  tooltip={<TooltipText text={title()} />}
                  style={{
                    maxWidth: widthCap(),
                  }}
                  onMouseUp={(e) => {
                    if (e.button === "left" && e.modifiers.shift)
                      openAttachment(previewThread(), value().ref, true, false, live()?.revision);
                  }}
                  onPress={(e) => {
                    if (!e.modifiers.shift || !e.clickCount)
                      openAttachment(previewThread(), value().ref, e.modifiers.shift, false, live()?.revision);
                  }}
                  onContextMenu={(e) => openResourceContextMenu(value().ref, e.pagePosition)}
                  class={inlineFileClass}
                >
                  <InlineFileLabel
                    label={title()}
                    path={metaPath()}
                    category={category()}
                    maxWidth={widthCap()}
                    host={host()}
                    block={props.block}
                  />
                </View>
              </If>
            }
          >
            <ImageThumb
              full
              height={280}
              attachment={value().ref}
              live={live()}
              filePath={value().filePath}
              mime={value().mime}
              threadId={props.context.threadId}
              ticketUrl={grantUrl()}
              ticketExpiresAt={resolved()?.grant?.expiresAt}
              label={title()}
              onPin={() => pin(value().ref)}
              onPress={(flight) => {
                const { list, index } = gallery(value().ref);
                openPreview(list, index, flight);
              }}
            />
          </If>
        );
      }}
    </If>
  );
}
