// Menus drawn by the app: `nsh/base`'s Menu,
// ContextMenu, MenuItem, Submenu, MenuSeparator and Popover, which have no look of their own. Rows: an optional icon,
// a label with an optional line under it, a trailing value, and a subtle background fill for the chosen one.
import { uiFont, uiText } from "../platform/fonts.ts";
import {
  batch,
  cleanup,
  effect,
  inputModality,
  keymap,
  safeAreaInsets,
  signal,
  Text,
  untracked,
  View,
  windowSize,
  type ViewRef,
  type JSX,
} from "nsh";
import { Button as BaseButton, ContextMenu, Menu, MenuItem, MenuSeparator, Popover, Submenu } from "nsh/base";
import { noOrphan } from "@suco/shared";
import { fontSmoothingClass, rowDensity } from "../stores/ui.ts";
import { dismissOnNewModal } from "../platform/modals.ts";
import { contentVisible } from "../platform/visibility.ts";
import { Icon, type IconName } from "./Icon.tsx";
import {
  HOVER_REVEAL,
  POPUP_ENDING,
  POPUP_FADE_ENDING,
  POPUP_FADE_STARTING,
  POPUP_MOTION,
  POPUP_STARTING,
  popupOrigin,
} from "./motion.ts";
import { type IconButtonProps, iconButtonClass, iconButtonSize, iconButtonTooltip } from "./IconButton.tsx";
import { RADIUS, SURFACE } from "./surfaces.ts";
import {
  CLOSED_POPUP,
  closePopup,
  measuredPopup,
  openPopup,
  POPUP_MARGIN,
  POPUP_OFFSET,
  popupExited,
  popupRoom,
  positionPopup,
  type PopupLayout,
  type PopupPlacement,
  type PopupPosition,
} from "./popupLayout.ts";

const menu = () => rowDensity("menu");
const popupClass = () => `min-w-56 max-w-80 ${SURFACE.menuPopup} px-1 py-[${4 - menu().inset}px] ${POPUP_MOTION}`;

function rowClass(
  { checked, action, indent }: { checked?: boolean; action?: MenuRowAction; indent?: boolean } = {},
  panel = false,
) {
  const fill = action
    ? ""
    : checked
      ? "bg-foreground/10"
      : panel
        ? "hover:bg-accent focus-visible:bg-accent"
        : "hover:bg-accent focus:bg-accent";
  const spacing = action ? "pr-9" : `pr-2.5 my-[${menu().inset}px]`;
  return `group flex-row items-center gap-2.5 ${SURFACE.menuItem} disabled:opacity-40 min-h-[${menu().minHeight}px] py-[${menu().padding}px] ${indent ? "pl-9" : "pl-2.5"} ${spacing} ${fill}`;
}

interface PopupProps {
  label: string;
  trigger: JSX.Element | ((bind: (node: ViewRef) => void) => JSX.Element);
  children: JSX.Element;
  placement?: PopupPlacement;
  align?: "start" | "end";
  wide?: boolean;
  /** Measure a bound trigger before opening, keeping the preferred side if this much fits. */
  preferredHeight?: number;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onHeightLimit?: (height: number | undefined) => void;
  /** Switch to the new content only when its placement is ready, including interrupted exits. */
  onBeforeOpen?: () => void;
  /** After the native exit, including programmatic closes. */
  onClose?: () => void;
}

function popupControl(props: Pick<PopupProps, "open" | "onOpenChange">) {
  const visible = contentVisible();
  const local = signal(false);
  const requested = () => props.open ?? local();
  const setOpen = (open: boolean) => {
    if (props.open === undefined) local.set(open);
    props.onOpenChange?.(open);
  };
  effect(() => {
    if (!visible() && untracked(requested)) setOpen(false);
  });
  return { requested, setOpen };
}

function usePopup(props: PopupProps) {
  const { requested, setOpen } = popupControl(props);
  const layout = signal(CLOSED_POPUP);
  const insets = safeAreaInsets();
  let anchor: ViewRef | undefined;
  let disposed = false;
  cleanup(() => {
    disposed = true;
  });
  const bind = (node: ViewRef) => {
    anchor = node;
  };
  const trigger = () => {
    const element = props.trigger;
    return typeof element === "function" ? element(bind) : element;
  };
  const preferred = () => props.placement ?? "bottom";
  const align = () => props.align ?? "start";

  const applyOpening = (next: PopupLayout) => {
    batch(() => {
      if (next.phase === "open") props.onBeforeOpen?.();
      layout.set(next);
    });
  };
  async function measure(node: ViewRef, epoch: number, side: PopupPlacement, height: number) {
    let frame = null;
    try {
      frame = await node.measure();
    } catch (error) {
      console.warn("Popup trigger measurement failed", props.label, error);
    }
    if (disposed || !untracked(requested) || untracked(layout).epoch !== epoch) return;
    const room = frame && popupRoom(frame, untracked(windowSize).height, untracked(insets));
    applyOpening(measuredPopup(untracked(layout), epoch, side, height, room));
  }

  // Only changes of intent start or cancel measurement. After opening, NSH reports
  // the actual available space on resize without reselecting the preferred side.
  effect(() => {
    const wantOpen = requested();
    untracked(() => {
      const current = layout();
      if (!wantOpen) {
        layout.set(closePopup(current));
        return;
      }
      const side = preferred();
      const height = props.preferredHeight;
      const next = openPopup(current, side, !!anchor && height !== undefined);
      if (next === current) return;
      applyOpening(next);
      if (next.phase === "measuring" && anchor && height !== undefined) {
        void measure(anchor, next.epoch, side, height);
      }
    });
  });
  // Until native open there is no NSH Escape handler to cancel the pending request.
  effect(() => {
    if (layout().phase === "measuring") {
      cleanup(keymap.bind("escape", () => setOpen(false), { when: "always", overFocused: true }));
    }
  });
  dismissOnNewModal(requested, () => setOpen(false));

  const onPosition = (event: PopupPosition) => {
    const current = untracked(layout);
    if (current.phase !== "open" || !untracked(requested)) return;
    const next = positionPopup(current, event, untracked(windowSize).height);
    if (current === next) return;
    batch(() => {
      layout.set(next);
      if (current.maxHeight !== next.maxHeight) props.onHeightLimit?.(next.maxHeight);
    });
  };

  const closeHandler = () => {
    const epoch = layout().exitingEpoch ?? layout().epoch;
    return () => {
      const current = untracked(layout);
      const next = popupExited(current, epoch);
      if (next === current) return;
      batch(() => {
        layout.set(next);
        props.onHeightLimit?.(undefined);
        props.onClose?.();
      });
    };
  };
  return {
    trigger,
    align,
    onPosition,
    closeHandler,
    open: () => layout().phase === "open",
    placement: () => layout().lockedPlacement ?? preferred(),
    style: () => {
      const { maxHeight, originSide } = layout();
      // NSH 0.9 remeasures at the unconstrained height when maxHeight matches
      // native available space (±0.5 pt). Keep the scrollable picker just inside
      // that boundary so placement cannot alternate between top and bottom.
      return {
        transformOrigin: popupOrigin(originSide ?? preferred(), align()),
        maxHeight: props.onHeightLimit && maxHeight !== undefined ? Math.max(1, maxHeight - 1) : maxHeight,
      };
    },
    // NSH still sees a closed popup while measuring, so a second press asks to open again.
    onOpenChange: ({ open }: { open: boolean }) => setOpen(open && untracked(layout).phase !== "measuring"),
  };
}

/** A menu its trigger opens, growing out of the trigger's side. */
export function PopupMenu(props: PopupProps & { submenus?: boolean }) {
  const popup = usePopup(props);
  return (
    <Menu
      accessibilityLabel={props.label}
      open={popup.open()}
      onOpenChange={popup.onOpenChange}
      trigger={popup.trigger()}
      placement={popup.placement()}
      align={popup.align()}
      offset={POPUP_OFFSET}
      margin={POPUP_MARGIN}
      onPosition={popup.onPosition}
      onClose={popup.closeHandler()}
      popupClass={`${popupClass()} ${props.wide ? "w-80" : ""} ${uiFont()}`}
      popupStyle={popup.style()}
      popupStartingClass={props.submenus ? POPUP_FADE_STARTING : POPUP_STARTING}
      popupEndingClass={props.submenus ? POPUP_FADE_ENDING : POPUP_ENDING}
    >
      {props.children}
    </Menu>
  );
}

/** NSH owns the trigger's presses and expanded state. Keep the icon on the trigger itself. */
export function IconMenuButton(
  props: IconButtonProps &
    Omit<PopupProps, "trigger"> & {
      busy?: boolean;
      openClass?: string;
    },
) {
  const { requested, setOpen } = popupControl(props);
  const disabled = () => !!(props.disabled || props.busy);
  return (
    <PopupMenu
      label={props.label}
      placement={props.placement}
      align={props.align}
      wide={props.wide}
      preferredHeight={props.preferredHeight}
      open={requested()}
      onOpenChange={(open) => {
        if (!open || !disabled()) setOpen(open);
      }}
      onBeforeOpen={props.onBeforeOpen}
      onHeightLimit={props.onHeightLimit}
      onClose={props.onClose}
      trigger={(bind) => (
        <View
          ref={(node) => bind(node)}
          disabled={disabled()}
          accessibilityState={{ busy: props.busy }}
          tooltip={requested() ? undefined : iconButtonTooltip(props)}
          class={`${iconButtonClass(props)} ${requested() ? (props.openClass ?? "bg-accent text-foreground") : ""}`}
        >
          <Icon name={props.busy ? "inProgress" : props.icon} size={iconButtonSize(props)} />
        </View>
      )}
    >
      {props.children}
    </PopupMenu>
  );
}

/** Menu-styled popup without Menu's pointer-hover-to-focus auto-scrolling inside Scroll.
 * Use PanelRow / PanelDivider / Button instead of MenuItem or MenuSeparator. */
export function PopupPanel(props: PopupProps & { fixedTypography?: boolean }) {
  const popup = usePopup(props);
  return (
    <Popover
      accessibilityLabel={props.label}
      open={popup.open()}
      onOpenChange={popup.onOpenChange}
      trigger={popup.trigger()}
      placement={popup.placement()}
      align={popup.align()}
      offset={POPUP_OFFSET}
      margin={POPUP_MARGIN}
      closeOnEscape
      closeOnPressOutside
      onPosition={popup.onPosition}
      onClose={popup.closeHandler()}
      popupClass={`${popupClass()} ${props.wide ? "w-80" : ""} ${props.fixedTypography ? fontSmoothingClass() : uiFont()}`}
      popupStyle={popup.style()}
      popupStartingClass={POPUP_STARTING}
      popupEndingClass={POPUP_ENDING}
    >
      {props.children}
    </Popover>
  );
}

/** A menu the secondary click (or a held finger) on `trigger` opens at the pointer. It only fades: it has no trigger
 * side to grow from, and its submenus would take its scale. */
export function RowContextMenu(props: {
  trigger: JSX.Element;
  children: JSX.Element;
  disabled?: boolean;
  /** Closes an open context menu when a recycled list cell switches to another item. */
  resetKey?: string;
  onOpenChange?: (open: boolean) => void;
}) {
  const localOpen = signal(false);
  const setOpen = (open: boolean) => {
    if (open && props.disabled) return;
    if (untracked(localOpen) === open) return;
    localOpen.set(open);
    props.onOpenChange?.(open);
  };
  let lastReset = untracked(() => props.resetKey);
  effect(() => {
    const next = props.resetKey;
    if (next === lastReset) return;
    lastReset = next;
    if (untracked(localOpen)) setOpen(false);
  });
  effect(() => {
    if (props.disabled && untracked(localOpen)) setOpen(false);
  });
  dismissOnNewModal(localOpen, () => setOpen(false));
  return (
    <ContextMenu
      open={localOpen()}
      onOpenChange={({ open }) => setOpen(open)}
      trigger={props.trigger}
      disabled={props.disabled}
      offset={2}
      margin={8}
      popupClass={`${popupClass()} ${uiFont()}`}
      popupStartingClass={POPUP_FADE_STARTING}
      popupEndingClass={POPUP_FADE_ENDING}
    >
      {props.children}
    </ContextMenu>
  );
}

/** A group's title. */
export function MenuHeader(props: { text: string }) {
  return (
    <View class="px-2.5 pb-1 pt-2">
      <Text class={`${uiText("xs")} text-faint`}>{props.text}</Text>
    </View>
  );
}

export function MenuDivider() {
  return <MenuSeparator class={`mx-1 my-[${4 - menu().inset}px] h-px bg-border`} />;
}

/** Divider for `PopupPanel` (plain `View`, never `MenuSeparator`). */
export function PanelDivider() {
  return <View class={`mx-1 my-[${4 - menu().inset}px] h-px bg-border`} />;
}

function RowContent(props: {
  fixedTypography?: boolean;
  label: string;
  description?: string;
  icon?: IconName;
  leading?: JSX.Element;
  value?: string;
  checked?: boolean;
  destructive?: boolean;
  warning?: boolean;
}) {
  const emphasized = () => props.description || props.checked;
  const labelStyle = () =>
    props.fixedTypography
      ? `text-sm leading-5 ${emphasized() ? "font-medium" : ""}`
      : uiText("sm", emphasized() ? 500 : 400, 20);
  const labelColor = () =>
    props.destructive ? "text-destructive" : props.warning ? "text-caution" : "text-popover-foreground";
  const iconColor = () =>
    props.destructive ? "text-destructive" : props.warning ? "text-caution" : "text-muted-foreground";
  return (
    <>
      <If
        when={props.icon}
        else={
          <If when={props.leading}>
            <View class="h-5 w-4 shrink-0 items-center justify-center">{props.leading}</View>
          </If>
        }
      >
        {(icon) => (
          <View class="h-5 w-4 shrink-0 items-center justify-center">
            <Icon name={icon()} size={16} class={iconColor()} />
          </View>
        )}
      </If>
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class={`line-clamp-1 ${labelStyle()} ${labelColor()}`}>{props.label}</Text>
        <If when={props.description}>
          {(description) => (
            <Text class={`${props.fixedTypography ? "text-xs leading-[17px]" : uiText("xs", 400, 17)} text-faint`}>
              {noOrphan(description())}
            </Text>
          )}
        </If>
      </View>
      <If when={props.value}>
        {(value) => (
          <Text class={`shrink-0 ${props.fixedTypography ? "text-xs leading-5" : uiText("xs", 400, 20)} text-faint`}>
            {value()}
          </Text>
        )}
      </If>
    </>
  );
}

export interface MenuRowAction {
  icon: IconName;
  label: string;
  onPress: () => void;
  reveal?: "hover" | "always";
  /** A toggle action (e.g. star a model), with its own accessible state. */
  checked?: boolean;
}

// The primary target stretches underneath the action. Separate hit targets keep an action
// from choosing the item, while their common hover surface covers both.
function RowFrame(props: { action?: MenuRowAction; checked?: boolean; disabled?: boolean; children: JSX.Element }) {
  // A pointer-opened menu can give its first child focus before the pointer enters it.
  // Only keyboard navigation should reveal a non-hovered action or highlight its row.
  const fill = () => {
    if (props.checked) return "bg-foreground/10";
    if (props.disabled) return "";
    return inputModality() === "keyboard" ? "hover:bg-accent focus-within:bg-accent" : "hover:bg-accent";
  };
  const reveal = () => {
    if (props.action?.reveal === "always") return "";
    return `opacity-0 group-hover:opacity-100 ${inputModality() === "keyboard" ? "group-focus-within:opacity-100" : ""}`;
  };
  return (
    <If when={props.action} else={props.children}>
      {(action) => (
        <View class={`group justify-center ${SURFACE.menuItem} my-[${menu().inset}px] ${fill()}`}>
          {props.children}
          <View
            class={`absolute right-1 ${HOVER_REVEAL} ${reveal()}`}
            focusWithinStyle={inputModality() === "keyboard" ? { opacity: 1 } : undefined}
          >
            <BaseButton
              accessibilityLabel={action().label}
              disabled={props.disabled}
              role={action().checked === undefined ? "button" : "menuitemcheckbox"}
              selected={action().checked}
              onPress={() => action().onPress()}
              class={`size-6 items-center justify-center ${RADIUS.md} text-muted-foreground hover:bg-foreground/10 hover:text-foreground selected:text-primary`}
            >
              <Icon name={action().icon} size={action().checked === undefined ? 12 : 16} />
            </BaseButton>
          </View>
        </View>
      )}
    </If>
  );
}

export function MenuRow(props: {
  action?: MenuRowAction;
  label: string;
  /** A line under the label: what the choice does. */
  description?: string;
  icon?: IconName;
  /** Drawn where the icon goes, instead of it (a provider's logo). */
  leading?: JSX.Element;
  /** Text at the row's end (a shortcut, a state). */
  value?: string;
  /** One choice of a group (or an on/off item): shown via row background fill. */
  checked?: boolean;
  /** For a group of choices: one at a time. */
  radio?: boolean;
  destructive?: boolean;
  /** The label in the warning color (a risky choice that is still allowed). */
  warning?: boolean;
  disabled?: boolean;
  /** Layout classes for the row. */
  class?: string;
  /** Choosing it leaves the menu open (a setting of the menu's own other rows). */
  keepOpen?: boolean;
  onSelect: () => void;
}) {
  return (
    <RowFrame action={props.action} checked={props.checked} disabled={props.disabled}>
      <MenuItem
        accessibilityLabel={props.label}
        accessibilityDescription={props.description}
        checked={props.checked === undefined ? null : props.checked}
        role={props.checked === undefined ? null : props.radio ? "menuitemradio" : "menuitemcheckbox"}
        indicatorClass="hidden"
        destructive={props.destructive}
        disabled={props.disabled}
        closeOnSelect={!props.keepOpen}
        onSelect={props.onSelect}
        class={`${rowClass(props)} ${props.description ? "items-start" : ""} ${props.class ?? ""}`}
      >
        <RowContent
          label={props.label}
          description={props.description}
          icon={props.icon}
          leading={props.leading}
          value={props.value}
          checked={props.checked}
          destructive={props.destructive}
          warning={props.warning}
        />
      </MenuItem>
    </RowFrame>
  );
}

/** A menu-styled button row for `PopupPanel` (plain `Button`, never `MenuItem`). */
export function PanelRow(props: {
  action?: MenuRowAction;
  fixedTypography?: boolean;
  label: string;
  description?: string;
  icon?: IconName;
  leading?: JSX.Element;
  value?: string;
  checked?: boolean;
  radio?: boolean;
  destructive?: boolean;
  warning?: boolean;
  disabled?: boolean;
  /** Indent the label onto the inner text rail (`36pt`, aligned with labels beside an icon). */
  indent?: boolean;
  class?: string;
  onSelect: () => void;
}) {
  return (
    <RowFrame action={props.action} checked={props.checked} disabled={props.disabled}>
      <BaseButton
        accessibilityLabel={props.label}
        selected={props.checked}
        role={props.checked === undefined ? "menuitem" : props.radio ? "menuitemradio" : "menuitemcheckbox"}
        disabled={props.disabled}
        onPress={props.onSelect}
        class={`${rowClass(props, true)} ${props.description ? "items-start" : ""} ${props.class ?? ""}`}
      >
        <RowContent
          fixedTypography={props.fixedTypography}
          label={props.label}
          description={props.description}
          icon={props.icon}
          leading={props.leading}
          value={props.value}
          checked={props.checked}
          destructive={props.destructive}
          warning={props.warning}
        />
      </BaseButton>
    </RowFrame>
  );
}

/** A row that opens more choices beside the menu, with the current one at its end. */
export function SubmenuRow(props: {
  label: string;
  /** Before the label (a provider's logo). */
  leading?: JSX.Element;
  value?: string;
  /** The value in the warning color (a quota past its threshold). */
  valueTone?: "warning";
  disabled?: boolean;
  children: JSX.Element;
}) {
  return (
    <Submenu
      accessibilityLabel={props.label}
      disabled={props.disabled}
      offset={8}
      trigger={
        <View class={rowClass()}>
          <If when={props.leading}>
            <View class="h-5 w-4 shrink-0 items-center justify-center">{props.leading}</View>
          </If>
          <Text class={`line-clamp-1 flex-1 ${uiText("sm", 400, 20)} text-popover-foreground`}>{props.label}</Text>
          <If when={props.value}>
            {(value) => (
              <Text
                class={`line-clamp-1 ${uiText("xs")} ${props.valueTone === "warning" ? "text-warning" : "text-faint"}`}
              >
                {value()}
              </Text>
            )}
          </If>
          <Icon name="chevronRight" size={12} class="text-faint" />
        </View>
      }
    >
      {props.children}
    </Submenu>
  );
}
