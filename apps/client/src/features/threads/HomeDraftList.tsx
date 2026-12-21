// Unsent new-session drafts (up to 3) pinned at the top of the sidebar, above the session list.
// Clicking a card reopens that draft with its text, attachments, model, reasoning effort, permission mode,
// project, and worktree selection intact; hover `×` or right-click discards it with one-click Undo.
import { signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { HOVER_REVEAL, Icon, IconButton, MenuRow, RowContextMenu } from "../../components/index.ts";
import { uiText } from "../../platform/fonts.ts";
import {
  activeHomeDraftId,
  discardHomeDraft,
  homeComposerKey,
  homeDraftProjectId,
  parkedHomeDrafts,
} from "../../platform/homeDrafts.ts";
import { t, tp } from "../../platform/i18n.ts";
import { homeDraftPreviewText, type HomeDraft } from "../../stores/homeDrafts.ts";
import { orchestration } from "../../stores/host.ts";
import { mainView, openHomeDraft } from "../../stores/ui.ts";
import { attachmentsOf, type PendingAttachment } from "../session/ComposerAttachments.tsx";
import { showsAsImage } from "../session/Images.tsx";

const IMAGE_NAME = /\.(png|jpe?g|gif|webp)$/i;
const isImageAttachment = (entry: PendingAttachment) =>
  entry.status === "ready" ? showsAsImage(entry.attachment) : IMAGE_NAME.test(entry.name);

function HomeDraftCard(props: { draft: HomeDraft }) {
  const hovered = signal(false);
  const selected = () => mainView().kind === "home" && activeHomeDraftId() === props.draft.id;
  const projectName = () => {
    const id = homeDraftProjectId(props.draft.id);
    return id ? (orchestration().projects.get(id)?.name ?? t("common.noProject")) : t("common.noProject");
  };
  const attachments = () => attachmentsOf(homeComposerKey(props.draft.id));
  const textPreview = () => homeDraftPreviewText(props.draft.text);
  const isAttachmentOnly = () => textPreview() === "" && attachments().length > 0;
  const preview = () => {
    const text = textPreview();
    if (text) return text;
    const list = attachments();
    if (list.length === 0) return t("session.untitled");
    if (list.every(isImageAttachment)) {
      return tp("sidebar.draftImageCount.one", "sidebar.draftImageCount.other", list.length);
    }
    if (list.length === 1) return list[0]!.name;
    return tp("sidebar.draftAttachmentCount.one", "sidebar.draftAttachmentCount.other", list.length);
  };

  return (
    <RowContextMenu
      resetKey={props.draft.id}
      trigger={
        <View class="group relative" onMouseEnter={() => hovered.set(true)} onMouseLeave={() => hovered.set(false)}>
          <Button
            accessibilityLabel={t("sidebar.openUnsentSession", { preview: preview(), project: projectName() })}
            selected={selected()}
            onPress={() => openHomeDraft(props.draft.id)}
            class={`w-full justify-center gap-0.5 rounded-lg corner-squircle border px-2.5 py-1.5 ${
              selected()
                ? "border-sidebar-border bg-sidebar-accent"
                : hovered()
                  ? "border-sidebar-border/80 bg-sidebar-accent/60"
                  : "border-sidebar-border/70 bg-card/70"
            }`}
          >
            <View class="min-w-0 flex-row items-center gap-1.5 pr-5">
              <Icon name="edit" size={12} class="shrink-0 text-faint" />
              <Text class={`min-w-0 shrink line-clamp-1 ${uiText("xs")} text-muted-foreground`}>{projectName()}</Text>
              <If when={!isAttachmentOnly() && attachments().length > 0}>
                <View class="shrink-0 flex-row items-center gap-0.5">
                  <Icon name="attach" size={12} class="text-faint" />
                  <Text class={`${uiText(11, 400, 14)} tabular-nums text-faint`}>{String(attachments().length)}</Text>
                </View>
              </If>
            </View>
            <View class="min-w-0 flex-row items-center gap-1">
              <If when={isAttachmentOnly()}>
                <Icon name="attach" size={12} class="shrink-0 text-faint" />
              </If>
              <Text
                class={`min-w-0 flex-1 line-clamp-1 ${uiText("sm")} ${
                  selected()
                    ? "text-sidebar-foreground"
                    : isAttachmentOnly()
                      ? "text-muted-foreground"
                      : "text-sidebar-foreground/90"
                }`}
              >
                {preview()}
              </Text>
            </View>
          </Button>
          <View
            style={{ pointerEvents: "box-none" }}
            class={`absolute right-1 top-1 ${hovered() ? "opacity-100" : "opacity-0 group-hover:opacity-100"} ${HOVER_REVEAL}`}
          >
            <IconButton
              icon="close"
              size="2xs"
              iconSize={12}
              label={t("sidebar.discardDraftNamed", { preview: preview() })}
              tooltip={t("sidebar.discardDraft")}
              tooltipPlacement="right"
              onPress={() => discardHomeDraft(props.draft.id)}
              class="hover:bg-foreground/10 hover:text-foreground"
            />
          </View>
        </View>
      }
    >
      <MenuRow
        label={t("sidebar.discardDraft")}
        icon="trash"
        destructive
        onSelect={() => discardHomeDraft(props.draft.id)}
      />
    </RowContextMenu>
  );
}

export function HomeDraftList() {
  return (
    <If when={parkedHomeDrafts().length > 0}>
      <View
        accessibilityLabel={t("sidebar.unsentSessions")}
        class="shrink-0 gap-1.5 border-b border-sidebar-border px-2 pb-2.5 pt-1"
      >
        <Each of={parkedHomeDrafts()} key={(draft) => draft.id}>
          {(draft) => <HomeDraftCard draft={draft()} />}
        </Each>
      </View>
    </If>
  );
}
