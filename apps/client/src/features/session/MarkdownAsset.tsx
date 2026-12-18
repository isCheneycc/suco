import { contentVisible } from "../../platform/visibility.ts";
import { cleanup, effect, signal, Text, View } from "nsh";
import {
  resourceContentPath,
  resourceName,
  assetIdentityOf,
  type ResolvedAssetItem,
  type ResourceRef,
} from "@suco/protocol";
import { connection } from "../../services/host.ts";
import { deviceCache } from "../../stores/host.ts";
import { createClientAssets } from "../../stores/assets.ts";
import { t } from "../../platform/i18n.ts";
import { readingFont, uiText } from "../../platform/fonts.ts";
import { Icon, PressSurface } from "../../components/index.ts";
import { ResourceActionMenu } from "../resources/ResourceActionMenu.tsx";
import { openAttachment } from "../workbench/openFile.ts";
import { FILE_CATEGORY_META, fileCategory, fileFormatLabel, resourceMetaPath } from "./fileLinks.ts";
import { ImageThumb, openPreview, showsAsImage, sizeText, type PreviewImage } from "./Images.tsx";

const assets = createClientAssets((params) => connection.request("assets.resolve", params));
deviceCache.onClear(() => assets.clear());
export interface MarkdownContext {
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
export function MarkdownAsset(props: {
  context: MarkdownContext;
  raw: string;
  label?: string;
  chip?: boolean;
  /** True when rendered for Markdown image syntax (`![alt](src)`), sizing the resolving skeleton to match. */
  image?: boolean;
  /** True when rendered as a compact inline chip inside a user message bubble. */
  inBubble?: boolean;
  external: (url: string) => void;
}) {
  const result = signal<ResolvedAssetItem | null>(null);
  const retry = signal(0);
  const thread = () => props.context.previewThreadId ?? props.context.threadId ?? "";
  const visible = contentVisible();
  let previousKey = "";
  effect(() => {
    if (!visible()) return;
    retry();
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
  const pin = (ref: ResourceRef) => openAttachment(thread(), ref, true, true, live()?.revision);
  const gallery = (ref: ResourceRef) => {
    const list: PreviewImage[] = [];
    const seen = new Set<string>();
    let index = -1;
    for (const attachment of props.context.resources ?? []) {
      const key = assetIdentityOf(attachment);
      if (!showsAsImage(attachment) || seen.has(key)) continue;
      seen.add(key);
      if (key === assetIdentityOf(ref)) index = list.length;
      list.push({ attachment, threadId: thread(), tool: true });
    }
    if (index < 0) {
      index = list.length;
      list.push({ attachment: ref, threadId: thread(), tool: true, live: live(), filePath: resolved()?.filePath });
    }
    return { list, index };
  };
  const chipCopy = () => (props.chip ? (props.label ?? "") : undefined);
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
                      ? `rounded-[5px] ${props.inBubble ? "bg-background/60" : "bg-secondary"}`
                      : "self-start rounded-[10px] bg-secondary"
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
                <View copyText={chipCopy()} style={{ verticalAlign: props.chip ? "middle" : undefined }}>
                  <PressSurface
                    disabled={reason() === "outside_scope"}
                    accessibilityLabel={t("common.retry")}
                    class="self-start flex-row items-center gap-2 rounded-md bg-secondary px-2 py-1"
                    onPress={() => retry.set(retry() + 1)}
                  >
                    <Text class="text-sm text-muted-foreground">{t(`resources.reasons.${reason()}`)}</Text>
                    <If when={reason() !== "outside_scope"}>
                      <Text class="text-sm text-link">{t("common.retry")}</Text>
                    </If>
                  </PressSurface>
                </View>
              )}
            </If>
          }
        >
          <View copyText={chipCopy()} style={{ verticalAlign: props.chip ? "middle" : undefined }}>
            <PressSurface
              accessibilityLabel={t("resources.openExternalImage")}
              class="self-start flex-row items-center gap-1 rounded-full bg-secondary px-3 py-1"
              onPress={() => props.external(props.raw)}
            >
              <Icon name="externalLink" size={16} />
              <Text class="text-link">{t("resources.openExternalImage")}</Text>
            </PressSurface>
          </View>
        </If>
      }
    >
      {(value) => {
        const name = () => resourceName(value().ref);
        const title = () => props.label || name();
        const metaPath = () => resourceMetaPath(value().ref, value().filePath);
        const meta = () => FILE_CATEGORY_META[fileCategory(metaPath(), value().mime)];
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
                        openAttachment(thread(), value().ref, true, false, live()?.revision);
                    }}
                    class="group min-w-[220px] max-w-[340px] self-start flex-row items-center gap-2.5 rounded-[10px] border border-border bg-secondary/80 px-2.5 py-2 hover:border-foreground/15 hover:bg-accent"
                  >
                    <PressSurface
                      accessibilityLabel={title()}
                      class="min-w-0 grow shrink flex-row items-center gap-2.5 hover:bg-transparent"
                      onPress={(e) => {
                        if (!e.modifiers.shift || !e.clickCount)
                          openAttachment(thread(), value().ref, e.modifiers.shift, false, live()?.revision);
                      }}
                    >
                      <View
                        class={`h-[30px] w-[30px] shrink-0 items-center justify-center rounded-lg ${meta().badgeBg}`}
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
                  copyText={title()}
                  style={{
                    userSelect: "none",
                    verticalAlign: "middle",
                    translate: props.inBubble ? [0, -1.5] : undefined,
                  }}
                  onMouseUp={(e) => {
                    if (e.button === "left" && e.modifiers.shift)
                      openAttachment(thread(), value().ref, true, false, live()?.revision);
                  }}
                  class={
                    props.inBubble
                      ? "group h-[21px] max-w-[240px] min-w-0 flex-row items-center rounded-[5px] border border-border bg-background/75 px-[6px] hover:border-foreground/20 hover:bg-background"
                      : "group flex-row items-center px-[2px]"
                  }
                >
                  <PressSurface
                    accessibilityLabel={title()}
                    class="min-w-0 shrink flex-row items-center gap-1 hover:bg-transparent"
                    onPress={(e) => {
                      if (!e.modifiers.shift || !e.clickCount)
                        openAttachment(thread(), value().ref, e.modifiers.shift, false, live()?.revision);
                    }}
                  >
                    <Icon name={meta().icon} size={12} class={`shrink-0 ${meta().color}`} />
                    <Text
                      style={{ userSelect: "none" }}
                      class={
                        props.inBubble
                          ? `line-clamp-1 min-w-0 shrink text-foreground ${readingFont()}`
                          : `line-clamp-1 min-w-0 shrink text-file group-hover:text-foreground ${readingFont()}`
                      }
                    >
                      {title()}
                    </Text>
                  </PressSurface>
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
