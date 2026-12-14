// The rows of a conversation: user messages, replies (Markdown), reasoning, tool calls and each turn's
// end. Code blocks use Suco's own renderer (the built-in highlighting costs a native node per token).
import { WorkspaceActionMenu } from "../resources/ResourceActionMenu.tsx";
import { threadWorkspacePath } from "../../stores/orchestrationState.ts";
import { cleanup, Clipboard, computed, effect, keymap, openUrl, reduceMotion, signal, Text, View } from "nsh";
import { Menu as DesktopMenu } from "nsh/desktop";
import {
  Button as BaseButton,
  TextView,
  type TextViewCodeBlock,
  type TextViewCustomNode,
  type TextViewDocument,
  type TextViewMenuItem,
  type TextViewStyles,
} from "nsh/base";
import {
  type ResourceRef,
  HOST_STOP_REASONS,
  type Item,
  type LiveItem,
  type ProviderId,
  type RuntimeRequestRecord,
  shownText,
  type ToolCall,
  type Turn,
} from "@suco/protocol";
import {
  Chevron,
  HOVER_REVEAL,
  Icon,
  IconButton,
  type IconName,
  ProviderIcon,
  ShimmerText,
  ThinkingOrb,
  TooltipText,
} from "../../components/index.ts";
import { modelDisplayName } from "../../stores/modelNames.ts";
import { childNoticeText } from "../../stores/childNotice.ts";
import { displayCommand, toolIconKind, toolIsMono, toolLabel } from "../../stores/toolDisplay.ts";
import { CODE_FOLD_LINES, toolRunning } from "../../stores/conversation.ts";
import { reasoningPreview } from "../../stores/episodes.ts";
import { conversations } from "../../stores/conversations.ts";
import { exactTime, relativeTime } from "../home/time.ts";
import { deviceCache, orchestration, providers } from "../../stores/host.ts";
import {
  CODE_CHUNK_LINES,
  commandIn,
  copyContent,
  documentSelectionSegments,
  messageExtensions,
  messageMarkdown,
  type MessageSegment,
  messageSegments,
  withoutProvider,
} from "./mentions.ts";
import { displayMarkdown } from "./composerText.ts";
import { showToast } from "../../stores/toast.ts";
import { fontSmoothingClass } from "../../stores/ui.ts";
import { openInEditor } from "../../platform/editor.ts";
import { codeFont, codeText, messageText, readingFont, replyParts, replyText, uiText } from "../../platform/fonts.ts";
import { nextTurn, resendModel, turnFinished } from "../../stores/rewind.ts";
import { openFork, openRollback } from "./rewindActions.ts";
import { followUpWith } from "./Composer.tsx";
import { bringBackToMain } from "../side/sideChat.ts";
import {
  EXT_ICON_NODE,
  FILE_CATEGORY_META,
  FILE_REF_NODE,
  type FileCategory,
  formatFileTargetPath,
  linkTarget,
  type MarkdownDocument,
  transformDocument,
} from "./fileLinks.ts";
import { UNTITLED } from "../../stores/sidebarModel.ts";
import { modelName, taskModelLabel } from "./DelegationBlock.tsx";
import { toolRowStatus } from "./requests.ts";
import { SentAttachments } from "./ComposerAttachments.tsx";
import { isImageUrl, MessageImages, openPreview, previewable, showsAsImage } from "./Images.tsx";
import { providerAccent, providerDisplayName, providerSkillPrefix } from "../../stores/providerMeta.ts";
import { codeBlockKey, isToggled, setToggled } from "./expanded.ts";

function chunks(lines: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < lines.length; i += CODE_CHUNK_LINES) out.push(lines.slice(i, i + CODE_CHUNK_LINES).join("\n"));
  return out;
}

/** `owner`: the message it is in, so it stays expanded while the list recycles the message's row. */
export function CodeBlock(props: { block: TextViewCodeBlock; inCard?: boolean; owner?: string }) {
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
          : "gap-1 rounded-lg border border-border bg-muted px-3 py-2"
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
          accessibilityLabel={folded() ? `展开全部 ${lines().length} 行` : "收起"}
          onPress={() => setToggled(key(), !expanded())}
          class="self-start rounded-md px-1 py-0.5 hover:bg-accent"
        >
          <Text class={`${uiText("xs")} text-muted-foreground`}>
            {folded() ? `展开全部 ${lines().length} 行` : "收起"}
          </Text>
        </BaseButton>
      </If>
    </View>
  );
}

const CODE_ACTIONS = [{ id: "copy" }];

/** Localized context menu for web links and selections inside `TextView`. */
export const WEB_LINK_CONTEXT_MENU: TextViewMenuItem[] = [
  { id: "openLink", label: "打开链接" },
  { id: "copyLink", label: "复制链接" },
  { id: "copy", label: "复制" },
];

/** Explicit `TextView` inline styles overriding NSH's built-in link underline. */
const MARKDOWN_STYLES: TextViewStyles = {
  link: { textDecorationLine: "none" },
};

export function markdownStyles(): TextViewStyles {
  return MARKDOWN_STYLES;
}

/** Bounded memo cache of parsed + transformed `TextViewDocument` instances to avoid re-parsing on virtual list recycle or theme change. */
const DOCUMENT_CACHE_MAX = 256;
const documentCache = new Map<string, TextViewDocument>();

export function cachedMarkdownDocument(text: string, files: boolean): TextViewDocument {
  const key = `${files ? "1" : "0"}\0${text}`;
  const cached = documentCache.get(key);
  if (cached) {
    // Refresh recency for simple LRU eviction.
    documentCache.delete(key);
    documentCache.set(key, cached);
    return cached;
  }
  const parsed = TextView.parse(text);
  const transformed = transformDocument(parsed, { files });
  if (documentCache.size >= DOCUMENT_CACHE_MAX) {
    const oldest = documentCache.keys().next().value;
    if (oldest !== undefined) documentCache.delete(oldest);
  }
  documentCache.set(key, transformed);
  return transformed;
}

/** Renders custom inline nodes produced by `transformDocument`: trailing `↗` on external links, and inline file references. */
export function MarkdownCustomNode(props: { node: TextViewCustomNode; folder: string | null }) {
  if (props.node.name === EXT_ICON_NODE) {
    return (
      <View class="pl-[2px] align-middle" style={{ verticalAlign: "middle" }}>
        <Icon name="externalLink" size={12} class="text-link opacity-75" />
      </View>
    );
  }
  if (props.node.name === FILE_REF_NODE) {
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
    const open = () => {
      if (rawUrl && isImageUrl(rawUrl) && previewable(rawUrl)) {
        openPreview([{ src: rawUrl, name: fileNameOf(rawUrl) }], 0);
        return;
      }
      openInEditor(path, props.folder, line);
    };
    return (
      <Text
        role="link"
        copyText={displayLabel}
        accessibilityLabel={copyPath}
        tooltip={copyPath}
        class={`rounded-[4px] px-[2px] text-file hover:bg-file/10 ${mono ? `${codeFont()} ${codeText()}` : readingFont()}`}
        onPress={open}
        onContextMenu={(e) => {
          void DesktopMenu.popup(
            [
              { label: "在编辑器中打开", onSelect: open },
              { label: "复制路径", onSelect: () => copyText(copyPath, null, false) },
            ],
            e.pagePosition,
          );
        }}
      >
        <View class="pr-[3px] align-middle" style={{ verticalAlign: "middle" }}>
          <Icon name={meta.icon} size={12} class={meta.color} />
        </View>
        {base}
        <If when={lineSuffix !== ""}>
          <Text class="tabular-nums opacity-65">{lineSuffix}</Text>
        </If>
      </Text>
    );
  }
  return <Text>{props.node.text ?? ""}</Text>;
}

/** A reply in Markdown. While it streams, code blocks show as plain text and the view only re-reads the tail. */
/**
 * A press on a reply's link: a file (a path in code, or a link to one) opens in the user's editor, relative paths
 * from `folder` (the project the text was written in); anything else opens as a URL.
 */
export function pressLink(url: string, folder: string | null): void {
  const file = linkTarget(url);
  if (file) {
    openInEditor(file.path, folder, file.line);
    return;
  }
  openUrl(url).then(
    ({ opened }) => {
      if (!opened) showToast(`打不开链接：没有可以打开它的应用`, { tone: "error" });
    },
    (error: unknown) =>
      showToast(`打不开链接：${error instanceof Error ? error.message : String(error)}`, { tone: "error" }),
  );
}

/** The file name at the end of a URL's path, to name an image by. */
const fileNameOf = (url: string) => url.split(/[?#]/)[0]!.split("/").pop() || url;

export function Markdown(props: {
  text: string;
  streaming?: boolean;
  inCard?: boolean;
  threadId?: string;
  owner?: string;
}) {
  const folder = () => (props.threadId === undefined ? null : threadFolder(props.threadId));
  const finalizedDoc = computed(() => (props.streaming ? undefined : cachedMarkdownDocument(props.text, true)));
  return (
    <TextView
      markdown={props.streaming ? props.text : undefined}
      document={finalizedDoc()}
      options={{ streaming: props.streaming ?? false }}
      selectable
      links="report"
      contextMenu={WEB_LINK_CONTEXT_MENU}
      onLinkPress={({ url }) =>
        // A linked picture (`[![shot](small.png)](large.png)`) the preview can show opens there, as a picture does.
        isImageUrl(url) && previewable(url)
          ? openPreview([{ src: url, name: fileNameOf(url) }], 0)
          : pressLink(url, folder())
      }
      onImagePress={({ image }) =>
        previewable(image.src)
          ? openPreview([{ src: image.src, name: image.alt || image.title || fileNameOf(image.src) }], 0)
          : pressLink(image.src, folder())
      }
      renderCustom={(node) => <MarkdownCustomNode node={node} folder={folder()} />}
      codeBlockActions={CODE_ACTIONS}
      renderCodeBlock={(block) => <CodeBlock block={block} owner={props.owner} inCard={props.inCard} />}
      class={`text-foreground ${readingFont()}`}
      styles={markdownStyles()}
      classes={{
        ...markdownClasses(),
        ...replyParts(),
        ...(props.inCard ? { code: `${codeFont()} ${codeText()}` } : {}),
        paragraph: `${replyText()} ${readingFont()}`,
        listItemContent: `${replyText()} ${readingFont()}`,
        heading: readingFont(),
        blockquote: readingFont(),
      }}
    />
  );
}

/**
 * Body text (in the size and weight picked for replies), inline code as a grey chip, web links in ocean blue without
 * underline (subtle opacity hover feedback). An ordered list's numbers are of one width (`tabular-nums`, Figtree's
 * `tnum`), so `1.` to `9.` line up. Read in a reactive place: it follows the sizes picked.
 */
export function markdownClasses() {
  return {
    paragraph: replyText(),
    listItemContent: replyText(),
    listMarker: "tabular-nums",
    code: `rounded-[5px] bg-secondary px-[5px] ${codeFont()} ${codeText()}`,
    link: "text-link no-underline hover:opacity-75",
  };
}

/** The commands and skills a provider has, as a message writes them (`/review`, `$deploy`). */
function commandNames(provider: ProviderId | undefined): ReadonlySet<string> {
  const snapshots = providers();
  const commands = snapshots?.find((p) => p.provider === provider)?.commands ?? [];
  const skillPrefix = providerSkillPrefix(provider, snapshots);
  return new Set(commands.map((c) => `${c.kind === "skill" ? skillPrefix : "/"}${c.name}`));
}

/** A picked model in a sent message: its provider's mark and its name. */
function ModelPiece(props: { provider: ProviderId; label: string }) {
  const short = () => withoutProvider(props.label, providerDisplayName(props.provider, providers()));
  return (
    <Text
      copyText={short()}
      class={`font-medium ${providerAccent(props.provider, providers()) === "primary" ? "text-primary" : "text-foreground"}`}
      style={{
        textDecorationLine: "underline",
        textDecorationStyle: "dotted",
        textDecorationThickness: 1.5,
        textUnderlineOffset: 4,
      }}
      accessibilityLabel={props.label}
    >
      <ProviderIcon provider={props.provider} size={14} /> {short()}
    </Text>
  );
}

const SKILL_TAG = "rounded-[5px] bg-primary/10 px-1 font-mono text-[13px] text-primary";

/** A sent message's piece that `messageExtensions` or `transformDocument` produced: external `↗`, picked model, or command. */
function MessagePiece(props: { node: TextViewCustomNode; commands: ReadonlySet<string> }) {
  if (props.node.name === EXT_ICON_NODE) {
    return (
      <View class="pl-[2px] align-middle" style={{ verticalAlign: "middle" }}>
        <Icon name="externalLink" size={12} class="text-link opacity-75" />
      </View>
    );
  }
  const attr = (i: string) => props.node.attributes?.[i] ?? "";
  if (props.node.name === "model") {
    const provider = attr("2") as ProviderId;
    return <ModelPiece provider={provider} label={attr("1").trim() || attr("3")} />;
  }
  const found = commandIn(attr("2"), props.commands);
  const raw = props.node.text ?? "";
  if (!found) return <Text copyText={raw}>{raw}</Text>;
  return (
    <Text copyText={raw}>
      {attr("1")}
      <Text class={SKILL_TAG}>{found.command}</Text>
      {found.rest}
    </Text>
  );
}

/**
 * A sent message, as Markdown: picked models as their mark and name, skills and commands as tags, external HTTP(S) links with trailing `↗` (`files: false` keeps local file paths untouched so `@model`
 * selection offsets remain exact). Its HTML shows as text and `$` as itself (a skill, a price), not a formula.
 */
function MessageText(props: {
  /** The message (or queue entry) it shows: its code blocks keep their state by it. */
  owner: string;
  document: TextViewDocument;
  commands: ReadonlySet<string>;
  threadId: string;
}) {
  return (
    <TextView
      document={props.document}
      options={{ html: false, math: false, images: false }}
      renderCustom={(node) => <MessagePiece node={node} commands={props.commands} />}
      links="report"
      contextMenu={WEB_LINK_CONTEXT_MENU}
      onLinkPress={({ url }) => pressLink(url, threadFolder(props.threadId))}
      codeBlockActions={CODE_ACTIONS}
      renderCodeBlock={(block) => <CodeBlock block={block} owner={props.owner} inCard />}
      class={`text-foreground ${readingFont()}`}
      styles={markdownStyles()}
      classes={{
        paragraph: `${messageText()} ${readingFont()}`,
        listItemContent: `${messageText()} ${readingFont()}`,
        heading: readingFont(),
        blockquote: readingFont(),
        listMarker: markdownClasses().listMarker,
        code: `${codeFont()} ${codeText()}`,
        link: markdownClasses().link,
      }}
    />
  );
}

export function UserMessage(props: {
  /** The message's id (a queued one's entry id). */
  id: string;
  threadId: string;
  text: string;
  references: readonly string[];
  resources: readonly ResourceRef[];
  provider: ProviderId | undefined;
  /** Queued, not sent yet: dimmed. */
  waiting?: boolean;
  fromParent?: boolean;
}) {
  const commands = () => commandNames(props.provider);
  const doc = computed<TextViewDocument>(() => {
    if (shownText(props.text, props.references) === "") return { blocks: [] };
    const md = displayMarkdown(messageMarkdown(props.text, props.references));
    const parsed = TextView.parse(md, { html: false, math: false, images: false }, messageExtensions(commands()));
    return transformDocument(parsed as MarkdownDocument, { files: false }) as TextViewDocument;
  });
  /** What is selected in the bubble, as a copy gives it, and where it starts. */
  const selection = signal<{ text: string; start?: number }>({ text: "" });
  // ⌘C while the bubble has a selection (a text input with the focus keeps its own ⌘C): a selection holding a whole
  // model is copied with what brings it back as a model in the composer, any other as the text it is.
  effect(() => {
    const selected = selection();
    if (selected.text === "") return;
    const unbind = keymap.bind("mod+c", () => {
      const pieces = documentSelectionSegments(doc() as MarkdownDocument, selected, shortName, {
        isCodeBlockExpanded: (block) => isToggled(codeBlockKey(props.id, block)),
        foldLines: CODE_FOLD_LINES,
      });
      copyText(selected.text, pieces && copyContent(pieces, shortName), true);
    });
    cleanup(unbind);
  });
  const hasText = () => shownText(props.text, props.references) !== "";
  const signedAttachments = () => props.fromParent && !hasText();
  return (
    <View class="w-full min-w-0 items-end gap-1.5">
      <If when={!signedAttachments()}>
        <MessageImages images={props.resources.filter(showsAsImage)} dim={props.waiting} />
      </If>
      <If when={hasText() || props.fromParent}>
        <View
          class={`max-w-[78%] min-w-0 gap-1 rounded-2xl px-4 py-[10.5px] ${props.waiting ? "bg-secondary/55" : "bg-secondary"}`}
          style={{ borderBottomRightRadius: 4 }}
        >
          <If when={props.fromParent}>
            <View
              class="self-start flex-row items-center gap-1"
              style={{ userSelect: "none" }}
              accessibilityLabel={fromParentLabel(props.threadId)}
              tooltip={<TooltipText text={fromParentLabel(props.threadId)} />}
            >
              <Icon name="subThread" size={12} class="text-muted-foreground" />
              <Text class={`${uiText("xs", 500)} text-muted-foreground`}>父会话 Agent</Text>
            </View>
          </If>
          <If
            when={hasText()}
            else={
              <>
                <MessageImages images={props.resources.filter(showsAsImage)} dim={props.waiting} align="start" />
                <SentAttachments resources={props.resources} flat />
              </>
            }
          >
            <View
              selectable
              onSelectionChange={({ text, start }) => selection.set({ text, start })}
              class={props.waiting ? "opacity-60" : ""}
            >
              <MessageText owner={props.id} document={doc()} commands={commands()} threadId={props.threadId} />
            </View>
          </If>
        </View>
      </If>
      <If when={!signedAttachments()}>
        <SentAttachments resources={props.resources} />
      </If>
    </View>
  );
}

/**
 * `id`: its item's, so it stays open while the list recycles its row (live or recorded, the same id).
 */
export function Reasoning(props: { id: string; text: string; streaming?: boolean }) {
  const open = () => isToggled(`reasoning:${props.id}`);
  const preview = () => reasoningPreview(props.text, props.streaming === true);
  return (
    <View class="gap-1">
      <BaseButton
        accessibilityLabel={open() ? `收起思考过程：${preview()}` : `展开思考过程：${preview()}`}
        expanded={open()}
        onPress={() => setToggled(`reasoning:${props.id}`, !open())}
        class="group -mx-1.5 max-w-full flex-row items-center gap-2 self-start rounded-md px-1.5 py-[3px] hover:bg-accent"
      >
        <View class="w-4 shrink-0 items-center justify-center">
          <If when={props.streaming} else={<Chevron open={open()} size={12} />}>
            <ThinkingOrb size={16} />
          </If>
        </View>
        {/* Streaming, the orb and a light sweeping across the live summary say it is at work (plain text with reduced motion). */}
        <If
          when={props.streaming && !reduceMotion()}
          else={
            <Text
              class={`line-clamp-1 min-w-0 shrink ${uiText(13, 400, 20)} text-faint group-hover:text-muted-foreground`}
            >
              {preview()}
            </Text>
          }
        >
          <View class="min-w-0 shrink flex-row">
            <ShimmerText
              text={preview()}
              class={`${uiText(13, 400, 20)} text-faint`}
              lightClass={`${uiText(13, 400, 20)} text-foreground`}
            />
          </View>
        </If>
      </BaseButton>
      <If when={open()}>
        <View class="pl-6 pt-0.5">
          <TextView
            markdown={props.text}
            options={{ streaming: props.streaming ?? false }}
            selectable
            class={`text-muted-foreground ${fontSmoothingClass()}`}
            styles={markdownStyles()}
            classes={{
              paragraph: uiText(13, 400, 20),
              listItemContent: uiText(13, 400, 20),
              listMarker: markdownClasses().listMarker,
              code: markdownClasses().code,
              link: markdownClasses().link,
            }}
          />
        </View>
      </If>
    </View>
  );
}

/** A tool call's line: what it did, in plain words (`stores/toolDisplay.ts`), models by their names. */
const toolSummary = (tool: ToolCall): string => toolLabel(tool, { modelName: modelDisplayName });
const toolIcon = (tool: ToolCall): IconName => toolIconKind(tool);

const CHANGE_LABELS = { add: "新建", modify: "修改", delete: "删除", rename: "重命名" } as const;

export function threadFolder(threadId: string): string | null {
  return threadWorkspacePath(orchestration(), threadId);
}

/** The provider of the turn a message went in with (the conversation's may have switched since). */
function turnProvider(threadId: string, turnId: string): ProviderId | undefined {
  const load = conversations().get(threadId);
  const turn = load?.status === "ready" ? load.state.turns.get(turnId) : undefined;
  return turn?.model.provider ?? orchestration().threads.get(threadId)?.model.provider;
}

/** `approval`: the tool's approval, answered right after it (`conversationRows`): the row says how it ended. */
export function ToolCallRow(props: {
  item: Extract<Item, { kind: "tool_call" }>;
  liveOutput: string | null;
  approval?: RuntimeRequestRecord;
}) {
  const open = () => isToggled(`tool:${props.item.id}`);
  const output = () => props.liveOutput ?? props.item.output;
  const running = () => toolRunning(props.item, props.approval);
  const status = computed(() => toolRowStatus(props.item.status, props.approval));
  const ownerTurn = () => {
    const { threadId, turnId } = props.item;
    const load = conversations().get(threadId);
    const turn = load?.status === "ready" ? load.state.turns.get(turnId) : undefined;
    return turn?.threadId === threadId ? turn : undefined;
  };
  const files = () => (props.item.tool.kind === "file_change" ? props.item.tool.changes : []);
  const rawCommand = () => {
    if (props.item.tool.kind !== "command") return null;
    const cmd = displayCommand(props.item.tool);
    return cmd !== "" ? cmd : null;
  };
  // Raw command fallback reads as code; human-readable titles, normalized command actions and other calls use sans font.
  const mono = () => (toolIsMono(props.item.tool) ? "font-mono text-[12.5px]" : uiText(13));
  return (
    <View class="gap-1">
      <BaseButton
        accessibilityLabel={[
          `工具调用：${toolSummary(props.item.tool)}`,
          status().primary?.label,
          status().delivery?.label,
        ]
          .filter(Boolean)
          .join("，")}
        expanded={open()}
        onPress={() => setToggled(`tool:${props.item.id}`, !open())}
        class="group -mx-1.5 flex-row items-center gap-2 rounded-md px-1.5 py-1 hover:bg-accent"
      >
        {/* What kind of tool it is, running or not (the orb is the model thinking's); running, a light sweeping across
            the command says so (the word too with reduced motion). */}
        <Icon name={toolIcon(props.item.tool)} size={16} class="text-faint" />
        <If
          when={running() && !reduceMotion()}
          else={
            <Text class={`line-clamp-1 min-w-0 flex-1 ${mono()} text-muted-foreground group-hover:text-foreground`}>
              {toolSummary(props.item.tool)}
            </Text>
          }
        >
          <View class="min-w-0 flex-1 flex-row">
            <ShimmerText
              text={toolSummary(props.item.tool)}
              class={`${mono()} text-faint`}
              lightClass={`${mono()} text-foreground`}
            />
          </View>
        </If>
        <If when={running() && !reduceMotion() ? null : status().primary}>
          {(s) => <Text class={`shrink-0 ${uiText("xs")} ${s().tone}`}>{s().label}</Text>}
        </If>
        <If when={status().delivery}>
          {(s) => <Text class={`shrink-0 ${uiText("xs")} ${s().tone}`}>{s().label}</Text>}
        </If>
      </BaseButton>
      {/* What the tool showed the agent (a screenshot, an image it looked at): the user sees it too. */}
      <MessageImages tool images={props.item.resources ?? []} align="start" class="ml-6" />
      {/* Opened, what there is to show: command line (when a command), changed files, and output. */}
      <If when={open() && (files().length > 0 || rawCommand() !== null || output() || !props.item.resources?.length)}>
        <View class="ml-6 gap-1.5 rounded-[7px] bg-muted px-2.5 py-2" selectable>
          <If when={rawCommand()}>
            {(cmd) => (
              <Text class="font-mono text-xs leading-[18px] text-foreground">
                <Text class="text-faint">{"$ "}</Text>
                {cmd()}
              </Text>
            )}
          </If>
          <Each of={files()}>
            {(change) => (
              <View class="flex-row items-center gap-2">
                <Text class="flex-1 font-mono text-xs text-muted-foreground">{`${CHANGE_LABELS[change().change]} ${change().path}`}</Text>
                <WorkspaceActionMenu
                  source={{ surface: "tool_file", turn: ownerTurn() }}
                  path={change().path}
                  deleted={change().change === "delete"}
                />
              </View>
            )}
          </Each>
          <View class={rawCommand() !== null || files().length > 0 ? "border-t border-border pt-1.5" : ""}>
            <If
              when={output()}
              else={props.item.resources?.length ? null : <Text class={`${uiText("xs")} text-faint`}>没有输出</Text>}
            >
              {(text) => (
                <Text
                  class={`font-mono text-xs leading-[18px] ${props.item.status === "failed" ? "text-destructive" : "text-muted-foreground"}`}
                >
                  {text()}
                </Text>
              )}
            </If>
          </View>
        </View>
      </If>
    </View>
  );
}

const asKind = <K extends Item["kind"]>(item: Item, kind: K) =>
  item.kind === kind ? (item as Extract<Item, { kind: K }>) : null;

/** Copies a message's text: from Suco's own record, since a selection only reaches the rows shown. */
/** Copies `text`, or `content` (a sent message's text with the HTML that brings its models back when pasted in the
 * composer, `copyContent`) when given. `quiet`: no "已复制" (⌘C says nothing elsewhere either); a failure always says. */
function copyText(text: string, content?: { text: string; html: string } | null, quiet = false) {
  const write = content ? Clipboard.write(content) : Clipboard.writeText(text);
  write.then(
    (result) => {
      if (result === "failed") showToast("复制失败", { tone: "error" });
      else if (!quiet) showToast("已复制");
    },
    () => showToast("复制失败", { tone: "error" }),
  );
}

/** A picked model's name as its bubble shows it after the logo. */
const shortName = (m: Extract<MessageSegment, { kind: "model" }>) =>
  withoutProvider(m.label, providerDisplayName(m.provider, providers()));

/** A side chat ("旁聊"): no rollback or fork in it; its replies go back to the main conversation instead. */
const inSideChat = (threadId: string) => orchestration().threads.get(threadId)?.origin === "side";

/** The icons of the actions under a message (and a queued one). */
export const ACTION_ICON = 16;

/**
 * Under a message, shown on hovering it: copy when it has text. `segments`: a sent message's, so its copy pastes back
 * with its models.
 */
function MessageActions(props: {
  text: string;
  align: "start" | "end";
  segments?: readonly MessageSegment[];
  /** When it was sent, before the actions. */
  at?: number;
  /** More actions, after copy. */
  children?: import("nsh").JSX.Element;
}) {
  const copy = () => copyText(props.text, props.segments && copyContent(props.segments, (m) => `@${m.label}`));
  return (
    <View
      class={`h-7 flex-row items-center gap-1.5 opacity-0 group-hover:opacity-100 ${HOVER_REVEAL} ${props.align === "end" ? "mt-2 justify-end" : "-ml-1.5"}`}
      focusWithinStyle={{ opacity: 1 }}
    >
      <If when={props.at}>{(at) => <Ago at={at()} />}</If>
      <If when={props.text !== ""}>
        <IconButton icon="copy" label="复制" size="sm" iconSize={ACTION_ICON} tooltip onPress={copy} />
      </If>
      {props.children}
    </View>
  );
}

/**
 * Persistent assistant message row shared across streaming (`live`) and recorded (`item`) states so the native
 * `<Markdown>` (`NSTextView`) never unmounts/remounts when streaming completes.
 */
export function AssistantRow(props: {
  id: string;
  threadId: string;
  text: string;
  streaming?: boolean;
  commentary?: boolean;
  end?: Turn;
}) {
  return (
    <View class="group">
      <Markdown text={props.text} threadId={props.threadId} owner={props.id} streaming={props.streaming} />
      <If when={!props.streaming}>
        <If
          when={props.commentary}
          else={
            <If when={props.end} else={<MessageActions text={props.text} align="start" />}>
              {(turn) => <TurnEnd turn={turn()} reply={props.text} />}
            </If>
          }
        >
          <If when={props.end}>{(turn) => <TurnEnd turn={turn()} reply={props.text} />}</If>
        </If>
      </If>
    </View>
  );
}

/**
 * One recorded item. `steeredInto`: a user message that joined this running turn (a steer), marked as
 * seen by its model.
 */
export function ItemRow(props: {
  item: Item;
  liveOutput: string | null;
  end?: Turn;
  commentary?: boolean;
  steeredInto?: Turn;
  approval?: RuntimeRequestRecord;
  /** The turn the item belongs to, when loaded. */
  turn?: Turn;
  /** A user message that joined its turn while it ran, not the one that started it. */
  steered?: boolean;
}) {
  return (
    <View class="group">
      <If when={asKind(props.item, "user_message")}>
        {(m) => (
          <If
            when={m().origin !== "system"}
            else={
              <WakeNotice
                text={m().text}
                taskId={m().taskId}
                references={m().references}
                threadId={m().threadId}
                turnId={m().turnId}
              />
            }
          >
            <View>
              <UserMessage
                fromParent={m().origin === "agent"}
                id={m().id}
                threadId={m().threadId}
                text={m().text}
                references={m().references}
                resources={m().resources}
                provider={turnProvider(m().threadId, m().turnId)}
              />
              <If when={props.steeredInto}>
                {(turn) => (
                  <View class="min-h-[26px] flex-row items-center justify-end gap-1.5 pr-1">
                    <Icon name="check" size={12} class="text-faint" />
                    <Text class={`${uiText(12.5)} text-faint`}>{`${modelDisplayName(turn().model)} 已看到`}</Text>
                  </View>
                )}
              </If>
              {/* A message of resources alone still says when it was sent. */}
              <MessageActions
                text={shownText(m().text, m().references)}
                align="end"
                at={m().createdAt}
                segments={messageSegments(m().text, m().references, new Set())}
              >
                {/* The message that started a finished turn of the user's: edit and resend from before it. */}
                <If
                  when={
                    m().origin === "user" && !props.steered && turnFinished(props.turn) && !inSideChat(m().threadId)
                      ? props.turn
                      : null
                  }
                >
                  {(turn) => (
                    <IconButton
                      icon="pencil"
                      label="编辑并重发"
                      size="sm"
                      iconSize={ACTION_ICON}
                      tooltip
                      onPress={() =>
                        void openRollback(m().threadId, turn().id, {
                          message: m(),
                          modelOverride: resendModel(turn()),
                        })
                      }
                    />
                  )}
                </If>
              </MessageActions>
            </View>
          </If>
        )}
      </If>
      <If when={asKind(props.item, "assistant_message")}>
        {(m) => (
          <AssistantRow
            id={m().id}
            threadId={m().threadId}
            text={m().text}
            commentary={props.commentary}
            end={props.end}
          />
        )}
      </If>
      <If when={asKind(props.item, "reasoning")}>{(m) => <Reasoning id={m().id} text={m().text} />}</If>
      <If when={asKind(props.item, "tool_call")}>
        {(m) => <ToolCallRow item={m()} liveOutput={props.liveOutput} approval={props.approval} />}
      </If>
    </View>
  );
}

/** Who wrote a message a child thread got from the conversation that delegated to it. */
function fromParentLabel(threadId: string): string {
  const state = orchestration();
  const parentId = state.threads.get(threadId)?.parentThreadId;
  const parent = parentId ? state.threads.get(parentId) : undefined;
  return parent ? `来自「${parent.title || UNTITLED}」的 Agent` : "来自父会话的 Agent";
}

/**
 * What a message from Suco about a child conversation with no task says: the child it references, by name,
 * reporting (`report_to_parent`) or synced before reports replaced that.
 */
export function childNotice(text: string, references: readonly string[]): string {
  const child = references[0] ? orchestration().threads.get(references[0]) : undefined;
  return childNoticeText(text, child ? child.title || UNTITLED : undefined);
}

/**
 * A wake-up: Suco told this conversation's agent that a delegated task is back. Shown as a
 * line, not as the user's message: "X 已交回，Y 继续".
 */
export function WakeNotice(props: {
  text: string;
  taskId: string | null;
  references: readonly string[];
  threadId: string;
  turnId: string;
}) {
  const text = () => {
    // No task: a child conversation reported here, or the user synced one before reports, the one it references.
    if (props.taskId === null) return childNotice(props.text, props.references);
    const task = orchestration().tasks.get(props.taskId);
    if (!task) return "委派任务已交回";
    if (task.status === "denied") return `已拒绝委派「${task.title}」`;
    // The model of the turn this wake-up started, not the conversation's model now (it may have switched since).
    const load = conversations().get(props.threadId);
    const turn = load?.status === "ready" ? load.state.turns.get(props.turnId) : undefined;
    const next = turn ? `，${modelName(turn.model)} 继续` : "";
    return `${taskModelLabel(task)} 已交回「${task.title}」${next}`;
  };
  return (
    <View class="flex-row items-start gap-2 py-1">
      {/* On the first line when the text wraps (a narrow window). */}
      <View class="h-4 w-4 shrink-0 items-center justify-center">
        <Icon name="back" size={12} class="text-faint" />
      </View>
      <Text class={`min-w-0 flex-1 ${uiText("xs", 400, 16)} text-faint`}>{text()}</Text>
    </View>
  );
}

/** Text still streaming. */
export function LiveRow(props: { live: LiveItem }) {
  return (
    <If
      when={props.live.kind === "reasoning"}
      else={<Markdown text={props.live.text} threadId={props.live.threadId} owner={props.live.itemId} streaming />}
    >
      <Reasoning id={props.live.itemId} text={props.live.text} streaming />
    </If>
  );
}

/** An interrupted turn's line: the Host's own reasons in the app's words, anything else as it came. */
function stoppedText(turn: Turn): string {
  const name = providerDisplayName(turn.model.provider, providers());
  if (turn.error === HOST_STOP_REASONS.forceStopped) return `已停止：${name} 超时未确认，已强制停止`;
  if (turn.error === HOST_STOP_REASONS.providerRestarted) return `已停止：因另一个会话强制停止，${name} 已重启`;
  return turn.error ? `已停止：${turn.error}` : "已停止";
}

/**
 * A finished turn's end: what went wrong or why it stopped, always; its actions (copy the reply it ends
 * with, fork, rollback) and how long ago it ended, on hovering the reply (`reply`) or this row.
 */
export function TurnEnd(props: { turn: Turn; reply?: string }) {
  // The turn after this one, when loaded: "回滚到此处" keeps this turn and drops it and everything after.
  const after = computed(() => {
    const load = conversations().get(props.turn.threadId);
    return load?.status === "ready" ? nextTurn(load.state.turns.values(), props.turn) : undefined;
  });
  return (
    // Its own row hovers by itself; under a reply, the reply's row does.
    <View class={`gap-1 pb-2 ${props.reply === undefined ? "group" : ""}`}>
      <If when={props.turn.status === "failed"}>
        <View class="rounded-lg border border-border px-3 py-2" selectable>
          <Text class={`${uiText("sm")} text-destructive`}>
            {props.turn.error ? `出错了：${props.turn.error}` : "出错了"}
          </Text>
        </View>
      </If>
      <If when={props.turn.status === "interrupted"}>
        <Text class={`${uiText("xs")} text-faint`}>{stoppedText(props.turn)}</Text>
      </If>
      <If when={props.turn.undoneAt !== null}>
        <Text class={`${uiText("xs")} text-faint`}>已撤销本回合改动</Text>
      </If>
      <View class="-ml-1.5 h-7 flex-row items-center gap-1.5">
        {/* A guest's reply: the next message goes to it too, straight, not through the conversation's
            model. Shown without hovering: it is how the user goes on with that model. */}
        <If when={props.turn.guest}>
          {(guest) => (
            <BaseButton
              accessibilityLabel="追问它"
              onPress={() => followUpWith(props.turn.threadId, guest().model)}
              class="h-7 flex-row items-center gap-1 rounded-md px-1.5 hover:bg-accent"
            >
              <Icon name="reply" size={12} class="text-muted-foreground" />
              <Text class={`${uiText("xs")} text-muted-foreground`}>追问它</Text>
            </BaseButton>
          )}
        </If>
        <View
          class={`h-7 flex-row items-center gap-1.5 opacity-0 group-hover:opacity-100 ${HOVER_REVEAL}`}
          focusWithinStyle={{ opacity: 1 }}
        >
          <If when={props.reply}>
            {(text) => (
              <IconButton
                icon="copy"
                label="复制"
                size="sm"
                iconSize={ACTION_ICON}
                tooltip
                onPress={() => copyText(text())}
              />
            )}
          </If>
          <If
            when={inSideChat(props.turn.threadId)}
            else={
              <IconButton
                icon="branch"
                label="从此处分叉"
                size="sm"
                iconSize={ACTION_ICON}
                tooltip
                onPress={() => openFork(props.turn.threadId, props.turn.id)}
              />
            }
          >
            <If when={props.reply?.trim() ? props.reply : null}>
              {(text) => (
                <IconButton
                  icon="steer"
                  label="带回主对话"
                  size="sm"
                  iconSize={ACTION_ICON}
                  tooltip
                  onPress={() => void bringBackToMain(props.turn.threadId, text())}
                />
              )}
            </If>
          </If>
          <If when={!inSideChat(props.turn.threadId) ? after() : null}>
            {(next) => (
              <IconButton
                icon="back"
                label="回滚到此处"
                size="sm"
                iconSize={ACTION_ICON}
                tooltip
                onPress={() => void openRollback(props.turn.threadId, next().id)}
              />
            )}
          </If>
          {/* The tokens it used are the overview's (the context section), not every reply's. */}
          <If when={props.turn.completedAt}>{(at) => <Ago at={at()} />}</If>
        </View>
      </View>
    </View>
  );
}

/** Now, to the half minute: what "3 分钟前" counts from. */
const now = signal(Date.now());
setInterval(() => now.set(Date.now()), 30_000);

/** When something happened, as the lists say it ("3 分钟前"); the date and time on hover and for screen readers. */
function Ago(props: { at: number }) {
  return (
    <View
      accessibilityLabel={exactTime(props.at, now())}
      tooltip={<TooltipText text={exactTime(props.at, now())} />}
      class="px-1"
    >
      <Text class={`${uiText("xs")} text-faint`}>{relativeTime(props.at, now())}</Text>
    </View>
  );
}

deviceCache.onClear(() => {
  documentCache.clear();
});
