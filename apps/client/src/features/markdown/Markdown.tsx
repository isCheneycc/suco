// Shared Markdown renderer, code block view, link handling, and inline file-reference nodes.
// Intentionally zero dependencies on `Composer`, `sideChat`, `DelegationBlock`, `ApprovalDock`, or `Message`.
import { cleanup, computed, type JSX, openUrl, type PressEvent, Text, View } from "nsh";
import {
  Button as BaseButton,
  TextView,
  type TextViewCodeBlock,
  type TextViewCustomNode,
  type TextViewMenuItem,
} from "nsh/base";
import { Icon, RADIUS, TooltipText } from "../../components/index.ts";
import { openInEditor } from "../../platform/editor.ts";
import {
  bulletFont,
  codeFont,
  codeText,
  readingFont,
  replyListMarker,
  replyParts,
  replyText,
  uiBodyFont,
  uiText,
} from "../../platform/fonts.ts";
import { t } from "../../platform/i18n.ts";
import { contentVisible } from "../../platform/visibility.ts";
import { connection } from "../../services/host.ts";
import { CODE_FOLD_LINES } from "../../stores/conversation.ts";
import { conversations } from "../../stores/conversations.ts";
import {
  ASSET_CARD_NODE,
  ASSET_CHIP_NODE,
  FILE_CATEGORY_META,
  FILE_REF_NODE,
  type FileCategory,
  formatFileTargetPath,
  linkTarget,
} from "../../stores/fileLinks.ts";
import { orchestration } from "../../stores/host.ts";
import { CODE_CHUNK_LINES } from "../../stores/mentions.ts";
import { threadWorkspacePath } from "../../stores/orchestrationState.ts";
import { showToast } from "../../stores/toast.ts";
import { markdownListFontClasses } from "../../stores/typography.ts";
import { codeBlockKey, isToggled, setToggled } from "../session/expanded.ts";
import { isImageUrl, openPreview, previewable } from "../session/Images.tsx";
import { openInlineFileContextMenu } from "../workbench/fileMenu.ts";
import { openResolvedFile } from "../workbench/openFile.ts";
import { cachedMarkdownDocument } from "./documentCache.ts";
import { MarkdownAsset, type MarkdownContext } from "./MarkdownAsset.tsx";

export const CODE_ACTIONS = [{ id: "copy" }];

function chunks(lines: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < lines.length; i += CODE_CHUNK_LINES) out.push(lines.slice(i, i + CODE_CHUNK_LINES).join("\n"));
  return out;
}

/** `owner`: the message it is in, so it stays expanded while the list recycles the message's row. */
export function CodeBlock(props: { block: TextViewCodeBlock; inCard?: boolean; owner?: string; threadId?: string }) {
  const key = () => codeBlockKey(props.owner ?? "", props.block);
  const expanded = () => isToggled(key());
  const lines = () => props.block.code.split("\n");
  const folded = () => !expanded() && lines().length > CODE_FOLD_LINES;
  const shown = () => (folded() ? lines().slice(0, CODE_FOLD_LINES) : lines());
  return (
    <View
      class={
        props.inCard
          ? "gap-1 border-t border-border/70 py-2"
          : `gap-1 ${RADIUS.lg} border border-border bg-muted px-3 py-2`
      }
    >
      <If when={props.block.language}>
        {(language) => <Text class={`${uiText("xs")} text-faint`}>{language()}</Text>}
      </If>
      <Each of={chunks(shown())}>
        {(chunk) => <Text class={`${codeFont()} ${codeText()} text-foreground`}>{chunk()}</Text>}
      </Each>
      <If when={lines().length > CODE_FOLD_LINES}>
        <BaseButton
          accessibilityLabel={
            folded() ? t("session.expandAllLines", { count: lines().length }) : t("overview.collapse")
          }
          onPress={() => setToggled(key(), !expanded(), props.threadId)}
          class={`self-start ${RADIUS.md} px-1 py-0.5 hover:bg-accent`}
        >
          <Text class={`${uiText("xs")} text-muted-foreground`}>
            {folded() ? t("session.expandAllLines", { count: lines().length }) : t("overview.collapse")}
          </Text>
        </BaseButton>
      </If>
    </View>
  );
}

/** Localized context menu for web links and selections inside `TextView`. */
export function webLinkContextMenu(): TextViewMenuItem[] {
  return [
    { id: "openLink", label: t("dock.openLink") },
    { id: "copyLink", label: t("message.copyLink") },
    { id: "copy", label: t("message.copy") },
  ];
}

export function threadFolder(threadId: string): string | null {
  return threadWorkspacePath(orchestration(), threadId);
}

/** The file name at the end of a URL's path, to name an image by. */
export const fileNameOf = (url: string) => url.split(/[?#]/)[0]!.split("/").pop() || url;

/**
 * A press on a reply's link: a file (a path in code, or a link to one) opens in the user's editor, relative paths
 * from `folder` (the project the text was written in); anything else opens as a URL.
 */
export function pressLink(url: string, folder: string | null, threadId?: string): void {
  if (/^suco:/i.test(url)) return;
  const file = linkTarget(url);
  if (file) {
    if (threadId) {
      void openResolvedFile(threadId, file.path, { line: file.line });
      return;
    }
    if (connection.resourceSession()?.sameMachine) void openInEditor(file.path, folder, file.line);
    else showToast(t("message.cannotLocateWorkspace"), { tone: "error" });
    return;
  }
  if (/^file:/i.test(url)) return;
  openUrl(url).then(
    ({ opened }) => {
      if (!opened) showToast(t("message.openLinkNoApp"), { tone: "error" });
    },
    (error: unknown) =>
      showToast(t("dock.openLinkFailed", { error: error instanceof Error ? error.message : String(error) }), {
        tone: "error",
      }),
  );
}

/** Renders inline file references produced by `transformDocument`. */
export function MarkdownCustomNode(props: {
  node: TextViewCustomNode;
  folder: string | null;
  threadId?: string;
  /** Compact bordered chip styling used inside user message bubbles. */
  inBubble?: boolean;
}) {
  if (props.node.name === FILE_REF_NODE) {
    const active = contentVisible();
    let mounted = true;
    cleanup(() => {
      mounted = false;
    });
    const attrs = props.node.attributes ?? {};
    const path = attrs.path ?? props.node.text ?? "";
    const line = attrs.line && attrs.line !== "" ? Number(attrs.line) : undefined;
    const category = (
      attrs.category && Object.hasOwn(FILE_CATEGORY_META, attrs.category) ? attrs.category : "file"
    ) as FileCategory;
    const meta = FILE_CATEGORY_META[category];
    const base = attrs.base ?? props.node.text ?? path;
    const lineSuffix = attrs.lineSuffix ?? "";
    const mono = attrs.mono === "1";
    const rawUrl = attrs.rawUrl;
    const displayLabel = `${base}${lineSuffix}`;
    const copyPath = formatFileTargetPath(line !== undefined ? { path, line } : { path });
    const open = (event?: PressEvent, pinned = false) => {
      if (rawUrl && isImageUrl(rawUrl) && previewable(rawUrl)) {
        openPreview([{ src: rawUrl, name: fileNameOf(rawUrl) }], 0);
        return;
      }
      if (props.threadId) {
        void openResolvedFile(props.threadId, path, { event, line, pinned });
        return;
      }
      if (connection.resourceSession()?.sameMachine) void openInEditor(path, props.folder, line);
      else showToast(t("message.cannotLocateWorkspace"), { tone: "error" });
    };
    const openContextMenu = (pagePosition: { x: number; y: number }) =>
      openInlineFileContextMenu({
        path,
        line,
        folder: props.folder,
        threadId: props.threadId,
        pagePosition,
        isCurrent: () => mounted && active(),
      });
    return (
      <View
        focusable
        role="link"
        copyText={displayLabel}
        accessibilityLabel={copyPath}
        tooltip={copyPath ? <TooltipText text={copyPath} /> : undefined}
        class={
          props.inBubble
            ? "group h-[21px] max-w-[240px] min-w-0 cursor-pointer flex-row items-center gap-1 rounded-sm border border-border bg-background/75 px-[6px] hover:border-foreground/20 hover:bg-background"
            : "group cursor-pointer flex-row items-center px-[2px]"
        }
        style={props.inBubble ? { verticalAlign: "middle", translate: [0, -1.5] } : undefined}
        onMouseUp={(e) => {
          if (e.button === "left" && e.modifiers.shift) open(undefined, true);
        }}
        onPress={(e) => {
          if (!e.modifiers.shift || !e.clickCount) open(e);
        }}
        onContextMenu={(e) => {
          void openContextMenu({ x: e.pagePosition.x, y: e.pagePosition.y });
        }}
      >
        <Icon
          name={meta.icon}
          size={12}
          class={`${meta.color} align-middle ${props.inBubble ? "shrink-0" : "mr-[3px]"}`}
        />
        <Text
          style={{ userSelect: "none" }}
          class={`cursor-pointer ${
            props.inBubble
              ? `line-clamp-1 min-w-0 shrink text-foreground ${mono ? `${codeFont()} ${codeText()}` : readingFont()}`
              : `text-file group-hover:text-file-hover ${mono ? `${codeFont()} ${codeText()}` : readingFont()}`
          }`}
        >
          {base}
          <If when={lineSuffix !== ""}>
            <Text class="tabular-nums opacity-65">{lineSuffix}</Text>
          </If>
        </Text>
      </View>
    );
  }
  return <Text>{props.node.text ?? ""}</Text>;
}

/**
 * Body text (in the size and weight picked for replies), inline code as a grey chip, web links in semantic `link`
 * color with `link-hover` and a dotted underline on hover. List markers match the body size and line height, one weight step
 * bolder, with tabular digits (`tabular-nums`, Figtree's `tnum`) so `1.` to `9.` line up; unordered list markers
 * inherit bundled Katagami Mono (`•`, `◦`, `▪`) while ordered lists and prose blocks keep `bodyFont`.
 * Read in a reactive place: it follows the sizes and weights picked.
 */
export function markdownClasses(bodyFont = uiBodyFont()) {
  return {
    ...markdownListFontClasses(bodyFont, bulletFont()),
    paragraph: `${replyText()} ${bodyFont}`,
    listItemContent: replyText(),
    listMarker: replyListMarker(),
    code: `rounded-sm bg-secondary px-[5px] ${codeFont()} ${codeText()}`,
    link: "cursor-pointer text-link no-underline decoration-dotted underline-offset-5 decoration-link hover:text-link-hover hover:decoration-link-hover hover:underline",
  };
}

const external = (url: string) => pressLink(url, null);

export interface MarkdownProps extends MarkdownContext {
  owner?: string;
  inCard?: boolean;
  folder?: string | null;
  /** Optional custom-node override hook; return a non-null element to intercept before default rendering. */
  renderCustomNode?: (node: TextViewCustomNode) => JSX.Element | null;
}

/** A reply or rich note in Markdown. While streaming, code blocks show as plain text and the view only re-reads the tail. */
export function Markdown(props: MarkdownProps) {
  const folder = () =>
    props.folder !== undefined ? props.folder : props.threadId === undefined ? null : threadFolder(props.threadId);
  const context = computed(() => {
    const load = props.threadId && props.owner ? conversations().get(props.threadId) : null;
    const item = load?.status === "ready" && props.owner ? load.state.items.get(props.owner) : undefined;
    const message = item?.kind === "assistant_message" ? item : undefined;
    const turnId = props.turnId ?? message?.turnId;
    const workspaceId = turnId && load?.status === "ready" ? load.state.turns.get(turnId)?.workspaceId : undefined;
    return {
      sourceThreadId: props.threadId,
      threadId: props.threadId ?? props.previewThreadId,
      turnId,
      assetWorkspaceId: props.assetWorkspaceId,
      previewThreadId: props.previewThreadId,
      workspacePath:
        props.workspacePath ?? (workspaceId ? orchestration().workspaces.get(workspaceId)?.path : folder()),
      recordedOnly: props.recordedOnly,
      text: props.text,
      streaming: props.streaming,
      resources: props.resources ?? message?.resources,
      assetTargets: props.assetTargets ?? message?.assetTargets,
    };
  });

  const finalizedDoc = computed(() => (props.streaming ? undefined : cachedMarkdownDocument(props.text, true)));
  const replyClasses = () => {
    const reading = readingFont();
    const parts = replyParts();
    return {
      ...markdownClasses(reading),
      ...parts,
      ...(props.inCard ? { code: `${codeFont()} ${codeText()}` } : {}),
      table: `${parts.table} ${reading}`,
    };
  };
  return (
    <TextView
      markdown={props.streaming ? props.text : undefined}
      document={finalizedDoc()}
      options={{ streaming: props.streaming ?? false }}
      selectable
      links="report"
      contextMenu={webLinkContextMenu()}
      onLinkPress={({ url }) =>
        // A linked picture (`[![shot](small.png)](large.png)`) the preview can show opens there, as a picture does.
        isImageUrl(url) && previewable(url)
          ? openPreview([{ src: url, name: fileNameOf(url) }], 0)
          : pressLink(url, folder(), props.threadId)
      }
      renderImage={(image) => (
        <MarkdownAsset image raw={image.src} label={image.alt} context={context()} external={external} />
      )}
      renderCustom={(node) => {
        const custom = props.renderCustomNode?.(node);
        if (custom !== null && custom !== undefined) return custom;
        return node.name === ASSET_CARD_NODE ? (
          <View class={readingFont()}>
            <MarkdownAsset
              raw={node.attributes?.rawUrl ?? ""}
              label={node.text}
              context={context()}
              external={external}
            />
          </View>
        ) : node.name === ASSET_CHIP_NODE ? (
          <MarkdownAsset
            raw={node.attributes?.rawUrl ?? ""}
            label={node.text}
            chip
            context={context()}
            external={external}
          />
        ) : (
          <MarkdownCustomNode node={node} folder={folder()} threadId={props.threadId} />
        );
      }}
      codeBlockActions={CODE_ACTIONS}
      renderCodeBlock={(block) => (
        <CodeBlock block={block} owner={props.owner} inCard={props.inCard} threadId={props.threadId} />
      )}
      class={`text-foreground ${readingFont()}`}
      classes={replyClasses()}
    />
  );
}
