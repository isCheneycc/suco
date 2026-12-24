import { contentVisible } from "../../platform/visibility.ts";
import { cleanup, effect, signal, Text, View } from "nsh";
import { Menu as DesktopMenu } from "nsh/desktop";
import {
  resourceContentPath,
  resourceName,
  assetIdentityOf,
  type ResolvedAssetItem,
  type ResourceRef,
} from "@suco/protocol/client";
import { connection } from "../../services/host.ts";
import { deviceCache } from "../../stores/host.ts";
import { createClientAssets } from "../../stores/assets.ts";
import { t } from "../../platform/i18n.ts";
import { codeFont, codeStyle, codeText, readingFont, replyStyle, uiText } from "../../platform/fonts.ts";
import { Icon, PressSurface, RADIUS, SURFACE, TooltipText } from "../../components/index.ts";
import { actionsFor, canRetryResource, executeResourceAction, retryResource } from "../resources/executor.ts";
import { ResourceActionMenu } from "../resources/ResourceActionMenu.tsx";
import { resolveAssetFileSource } from "../../stores/fileContextMenu.ts";
import { invalidateFileMenu, openInlineFileContextMenu, openReadOnlyCopyMenu } from "../workbench/fileMenu.ts";
import { openAttachment, openResolvedFile, resolveThreadFileFresh } from "../workbench/openFile.ts";
import {
  FILE_CATEGORY_META,
  fileCategory,
  fileFormatLabel,
  formatFileTargetPath,
  INLINE_REF_BUBBLE_MAX_WIDTH,
  INLINE_REF_MAX_WIDTH,
  isPathLikeLabel,
  linkTarget,
  resourceMetaPath,
  truncateInlineFileLabel,
} from "../../stores/fileLinks.ts";
import { registerManagedCache } from "../../stores/memoryGovernor.ts";
import { InlineFileLabel, inlineFileClass } from "./InlineFileLabel.tsx";
import { ImageThumb, openPreview, showsAsImage, sizeText, type PreviewImage } from "../session/Images.tsx";

const assets = createClientAssets((params) => connection.request("assets.resolve", params));
// `createClientAssets` already caps its metadata cache at 128 lightweight entries; keep `clear()` strictly for
// disconnect/environment reset so memory pressure never aborts in-flight asset resolutions.
registerManagedCache({
  name: "markdown.assets",
  onClear: () => assets.clear(),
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
  text: string;
  resources?: readonly ResourceRef[];
  assetTargets?: readonly string[];
}
function UnavailableAsset(props: {
  reason: Extract<ResolvedAssetItem, { kind: "error" }>["reason"];
  label: string;
  chip?: boolean;
  image?: boolean;
  inBubble?: boolean;
  maxWidth?: () => number;
}) {
  const reasonText = () => t(`resources.reasons.${props.reason}`);
  const title = () => props.label.trim();
  const hasDistinctTitle = () => title() !== "" && title() !== reasonText();
  const tooltipText = () => (hasDistinctTitle() ? `${title()} · ${reasonText()}` : reasonText());
  const widthCap = () => props.maxWidth?.() ?? (props.inBubble ? INLINE_REF_BUBBLE_MAX_WIDTH : INLINE_REF_MAX_WIDTH);
  const rawChipText = () => title() || reasonText();
  const chipMono = () => isPathLikeLabel(rawChipText(), false);
  const chipSize = () => (chipMono() ? codeStyle().size : Math.max(12, replyStyle().size - 1));
  const chipLeading = () => Math.max(20, Math.round(chipSize() * 1.35));
  const shownChipText = () =>
    truncateInlineFileLabel(rawChipText(), {
      maxWidth: widthCap(),
      mono: chipMono(),
      fontSize: chipSize(),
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
              class={`min-w-[220px] max-w-[340px] self-start flex-row items-center gap-2.5 ${SURFACE.card} border border-border bg-secondary/40 px-2 py-1.5`}
            >
              <View class={`h-[30px] w-[30px] shrink-0 items-center justify-center ${RADIUS.md} bg-secondary/80`}>
                <Icon name="warning" size={16} class="text-faint" />
              </View>
              <View class="min-w-0 shrink gap-0.5">
                <If
                  when={hasDistinctTitle()}
                  else={
                    <Text class={`line-clamp-1 ${uiText(12.5, 400, 17)} text-muted-foreground`}>{reasonText()}</Text>
                  }
                >
                  <Text class={`line-clamp-1 ${uiText(13, 500, 17)} text-muted-foreground`}>{title()}</Text>
                  <Text class={`line-clamp-1 ${uiText("xs")} text-faint`}>{reasonText()}</Text>
                </If>
              </View>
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
        <Icon name="warning" size={12} class="shrink-0 text-warning" />
        <Text
          style={{
            userSelect: "none",
            lineHeight: chipLeading(),
            textDecorationLine: "underline",
            textDecorationStyle: "dotted",
            textUnderlineOffset: 3,
          }}
          class={`line-clamp-1 min-w-0 shrink text-warning decoration-warning/65 ${
            chipMono() ? `${codeFont()} ${codeText()}` : `${readingFont()} text-[${chipSize()}px]`
          }`}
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
  /** Reactive width ceiling (pt) for inline chips (`props.chip`). */
  maxWidth?: () => number;
  external: (url: string) => void;
}) {
  const result = signal<ResolvedAssetItem | null>(null);
  const outsideFallback = signal<{ key: string; absolutePath: string } | null>(null);
  const binding = () => resolveAssetFileSource(props.context);
  const previewThread = () => binding().previewThreadId;
  const resolveThread = () => binding().resolveThreadId;
  const visible = contentVisible();
  let mounted = true;
  cleanup(() => {
    mounted = false;
  });
  let previousKey = "";
  effect(() => {
    if (!visible()) return;
    const endpoint = connection.contentEndpoint();
    const { threadId, turnId, resources, assetTargets, streaming } = props.context;
    const raw = props.raw;
    const key = JSON.stringify([threadId, turnId, props.context.assetWorkspaceId, props.context.recordedOnly, raw]);
    if (key !== previousKey) {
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
    let active = true;
    cleanup(() => {
      active = false;
    });
    const valid = deviceCache.capture();
    void assets
      .resolve({
        threadId,
        turnId,
        resources,
        workspacePath: props.context.workspacePath,
        assetWorkspaceId: props.context.assetWorkspaceId,
        recordedOnly: props.context.recordedOnly,
        assetTargets,
        raw,
        streaming,
        text: streaming ? props.context.text : undefined,
      })
      .then((value) => {
        if (active && valid()) result.set(value);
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
    return grant && endpoint ? "http://127.0.0.1:" + endpoint.port + resourceContentPath(grant.ticket) : undefined;
  };
  const pin = (ref: ResourceRef) => openAttachment(previewThread(), ref, true, true, live()?.revision);
  const gallery = (ref: ResourceRef) => {
    const list: PreviewImage[] = [];
    const seen = new Set<string>();
    let index = -1;
    for (const attachment of props.context.resources ?? []) {
      const key = assetIdentityOf(attachment);
      if (!showsAsImage(attachment) || seen.has(key)) continue;
      seen.add(key);
      if (key === assetIdentityOf(ref)) index = list.length;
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
      });
    }
    return { list, index };
  };
  const widthCap = () => props.maxWidth?.() ?? (props.inBubble ? INLINE_REF_BUBBLE_MAX_WIDTH : INLINE_REF_MAX_WIDTH);
  const chipCopy = () => (props.chip ? (props.label ?? "") : undefined);
  const outsideFallbackKey = () => {
    const tid = resolveThread();
    if (!tid) return "";
    return JSON.stringify([
      tid,
      props.raw,
      props.context.workspacePath ?? null,
      props.context.assetWorkspaceId ?? null,
      props.context.recordedOnly ?? false,
    ]);
  };
  effect(() => {
    if (!visible()) return;
    const err = error();
    const tid = resolveThread();
    const key = outsideFallbackKey();
    const session = connection.resourceSession();
    const raw = props.raw;
    const target = !raw.startsWith("suco://") ? linkTarget(raw) : null;
    if (err !== "resource_missing" || !tid || !key || !session?.sameMachine || !target) {
      outsideFallback.set(null);
      return;
    }
    let active = true;
    cleanup(() => {
      active = false;
    });
    const identity = session.identity;
    const valid = deviceCache.capture();
    outsideFallback.set(null);
    void resolveThreadFileFresh(tid, target.path).then(
      (res) => {
        if (!active || !valid() || connection.resourceSession()?.identity !== identity) return;
        if (outsideFallbackKey() !== key || error() !== "resource_missing") return;
        if (res.status === "outside_workspace") {
          outsideFallback.set({ key, absolutePath: res.absolutePath });
        }
      },
      () => {
        /* keep standard resource_missing error pill when fallback resolution fails */
      },
    );
  });
  const localOutsideTarget = () => {
    const tid = resolveThread();
    if (!tid || props.raw.startsWith("suco://")) return null;
    if (!connection.resourceSession()?.sameMachine) return null;
    const target = linkTarget(props.raw);
    if (!target) return null;
    if (error() === "outside_scope") return target;
    const matched = outsideFallback();
    if (error() === "resource_missing" && matched && matched.key === outsideFallbackKey()) {
      return { path: matched.absolutePath, ...(target.line !== undefined ? { line: target.line } : {}) };
    }
    return null;
  };
  const fallbackLocalTarget = () => {
    if (props.raw.startsWith("suco://")) return null;
    return linkTarget(props.raw);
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
                    height: props.chip ? 20 : props.image ? 140 : 48,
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
                        maxWidth={props.maxWidth}
                      />
                    </View>
                  }
                >
                  {(target) => {
                    const display = () => props.label?.trim() || target().path.split("/").pop() || target().path;
                    const fullPath = () => formatFileTargetPath(target());
                    const category = () => fileCategory(target().path);
                    const meta = () => FILE_CATEGORY_META[category()];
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
                            class={`group max-w-[340px] self-start flex-row items-center ${SURFACE.card} border border-border bg-secondary/80 px-2.5 py-2 hover:border-foreground/15 hover:bg-accent`}
                          >
                            <PressSurface
                              accessibilityLabel={fullPath()}
                              class="min-w-0 shrink flex-row items-center gap-1.5 hover:bg-transparent"
                              onPress={openTarget}
                            >
                              <Icon name={meta().icon} size={16} class={`shrink-0 ${meta().color}`} />
                              <Text
                                style={{ userSelect: "none" }}
                                class={`line-clamp-1 min-w-0 shrink ${uiText(13, 500, 17)} text-foreground`}
                              >
                                {display()}
                              </Text>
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
          <View copyText={chipCopy()} style={{ verticalAlign: props.chip ? "middle" : undefined }}>
            <PressSurface
              accessibilityLabel={t("resources.openExternalImage")}
              class="group self-start flex-row items-center gap-1 rounded-full bg-secondary px-3 py-1"
              onPress={() => props.external(props.raw)}
            >
              <Icon name="externalLink" size={16} class="text-link group-hover:text-link-hover" />
              <Text class="text-link group-hover:text-link-hover">{t("resources.openExternalImage")}</Text>
            </PressSurface>
          </View>
        </If>
      }
    >
      {(value) => {
        const name = () => resourceName(value().ref);
        const title = () => props.label || name();
        const metaPath = () => resourceMetaPath(value().ref, value().filePath);
        const category = () => fileCategory(metaPath(), value().mime);
        const meta = () => FILE_CATEGORY_META[category()];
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
                    class={`group min-w-[220px] max-w-[340px] self-start flex-row items-center gap-2.5 ${SURFACE.card} border border-border bg-secondary/80 px-2 py-1.5 hover:border-foreground/15 hover:bg-accent`}
                  >
                    <PressSurface
                      accessibilityLabel={title()}
                      class="min-w-0 grow shrink flex-row items-center gap-2.5 hover:bg-transparent"
                      onPress={(e) => {
                        if (!e.modifiers.shift || !e.clickCount)
                          openAttachment(previewThread(), value().ref, e.modifiers.shift, false, live()?.revision);
                      }}
                    >
                      <View
                        class={`h-[30px] w-[30px] shrink-0 items-center justify-center ${RADIUS.md} ${meta().badgeBg}`}
                      >
                        <Icon name={meta().icon} size={16} class={meta().color} />
                      </View>
                      <View class="min-w-0 shrink gap-0.5">
                        <Text class={`line-clamp-1 ${uiText(13, 500, 17)} text-foreground`}>{title()}</Text>
                        <Text class={`line-clamp-1 ${uiText("xs")} text-muted-foreground`}>{subtitle()}</Text>
                      </View>
                    </PressSurface>
                    <ResourceActionMenu resource={value().ref} live={live()} surface="message_file" />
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
                  <InlineFileLabel label={title()} path={metaPath()} category={category()} maxWidth={widthCap()} />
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
