import { batch, computed, effect, type JSX, Scroll, type ScrollRef, signal, Text, untracked, View } from "nsh";
import type { Thread } from "@suco/protocol/client";
import {
  Icon,
  IconButton,
  MenuDivider,
  MenuRow,
  PopupMenu,
  PressSurface,
  RADIUS,
  TooltipText,
} from "../../components/index.ts";
import { closeWorkbenchTab, collapseWorkbench, maximizeWorkbench, panel, selectTab } from "../../layouts/panels.ts";
import { uiText } from "../../platform/fonts.ts";
import { t } from "../../platform/i18n.ts";
import { withShortcut } from "../../platform/shortcuts.ts";
import { prefetchConversation } from "../../stores/conversations.ts";
import { conversationId, pinTab, type Tab } from "../../stores/workbench.ts";
import { railOverflow } from "../../stores/workbenchLayout.ts";
import { shownTabOf, updateWorkbench, workbenchOf } from "../../stores/workbenchState.ts";
import { ConflictDot } from "../changes/ConflictNotice.tsx";
import { tabSpec } from "./registry.ts";
import { PendingRequests, QuickOpen } from "./WorkbenchTools.tsx";

const label = (tab: Tab) => tabSpec(tab).title(tab);

export function closeTabs(selected: readonly Tab[]) {
  batch(() => {
    for (const tab of selected) {
      tabSpec(tab).onClose?.(tab);
      closeWorkbenchTab(tab.id);
    }
  });
}

function TabButton(props: { ownerId: string; tab: Tab; measure: (width: number) => void }) {
  const tab = () => props.tab;
  const title = () => label(tab());
  const active = () => shownTabOf(props.ownerId)?.id === tab().id;
  const preview = () => workbenchOf(props.ownerId)?.previewTabId === tab().id;
  const pin = () => updateWorkbench((s) => pinTab(s, tab().id), props.ownerId);
  return (
    <View
      desktop={{ windowDrag: false }}
      onLayout={({ bounds }) => props.measure(bounds.size.width)}
      class={`group h-7 shrink-0 flex-row items-center ${RADIUS.md} hover:bg-accent/70 ${active() ? "bg-accent" : ""}`}
    >
      <PressSurface
        accessibilityLabel={title()}
        selected={active()}
        tooltip={<TooltipText text={tabSpec(tab()).subtitle?.(tab()) || title()} placement="bottom" />}
        onPressDown={() => {
          const conv = conversationId(tab());
          if (conv) prefetchConversation(conv);
        }}
        onPress={(event) => {
          if (preview() && event.clickCount === 2) pin();
          selectTab(tab().id);
        }}
        class={`h-7 max-w-[198px] flex-row items-center gap-[5px] ${RADIUS.md} pl-2 ${preview() ? "min-w-[128px] pr-[47px]" : "min-w-[88px] pr-[27px]"}`}
      >
        <Icon name={tabSpec(tab()).icon} size={12} class={active() ? "text-foreground" : "text-muted-foreground"} />
        <If when={tab().kind === "changes"}>
          <View class="absolute left-[12px] top-0 size-3" style={{ pointerEvents: "none" }}>
            <ConflictDot threadId={tab().sourceThreadId} />
          </View>
        </If>
        <Text
          class={`min-w-0 shrink line-clamp-1 ${uiText(12, active() ? 500 : 400)} ${preview() ? "italic" : ""} ${active() ? "text-foreground" : "text-muted-foreground"}`}
        >
          {title()}
        </Text>
      </PressSurface>
      <View desktop={{ windowDrag: false }} class="absolute right-[4px] top-1 flex-row items-center">
        <If when={preview()}>
          <IconButton icon="pin" size="2xs" label={t("workbench.pinTab")} tooltip class="text-primary" onPress={pin} />
        </If>
        <View class={active() ? "" : "opacity-0 group-hover:opacity-100"} focusWithinStyle={{ opacity: 1 }}>
          <IconButton
            icon="close"
            size="2xs"
            label={tabSpec(tab()).closeHint?.(tab()) ?? t("workbench.closeTab", { title: title() })}
            class="hover:bg-foreground/10"
            onPress={() => closeTabs([tab()])}
          />
        </View>
      </View>
    </View>
  );
}

function TabRail(props: { thread: Thread }) {
  const ownerId = () => props.thread.id;
  const tabs = () => workbenchOf(ownerId())?.tabs ?? [];
  const isActive = (tab: Tab) => shownTabOf(ownerId())?.id === tab.id;
  let rail: ScrollRef | undefined;
  let offset = 0;
  const available = signal(0);
  const viewport = signal(0);
  const trigger = signal(40);
  const measured = signal<ReadonlyMap<number, number>>(new Map());
  const widths = computed(() => tabs().map((tab) => measured().get(tab.id) ?? 0));
  const count = computed(() => railOverflow(widths(), available(), trigger()));
  const measure = (id: number, width: number) => {
    const values = untracked(measured);
    if (values.get(id) === width) return;
    measured.set(new Map(values).set(id, width));
  };
  effect(() => {
    const ids = new Set(tabs().map((tab) => tab.id));
    const values = untracked(measured);
    if ([...values.keys()].some((id) => !ids.has(id))) measured.set(new Map([...values].filter(([id]) => ids.has(id))));
  });
  // A wheel gesture remains native. Reveal the active tab only on selection or geometry changes.
  effect(() => {
    const active = shownTabOf(ownerId())?.id;
    const index = tabs().findIndex((tab) => tab.id === active);
    const w = widths();
    const room = viewport();
    if (!room || index < 0 || w.some((x) => !x)) return;
    const start = w.slice(0, index).reduce((n, width) => n + width + 3, 0);
    const end = start + w[index]!;
    const x = start < offset ? start : end > offset + room ? Math.max(0, end - room) : offset;
    if (x !== offset) rail?.scrollTo({ x, animated: false });
  });
  return (
    <View
      class="min-w-0 flex-1 flex-row items-center gap-[3px]"
      onLayout={({ bounds }) => available.set(bounds.size.width - 31)}
    >
      <Scroll
        ref={(node) => {
          rail = node;
        }}
        horizontal
        scrollbar={false}
        desktop={{ windowDrag: false }}
        class="h-7 min-w-0 shrink"
        style={{ width: widths().some((w) => !w) ? "100%" : widths().reduce((sum, w) => sum + w + 3, -3) }}
        contentClass="flex-row items-center gap-[3px]"
        onLayout={({ bounds }) => viewport.set(bounds.size.width)}
        onScroll={(e) => {
          offset = e.offset.x;
        }}
      >
        <Each of={tabs()} key={(tab) => String(tab.id)}>
          {(tab) => <TabButton ownerId={ownerId()} tab={tab()} measure={(w) => measure(tab().id, w)} />}
        </Each>
      </Scroll>
      <If when={count() > 0}>
        <PopupMenu
          label={t("workbench.allTabs")}
          align="end"
          trigger={
            <View
              desktop={{ windowDrag: false }}
              class="h-[26px] flex-row items-center gap-px rounded-md corner-squircle px-1 hover:bg-accent"
              onLayout={({ bounds }) => trigger.set(bounds.size.width)}
              tooltip={<TooltipText text={t("workbench.allTabs")} placement="bottom" />}
            >
              <Icon name="chevronDown" size={12} class="text-muted-foreground" />
              <Text class={`${uiText(11)} text-muted-foreground`}>{`+${count()}`}</Text>
            </View>
          }
        >
          <Scroll class="max-h-80">
            <Each of={tabs()} key={(tab) => String(tab.id)}>
              {(tab) => (
                <MenuRow
                  label={label(tab())}
                  icon={tabSpec(tab()).icon}
                  checked={isActive(tab())}
                  radio
                  onSelect={() => selectTab(tab().id)}
                  action={{
                    icon: "close",
                    label: t("workbench.closeTab", { title: label(tab()) }),
                    onPress: () => closeTabs([tab()]),
                  }}
                />
              )}
            </Each>
          </Scroll>
          <MenuDivider />
          <MenuRow
            label={t("workbench.closeOtherTabs")}
            icon="closeOthers"
            disabled={tabs().length < 2}
            onSelect={() => closeTabs(tabs().filter((item) => !isActive(item)))}
          />
          <MenuRow label={t("workbench.closeAllTabs")} icon="close" onSelect={() => closeTabs(tabs())} />
        </PopupMenu>
      </If>
      <QuickOpen thread={props.thread} />
    </View>
  );
}

export function WorkbenchTabBar(props: { thread: Thread; leading?: JSX.Element }) {
  return (
    <View
      desktop={{ windowDrag: true }}
      class="relative h-12 shrink-0 flex-row items-center gap-[3px] pl-[9px] pr-[7px] pt-[10px] pb-[10px]"
    >
      <If when={props.leading}>
        <View desktop={{ windowDrag: false }} class="h-7 justify-center overflow-hidden">
          {props.leading}
        </View>
      </If>
      <TabRail thread={props.thread} />
      <If when={panel().maximized || panel().drawer}>
        <PendingRequests thread={props.thread} />
      </If>
      <View desktop={{ windowDrag: false }} class="flex-row items-center gap-[3px]">
        <IconButton
          icon={panel().maximized ? "restore" : "maximize"}
          size="sm"
          label={panel().maximized ? t("workbench.restore") : t("workbench.maximize")}
          tooltip
          tooltipPlacement="bottom"
          tooltipAlign="end"
          onPress={maximizeWorkbench}
        />
        <IconButton
          icon="rightPanel"
          size="sm"
          label={withShortcut(t("workbench.collapseWorkbench"), "rightPanel")}
          tooltip
          tooltipPlacement="bottom"
          tooltipAlign="end"
          onPress={collapseWorkbench}
        />
      </View>
      <View class="absolute bottom-0 left-0 right-0 h-px bg-border" />
    </View>
  );
}
