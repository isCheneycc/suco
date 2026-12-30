// Shared on-demand loading, error/permission feedback, and retry UI for deferred tool outputs and work chunks.
import type { Item } from "@suco/protocol/client";
import { cleanup, computed, effect, Text, untracked, View } from "nsh";
import { Button, Icon, RADIUS } from "../../components/index.ts";
import { uiText } from "../../platform/fonts.ts";
import { t } from "../../platform/i18n.ts";
import { describeFailure } from "../../services/host.ts";
import type { ToolOutputTarget } from "../../stores/historyWorkDetails.ts";
import { useHistoryDetails } from "./historyDetails.ts";

type ToolCallItem = Extract<Item, { kind: "tool_call" }>;

export function needsDeferredOutput(item: ToolCallItem, liveOutput: string | null): boolean {
  return item.outputDeferred === true && liveOutput === null && item.output === null;
}

export function toToolOutputTarget(item: ToolCallItem): ToolOutputTarget {
  return {
    id: item.id,
    threadId: item.threadId,
    turnId: item.turnId,
    ordinal: item.ordinal,
  };
}

/**
 * Mounts deferred tool outputs only while expanded and releases them on collapse, recycling, or unmount:
 * active collapse drops loaded entries (`dropLoaded = true`), while cell recycling preserves ready LRU entries.
 * Intentionally does not read `version()` so store updates never re-trigger mounts.
 */
export function useDeferredOutputs(options: {
  readonly open: () => boolean;
  readonly targets: () => readonly ToolOutputTarget[];
  readonly stillOpen: () => () => boolean;
}): void {
  const { store } = useHistoryDetails();
  let mountedKey = "";
  let releaseMounted: ((dropLoaded: boolean) => void) | null = null;
  let mountedStillOpen: (() => boolean) | null = null;

  const releaseCurrent = () => {
    if (releaseMounted === null) return;
    const dropLoaded = mountedStillOpen ? !untracked(mountedStillOpen) : false;
    const release = releaseMounted;
    releaseMounted = null;
    mountedStillOpen = null;
    mountedKey = "";
    release(dropLoaded);
  };

  effect(() => {
    const targets = options.open() ? options.targets() : [];
    const nextKey = targets
      .map((target) => `${target.threadId}:${target.turnId}:${target.ordinal}:${target.id}`)
      .join("\n");
    if (nextKey === mountedKey) return;
    releaseCurrent();
    if (targets.length === 0) return;
    mountedKey = nextKey;
    mountedStillOpen = untracked(options.stillOpen);
    releaseMounted = store.mountOutputs(targets);
  });

  cleanup(releaseCurrent);
}

/** Shared failure / forbidden card for history work chunks and deferred tool outputs. */
export function HistoryDetailError(props: { error: unknown; forbidden: boolean; onRetry: () => void }) {
  return (
    <View class={`flex-row items-center gap-2 ${RADIUS.lg} border border-destructive/30 bg-destructive/5 px-3 py-2`}>
      <Icon name="alertCircle" size={14} class="shrink-0 text-destructive" />
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class={`${uiText("xs", 500)} text-foreground`}>
          {props.forbidden ? t("messageList.noReadPermission") : t("messageList.loadHistoryFailed")}
        </Text>
        <If when={!props.forbidden}>
          <Text class={`line-clamp-2 ${uiText("xs")} text-muted-foreground`}>{describeFailure(props.error)}</Text>
        </If>
      </View>
      <If when={!props.forbidden}>
        <Button label={t("common.retry")} variant="ghost" size="sm" compact onPress={props.onRetry} />
      </If>
    </View>
  );
}

/**
 * Renders an expanded tool call's output across standalone rows, folds, interior chunks, and `CommandGroupRow`:
 * live and non-deferred outputs render directly without subscribing to the pane detail store; deferred outputs
 * observe `store.getOutputState(item.id)` via `version()` and surface loading, permission, error, and retry states.
 */
export function ToolOutputBody(props: {
  item: ToolCallItem;
  liveOutput: string | null;
  divided?: boolean;
  onRetry?: (itemId: string) => void;
}) {
  const { store, version } = useHistoryDetails();
  const deferred = () => needsDeferredOutput(props.item, props.liveOutput);
  const view = computed<
    | { readonly kind: "none" }
    | { readonly kind: "loading" }
    | { readonly kind: "error"; readonly error: unknown; readonly forbidden: boolean }
    | { readonly kind: "text"; readonly text: string }
  >(() => {
    if (!deferred()) {
      const text = props.liveOutput ?? props.item.output;
      return text !== null && text.trim() !== "" ? { kind: "text", text } : { kind: "none" };
    }
    version();
    const state = store.getOutputState(props.item.id);
    if (state.status === "ready") {
      return state.output.trim() !== "" ? { kind: "text", text: state.output } : { kind: "none" };
    }
    if (state.status === "error") {
      return { kind: "error", error: state.error, forbidden: state.forbidden };
    }
    return { kind: "loading" };
  });

  const shown = () => view().kind !== "none";
  const textView = () => {
    const v = view();
    return v.kind === "text" ? v : null;
  };
  const errorView = () => {
    const v = view();
    return v.kind === "error" ? v : null;
  };

  return (
    <If when={shown()}>
      <View class={props.divided ? "border-t border-border pt-1.5" : ""}>
        <If
          when={textView()}
          else={
            <If when={errorView()} else={<Text class={`${uiText("xs")} text-faint`}>{t("common.loading")}</Text>}>
              {(failed) => (
                <HistoryDetailError
                  error={failed().error}
                  forbidden={failed().forbidden}
                  onRetry={() => {
                    const id = props.item.id;
                    if (props.onRetry) props.onRetry(id);
                    else store.retryOutputs([id]);
                  }}
                />
              )}
            </If>
          }
        >
          {(ready) => (
            <Text
              class={`font-mono text-xs leading-[18px] ${props.item.status === "failed" ? "text-destructive" : "text-muted-foreground"}`}
            >
              {ready().text}
            </Text>
          )}
        </If>
      </View>
    </If>
  );
}
