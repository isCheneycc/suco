import { uiFont, uiText } from "../platform/fonts.ts";
import { cleanup, createMotion, Overlay, Text, View } from "nsh";
import { Button as BaseButton, Toast } from "nsh/base";
import { dismissToast, pauseToast, resumeToast, toast, type ToastMessage, toastLeaving } from "../stores/toast.ts";
import { Icon } from "./Icon.tsx";

/** The shown toast, as a list of at most one (keyed by its id). */
const current = () => {
  const message = toast();
  return message ? [message] : [];
};

/** Shows the current toast at the bottom center of the window. Each toast is a view of its own (a new one replaces the
 * last at once, fresh: no swipe left over from it, read again by screen readers). */
export function ToastHost() {
  return (
    <Each of={current()} key={(message) => message.id}>
      {(message) => (
        <Overlay
          class={`absolute bottom-6 left-0 right-0 items-center ${uiFont()}`}
          style={{ pointerEvents: "box-none" }}
        >
          <ToastCard message={message()} />
        </Overlay>
      )}
    </Each>
  );
}

/** It rises a little as it fades in, and fades out quicker (`TOAST_EXIT_MS`). The rise is on a box around the toast:
 * the toast's own translation is its swipe's. With reduced motion it does not rise. */
function ToastCard(props: { message: ToastMessage }) {
  const rise = createMotion({ enter: { keyframes: { translateY: [8, 0] }, duration: 200, easing: "easeOut" } });
  cleanup(() => resumeToast(props.message.id));
  return (
    <View style={{ transform: rise.transform, pointerEvents: "box-none" }}>
      <Toast
        accessibilityLabel={props.message.text}
        onDismissRequest={() => dismissToast(props.message.id)}
        onMouseEnter={() => pauseToast(props.message.id)}
        onMouseLeave={() => resumeToast(props.message.id)}
        transitionStatus={toastLeaving() ? "ending" : "starting"}
        startingClass="opacity-0"
        endingClass="opacity-0 duration-150"
        class={`max-w-[480px] flex-row items-center gap-3 rounded-[10px] bg-foreground px-4 py-2.5 transition-opacity duration-200 ease-out-strong ${uiFont()}`}
        style={{ boxShadow: "0 10px 30px rgba(0, 0, 0, 0.2)" }}
      >
        <If when={props.message.tone === "error"}>
          <Icon name="warning" size={16} class="text-background" />
        </If>
        <Text class={`min-w-0 shrink ${uiText("sm")} text-background`}>{props.message.text}</Text>
        <If when={props.message.action}>
          {(action) => (
            <BaseButton
              accessibilityLabel={action().label}
              // Going, it takes no second press: its action runs once.
              disabled={toastLeaving()}
              onPress={() => {
                if (dismissToast(props.message.id)) action().run();
              }}
              class="rounded-md px-2 py-1 hover:bg-background/15"
            >
              <Text class={`${uiText("sm", 500)} text-background/80`}>{action().label}</Text>
            </BaseButton>
          )}
        </If>
      </Toast>
    </View>
  );
}
