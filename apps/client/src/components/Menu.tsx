// Menus drawn by the app: `nsh/base`'s Menu,
// ContextMenu, MenuItem, Submenu, MenuSeparator and Popover, which have no look of their own. Rows: an optional icon,
// a label with an optional line under it, a trailing value, and a subtle background fill for the chosen one.
import { uiFont, uiText } from "../platform/fonts.ts";
import { signal, Text, untracked, View, windowSize, type JSX } from "nsh";
import { Button as BaseButton, ContextMenu, Menu, MenuItem, MenuSeparator, Popover, Submenu } from "nsh/base";
import { noOrphan } from "@suco/shared";
import { fontSmoothingClass } from "../stores/ui.ts";
import { dismissOnNewModal } from "../platform/modals.ts";
import { Icon, type IconName } from "./Icon.tsx";
import {
  POPUP_ENDING,
  POPUP_FADE_ENDING,
  POPUP_FADE_STARTING,
  POPUP_MOTION,
  POPUP_STARTING,
  popupOriginFor,
} from "./motion.ts";

const POPUP = `min-w-56 max-w-80 rounded-[14px] border border-border bg-popover p-1.5 shadow-lg ${POPUP_MOTION}`;
const ROW_BASE = "group min-h-9 flex-row items-center gap-2.5 rounded-lg py-1.5 disabled:opacity-40";
const ROW = `${ROW_BASE} px-2.5 hover:bg-accent focus:bg-accent`;
const ROW_CHECKED = `${ROW_BASE} px-2.5 bg-foreground/10`;
const PANEL_ROW = `${ROW_BASE} hover:bg-accent focus-visible:bg-accent`;
const PANEL_ROW_CHECKED = `${ROW_BASE} bg-foreground/10`;

const POPUP_MARGIN = 8;
const POPUP_MIN_MAX_HEIGHT = 48;

function computePopupMaxHeight(event: {
  placement: "top" | "bottom" | "left" | "right";
  bounds: { origin: { y: number }; size: { height: number } };
  available: { height: number };
}): number {
  const winH = untracked(windowSize).height;
  const avail = event.available.height > 0 ? Math.floor(event.available.height) : winH - POPUP_MARGIN * 2;
  let winRoom = winH - POPUP_MARGIN * 2;
  if (event.placement === "bottom") {
    winRoom = Math.floor(winH - Math.max(POPUP_MARGIN, event.bounds.origin.y) - POPUP_MARGIN);
  } else if (event.placement === "top") {
    const bottom = Math.min(winH - POPUP_MARGIN, event.bounds.origin.y + event.bounds.size.height);
    winRoom = Math.floor(bottom - POPUP_MARGIN);
  }
  return Math.max(POPUP_MIN_MAX_HEIGHT, Math.min(avail, winRoom));
}

/** A menu its trigger opens, below it (above where there is no room), growing out of the trigger's side. */
export function PopupMenu(props: {
  /** What the trigger is, for screen readers. */
  label: string;
  trigger: JSX.Element;
  children: JSX.Element;
  /** The side of the trigger it opens on (the other side where it does not fit). */
  placement?: "top" | "bottom" | "right";
  align?: "start" | "end";
  /** A wider menu (rows with a line under the label). */
  wide?: boolean;
  /** It holds submenus: it only fades, so they do not take its scale. */
  submenus?: boolean;
  /** Open (the app's), changed in `onOpenChange`; without it the menu keeps its own. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  // NSH places a menu at its trigger's start edge unless told otherwise: the corner it grows from follows that.
  const align = () => props.align ?? "start";
  const origin = popupOriginFor(props.placement ?? "bottom", align());
  // Cap the popup to the room actually available on its chosen side inside the window so tall menus (such as
  // PermissionPicker in a short window) scroll cleanly instead of overflowing or clamping back over the trigger.
  const maxHeight = signal<number | undefined>(undefined);
  const localOpen = signal(false);
  const controlled = () => props.open !== undefined;
  const isOpen = () => (controlled() ? Boolean(props.open) : localOpen());
  const setOpen = (next: boolean) => {
    if (!next) maxHeight.set(undefined);
    if (!controlled()) localOpen.set(next);
    props.onOpenChange?.(next);
  };
  dismissOnNewModal(isOpen, () => setOpen(false));
  return (
    <Menu
      accessibilityLabel={props.label}
      open={isOpen()}
      onOpenChange={({ open }) => setOpen(open)}
      trigger={props.trigger}
      placement={props.placement}
      align={align()}
      offset={6}
      margin={POPUP_MARGIN}
      onPosition={(event) => {
        origin.onPosition(event);
        const next = computePopupMaxHeight(event);
        if (untracked(maxHeight) !== next) maxHeight.set(next);
      }}
      popupClass={`${POPUP} ${props.wide ? "w-80" : ""} ${uiFont()}`}
      popupStyle={maxHeight() !== undefined ? { ...origin.style(), maxHeight: maxHeight() } : origin.style()}
      popupStartingClass={props.submenus ? POPUP_FADE_STARTING : POPUP_STARTING}
      popupEndingClass={props.submenus ? POPUP_FADE_ENDING : POPUP_ENDING}
    >
      {props.children}
    </Menu>
  );
}

/**
 * A menu-styled popup backed by `Popover` instead of `Menu`: looks the same as `PopupMenu`, without `Menu`'s
 * pointer-hover-to-focus auto-scrolling inside `<Scroll>`. Use with `PanelRow` / `PanelDivider` / `<Button>` rather
 * than `MenuItem` or `MenuSeparator`.
 */
export function PopupPanel(props: {
  /** The model picker keeps its native system face. Its trigger is outside the detached panel. */
  fixedTypography?: boolean;
  /** What the trigger is, for screen readers. */
  label: string;
  trigger: JSX.Element;
  children: JSX.Element;
  /** The side of the trigger it opens on (the other side where it does not fit). */
  placement?: "top" | "bottom" | "right";
  align?: "start" | "end";
  /** A wider panel (rows with a line under the label or segmented controls). */
  wide?: boolean;
  /** Open (the app's), changed in `onOpenChange`; without it the popover keeps its own. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const align = () => props.align ?? "start";
  const origin = popupOriginFor(props.placement ?? "bottom", align());
  const maxHeight = signal<number | undefined>(undefined);
  const localOpen = signal(false);
  const controlled = () => props.open !== undefined;
  const isOpen = () => (controlled() ? Boolean(props.open) : localOpen());
  const setOpen = (next: boolean) => {
    if (!next) maxHeight.set(undefined);
    if (!controlled()) localOpen.set(next);
    props.onOpenChange?.(next);
  };
  dismissOnNewModal(isOpen, () => setOpen(false));
  return (
    <Popover
      accessibilityLabel={props.label}
      open={isOpen()}
      onOpenChange={({ open }) => setOpen(open)}
      trigger={props.trigger}
      placement={props.placement}
      align={align()}
      offset={6}
      margin={POPUP_MARGIN}
      closeOnEscape
      closeOnPressOutside
      onPosition={(event) => {
        origin.onPosition(event);
        const next = computePopupMaxHeight(event);
        if (untracked(maxHeight) !== next) maxHeight.set(next);
      }}
      popupClass={`${POPUP} ${props.wide ? "w-80" : ""} ${props.fixedTypography ? fontSmoothingClass() : uiFont()}`}
      popupStyle={maxHeight() !== undefined ? { ...origin.style(), maxHeight: maxHeight() } : origin.style()}
      popupStartingClass={POPUP_STARTING}
      popupEndingClass={POPUP_ENDING}
    >
      {props.children}
    </Popover>
  );
}

/** A menu the secondary click (or a held finger) on `trigger` opens at the pointer. It only fades: it has no trigger
 * side to grow from, and its submenus would take its scale. */
export function RowContextMenu(props: { trigger: JSX.Element; children: JSX.Element; disabled?: boolean }) {
  const localOpen = signal(false);
  dismissOnNewModal(localOpen, () => localOpen.set(false));
  return (
    <ContextMenu
      open={localOpen()}
      onOpenChange={({ open }) => localOpen.set(open)}
      trigger={props.trigger}
      disabled={props.disabled}
      offset={2}
      margin={8}
      popupClass={`${POPUP} ${uiFont()}`}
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
  return <MenuSeparator class="mx-1.5 my-1.5 h-px bg-border" />;
}

/** Divider for `PopupPanel` (plain `View`, never `MenuSeparator`). */
export function PanelDivider() {
  return <View class="mx-1.5 my-1.5 h-px bg-border" />;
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
    props.destructive ? "text-destructive" : props.warning ? "text-[#E58C82]" : "text-popover-foreground";
  const iconColor = () =>
    props.destructive ? "text-destructive" : props.warning ? "text-[#E58C82]" : "text-muted-foreground";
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

export function MenuRow(props: {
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
      class={`${props.checked ? ROW_CHECKED : ROW} ${props.description ? "items-start" : ""} ${props.class ?? ""}`}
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
  );
}

/** A menu-styled button row for `PopupPanel` (plain `Button`, never `MenuItem`). */
export function PanelRow(props: {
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
    <BaseButton
      accessibilityLabel={props.label}
      selected={props.checked}
      role={props.checked === undefined ? "menuitem" : props.radio ? "menuitemradio" : "menuitemcheckbox"}
      disabled={props.disabled}
      onPress={props.onSelect}
      class={`${props.checked ? PANEL_ROW_CHECKED : PANEL_ROW} ${props.indent ? "pl-9 pr-2.5" : "px-2.5"} ${props.description ? "items-start" : ""} ${props.class ?? ""}`}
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
        <View class={ROW}>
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
