// The web views that show HTML artifacts. A new one spends about 100 ms starting its web process, so a conversation
// with an HTML artifact keeps one blank view ready and a preview moves it into place. A view serves one preview and is
// destroyed with it: nothing an artifact stored or left running reaches another one.
import { cleanup, effect, type JSX, type Signal, signal, untracked, View, WebView } from "nsh";
import { memoryPressure } from "../../platform/memoryMonitor.ts";
import { SANDBOX_FRAME_BASE_URL } from "../../stores/htmlSandbox.ts";
import { effectiveSlotIdleMs } from "../../stores/memoryGovernor.ts";

/** Lets the conversation that asks for the view settle first. */
const WARM_DELAY_MS = 500;
const SPARE_IDLE_MS = 5 * 60_000;
const BLANK_PAGE = "<!doctype html>";

export interface PreviewPage {
  readonly html: string;
  /** The preview session's origin, the only one the view may load besides its wrapper page. */
  readonly origin: string;
  onMessage(data: string): void;
  onError(error: { message: string; code?: string }): void;
}

export interface PreviewView {
  readonly id: number;
  /** The view's node. Rendering it in a preview moves it there, out of `PreviewViews`. */
  readonly element: Signal<JSX.Element | null>;
  /** Set it once the node is in place: a page that starts loading out of sight sees a 1×1 viewport. */
  readonly page: Signal<PreviewPage | null>;
}

/** Whether the platform shows web views. Null until it has answered. */
export const webViewAvailable = signal<boolean | null>(null);

const views = signal<readonly PreviewView[]>([]);
const taken = signal(0);
let spare: PreviewView | null = null;
let lastId = 0;

function addView(): PreviewView {
  const view: PreviewView = {
    id: ++lastId,
    element: signal<JSX.Element | null>(null),
    page: signal<PreviewPage | null>(null),
  };
  views.update((all) => [...all, view]);
  return view;
}

/** The ready view, or a new one without it. The caller releases it. */
export function takePreviewView(): PreviewView {
  const view = spare ?? addView();
  spare = null;
  taken.update((n) => n + 1);
  return view;
}

export function releasePreviewView(view: PreviewView): void {
  view.element.set(null);
  views.update((all) => all.filter((v) => v !== view));
}

function dropSpare(): void {
  if (!spare) return;
  releasePreviewView(spare);
  spare = null;
}

/**
 * Owns every preview's web view, out of sight until a preview places it. Mounted once, at the window's root.
 * `warmFor` is what a view is kept ready for, null for nothing. A new value or a view taken restarts its idle time.
 */
export function PreviewViews(props: { warmFor: unknown }) {
  if (untracked(webViewAvailable) === null) {
    void WebView.available().then(webViewAvailable.set, () => webViewAvailable.set(false));
  }
  let lastWarmFor: unknown = null;
  let lastTaken = untracked(taken);
  let idleSince: number | null = null;
  let idleExpired = false;
  effect(() => {
    const warmFor = props.warmFor;
    const takenCount = taken();
    const level = memoryPressure();
    const available = webViewAvailable();

    if (warmFor !== lastWarmFor || takenCount !== lastTaken) {
      lastWarmFor = warmFor;
      lastTaken = takenCount;
      idleSince = warmFor === null ? null : Date.now();
      idleExpired = false;
    }

    if (warmFor === null || !available || idleExpired) {
      untracked(dropSpare);
      return;
    }

    const now = Date.now();
    idleSince ??= now;
    const idleMs = effectiveSlotIdleMs(SPARE_IDLE_MS, level);
    const remaining = idleMs <= 0 ? 0 : idleSince + idleMs - now;
    if (remaining <= 0) {
      idleExpired = true;
      untracked(dropSpare);
      return;
    }

    let warm: ReturnType<typeof setTimeout> | undefined;
    if (!spare) {
      const warmDelay = Math.max(0, idleSince + WARM_DELAY_MS - now);
      warm = setTimeout(() => {
        if (!idleExpired) spare ??= addView();
      }, warmDelay);
    }
    const idle = setTimeout(() => {
      idleExpired = true;
      dropSpare();
    }, remaining);
    cleanup(() => {
      if (warm !== undefined) clearTimeout(warm);
      clearTimeout(idle);
    });
  });
  cleanup(() => {
    spare = null;
    lastWarmFor = null;
    idleSince = null;
    idleExpired = false;
    views.set([]);
  });
  return (
    <View class="hidden">
      <Each of={views()} key={(view) => view.id}>
        {(item) => {
          const view = untracked(item);
          const element = (
            <WebView
              class="flex-1"
              html={view.page()?.html ?? BLANK_PAGE}
              baseUrl={SANDBOX_FRAME_BASE_URL}
              allowOrigin={view.page()?.origin}
              incognito
              onMessage={(event) => untracked(view.page)?.onMessage(event.data)}
              onError={(error) => {
                const page = untracked(view.page);
                if (page) page.onError(error);
                else if (view === spare) dropSpare();
              }}
            />
          );
          untracked(() => view.element.set(element));
          return <View>{element}</View>;
        }}
      </Each>
    </View>
  );
}
