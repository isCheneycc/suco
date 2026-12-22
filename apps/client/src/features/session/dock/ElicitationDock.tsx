// Docked MCP elicitation form card (Scheme 1) rendered in ComposerDock Layer 4, plus compact settled history card
// (`SettledElicitationCard`). Draft values persist in `stores/promptDock.ts` across thread/queue switches and are GC'd
// automatically when the request closes or the thread is deleted/rolled back.
import { uiText } from "../../../platform/fonts.ts";
import { cleanup, effect, type InputRef, keymap, openUrl, signal, Text, untracked, View } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import type { RuntimeRequest, RuntimeRequestRecord, Task } from "@suco/protocol/client";
import { Choice, Icon, Toggle } from "../../../components/index.ts";
import { showToast } from "../../../stores/toast.ts";
import { type Field, fieldsOf, type FieldValue, formContent, valueIn } from "../elicitation.ts";
import { ownsKeys, type Pane } from "../panes.ts";
import { bindDockKeys, dockResponder, DockActionButton, PromptDockShell, SettledStatus } from "./ApprovalDock.tsx";
import type { PromptQueueNav } from "./promptRegistry.tsx";
import { t } from "../../../platform/i18n.ts";

type ElicitationRequest = Extract<RuntimeRequest, { kind: "elicitation" }>;

export interface ElicitationDockProps {
  record: RuntimeRequestRecord;
  request: ElicitationRequest;
  pane: Pane;
  hasOtherDockLayers: boolean;
  source?: () => Task | undefined;
  collapsed: () => boolean;
  onToggleCollapse: () => void;
  queueNav?: PromptQueueNav;
}

export function ElicitationDock(props: ElicitationDockProps) {
  const fields = () => fieldsOf(props.request.schema);
  const { session, busy, pendingAction, send } = dockResponder(props.record);
  const values = session.form;
  const inputFocused = signal(false);
  const composing = signal(false);
  let activeInputRef: InputRef | undefined;

  const unsupported = () => props.request.schemaTruncated || fields().some((f) => f.type === "unsupported");
  const checked = () => formContent(fields(), values());
  const problem = () => {
    const result = checked();
    return "error" in result ? result.error : null;
  };

  /** `undefined`: nothing chosen (a cleared choice), which is not the same as a choice of "". */
  const setValue = (key: string, value: FieldValue | undefined) => {
    const next = { ...untracked(values) };
    if (value === undefined) delete next[key];
    else next[key] = value;
    session.setForm(next);
  };

  const decide = async (action: "accept" | "decline" | "cancel") => {
    if (untracked(busy)) return;
    const result = untracked(checked);
    if (action === "accept" && (untracked(unsupported) || "error" in result)) return;
    await send(action, {
      kind: "elicitation",
      action,
      content: action === "accept" && "content" in result ? result.content : null,
    });
  };

  // Blur active field cleanly when collapsed so hidden inputs never retain focus.
  effect(() => {
    if (!props.collapsed()) return;
    activeInputRef?.blur();
    activeInputRef = undefined;
    inputFocused.set(false);
    composing.set(false);
  });

  // Focus-safe Escape while typing in an elicitation <Input>: 1st Escape blurs the field without cancelling.
  effect(() => {
    if (!ownsKeys(props.pane) || props.collapsed() || !inputFocused() || composing()) return;
    cleanup(
      keymap.bind(
        "escape",
        () => {
          activeInputRef?.blur();
        },
        { when: "always", overFocused: true },
      ),
    );
  });

  bindDockKeys({
    pane: () => props.pane,
    busy,
    collapsed: props.collapsed,
    onEnter: () => {
      if (!untracked(unsupported) && untracked(problem) === null) void decide("accept");
    },
    onEscape: () => void decide("cancel"),
  });

  const handleFieldSubmit = () => {
    if (!ownsKeys(props.pane) || untracked(props.collapsed) || untracked(composing) || untracked(busy)) return;
    if (!untracked(unsupported) && untracked(problem) === null) void decide("accept");
  };

  return (
    <PromptDockShell
      record={props.record}
      icon="chat"
      tone="link"
      title={t("dock.elicitationTitle", { server: props.request.server })}
      pane={props.pane}
      hasOtherDockLayers={props.hasOtherDockLayers}
      source={props.source}
      collapsed={props.collapsed}
      onToggleCollapse={props.onToggleCollapse}
      queueNav={props.queueNav}
      busy={busy()}
      footerLeft={(layout) => (
        <>
          <DockActionButton
            layout={layout}
            label={t("common.cancel")}
            variant="ghost-danger"
            shortcut="Esc"
            disabled={busy()}
            busy={pendingAction() === "cancel"}
            onPress={() => void decide("cancel")}
          />
          <DockActionButton
            layout={layout}
            label={t("dock.deny")}
            variant="ghost-danger"
            disabled={busy()}
            busy={pendingAction() === "decline"}
            onPress={() => void decide("decline")}
          />
        </>
      )}
      footerRight={(layout) => (
        <If when={!unsupported()}>
          <DockActionButton
            layout={layout}
            label={t("dock.submit")}
            variant="primary"
            shortcut="Enter"
            disabled={problem() !== null || busy()}
            busy={pendingAction() === "accept"}
            onPress={() => void decide("accept")}
          />
        </If>
      )}
    >
      <View selectable>
        <Text class={`${uiText("xs", 400, 17)} text-muted-foreground`}>{props.request.message}</Text>
      </View>

      <If when={props.request.url}>
        {(url) => (
          <BaseButton
            disabled={busy()}
            accessibilityLabel={t("dock.openLink")}
            onPress={() => {
              openUrl(url()).catch((error: unknown) =>
                showToast(t("dock.openLinkFailed", { error: error instanceof Error ? error.message : String(error) }), {
                  tone: "error",
                }),
              );
            }}
            class="group h-7 self-start flex-row items-center gap-1.5"
          >
            <Icon name="externalLink" size={12} class="text-link group-hover:text-link-hover" />
            <Text class={`${uiText("xs", 500)} text-link group-hover:text-link-hover group-hover:underline`}>
              {t("dock.openLink")}
            </Text>
          </BaseButton>
        )}
      </If>

      <If when={!unsupported() && fields().length > 0}>
        <View class="gap-3">
          <Each of={fields()} key={(f) => f.key}>
            {(field) => (
              <FieldInput
                field={field()}
                value={valueIn(values(), field().key)}
                readonly={busy()}
                onChange={setValue}
                onSubmit={handleFieldSubmit}
                onFocusInput={(ref) => {
                  activeInputRef = ref;
                  inputFocused.set(true);
                }}
                onBlurInput={(ref) => {
                  if (activeInputRef === ref) {
                    activeInputRef = undefined;
                    inputFocused.set(false);
                    composing.set(false);
                  }
                }}
                onComposingChange={composing.set}
              />
            )}
          </Each>
        </View>
      </If>

      <If when={props.request.schemaTruncated}>
        <Text class={`${uiText("xs")} text-warning`}>{t("dock.schemaTruncated")}</Text>
      </If>
      <If when={!props.request.schemaTruncated && unsupported()}>
        <Text class={`${uiText("xs")} text-warning`}>{t("dock.schemaUnsupported")}</Text>
      </If>
      <If when={!unsupported() && problem()}>{(text) => <Text class={`${uiText("xs")} text-faint`}>{text()}</Text>}</If>
    </PromptDockShell>
  );
}

function FieldInput(props: {
  field: Field;
  value: FieldValue | undefined;
  readonly: boolean;
  onChange: (key: string, value: FieldValue | undefined) => void;
  onSubmit: () => void;
  onFocusInput: (ref: InputRef | undefined) => void;
  onBlurInput: (ref: InputRef | undefined) => void;
  onComposingChange: (composing: boolean) => void;
}) {
  let inputRef: InputRef | undefined;
  const label = () =>
    props.field.required ? t("dock.fieldRequired", { title: props.field.title }) : props.field.title;
  const f = () => props.field;
  const choices = () => {
    const field = f();
    return field.type === "choice" ? field.options : null;
  };
  const multi = () => {
    const field = f();
    return field.type === "multi" ? field.options : null;
  };
  return (
    <View class="gap-1">
      <If when={f().type !== "boolean"}>
        <Text class={`${uiText("xs")} text-muted-foreground`}>{label()}</Text>
      </If>
      <If when={f().type === "boolean"}>
        <View class="flex-row items-center gap-2">
          <Toggle
            disabled={props.readonly}
            label={props.field.title}
            checked={props.value === true}
            onChange={(checked) => props.onChange(props.field.key, checked)}
          />
          <Text class={`${uiText(13)} text-foreground`}>{label()}</Text>
        </View>
      </If>
      <If when={choices()}>
        {(options) => (
          <Choice
            disabled={props.readonly}
            flat
            label={props.field.title}
            items={options().map((o) => ({ value: o.value, title: o.label }))}
            value={typeof props.value === "string" ? props.value : null}
            onChange={(value) => props.onChange(props.field.key, value)}
            // An optional choice can be left unanswered again; a required one cannot.
            onClear={props.field.required ? undefined : () => props.onChange(props.field.key, undefined)}
          />
        )}
      </If>
      <If when={f().type === "string" || f().type === "number" || f().type === "integer"}>
        <Input
          ref={(node) => {
            inputRef = node ?? undefined;
          }}
          accessibilityLabel={props.field.title}
          value={typeof props.value === "string" ? props.value : ""}
          readonly={props.readonly}
          onChange={({ value }) => props.onChange(props.field.key, value)}
          onSubmit={props.onSubmit}
          onFocus={() => props.onFocusInput(inputRef)}
          onBlur={() => props.onBlurInput(inputRef)}
          onCompositionChange={({ composing }) => props.onComposingChange(composing)}
          class={`h-8 border-b border-input focus:border-ring ${uiText(13)} text-foreground`}
        />
      </If>
      <If when={multi()}>
        {(options) => (
          <Each of={options()} key={(o) => o.value}>
            {(option) => (
              <View class="flex-row items-center gap-2">
                <Toggle
                  disabled={props.readonly}
                  label={option().label}
                  checked={Array.isArray(props.value) && props.value.includes(option().value)}
                  onChange={(checked) => {
                    const list = Array.isArray(props.value) ? props.value : [];
                    const value = option().value;
                    props.onChange(props.field.key, checked ? [...list, value] : list.filter((o) => o !== value));
                  }}
                />
                <Text class={`${uiText(13)} text-foreground`}>{option().label}</Text>
              </View>
            )}
          </Each>
        )}
      </If>
    </View>
  );
}

/** Compact settled history card for a resolved MCP `elicitation` in the message timeline. */
export function SettledElicitationCard(props: { record: RuntimeRequestRecord }) {
  const req = () => (props.record.request.kind === "elicitation" ? props.record.request : null);
  return (
    <If when={req()}>
      {(r) => (
        <View class="gap-1 rounded-xl corner-squircle border border-border/80 bg-card/90 px-3.5 py-2.5">
          <View class="flex-row items-center justify-between gap-2">
            <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
              <Icon name="chat" size={12} class="shrink-0 text-muted-foreground" />
              <Text class={`line-clamp-1 ${uiText(13, 500)} text-foreground`}>
                {t("dock.elicitationTitle", { server: r().server })}
              </Text>
            </View>
            <SettledStatus record={props.record} />
          </View>
          <View selectable>
            <Text class={`${uiText("xs", 400, 17)} text-muted-foreground`}>{r().message}</Text>
          </View>
        </View>
      )}
    </If>
  );
}
