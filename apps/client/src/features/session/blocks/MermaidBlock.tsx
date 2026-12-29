import { cleanup, colorScheme, computed, effect, Image, Scroll, signal, Text, untracked, View } from "nsh";
import { Tab, Tabs } from "nsh/base";
import { IconButton, RADIUS, SURFACE } from "../../../components/index.ts";
import { uiText } from "../../../platform/fonts.ts";
import { t } from "../../../platform/i18n.ts";
import { contentVisible } from "../../../platform/visibility.ts";
import {
  acquireMermaidDisplayLease,
  markMermaidDecodeFailed,
  mermaidAuthState,
  mermaidInvalidationVersion,
  mermaidReadyGeneration,
  type MermaidDisplayLease,
  type MermaidTheme,
  peekMermaidDiagram,
  requestMermaidDiagram,
} from "../../../services/mermaid.ts";
import {
  computeMermaidDisplaySize,
  type MermaidNaturalSize,
  nextMermaidBusyRetryDelay,
  resolveMermaidBlockEligibility,
  resolveMermaidPlaceholderSize,
} from "../../../stores/mermaidRender.ts";
import type { MarkdownFenceBlockInput, MarkdownNodeContext } from "../../markdown/nodeRegistry.tsx";
import { CodeBlock, CodeBlockContent } from "../../markdown/Markdown.tsx";
import { codeBlockKey, isToggled, setToggled } from "../expanded.ts";
import { copyText } from "../messageCopy.ts";

interface DisplayedMermaid {
  readonly source: string;
  readonly theme: MermaidTheme;
  readonly envKey: string;
  readonly invalidationVersion: number;
  readonly lease: MermaidDisplayLease;
}

export function MermaidBlock(props: { block: MarkdownFenceBlockInput; ctx: MarkdownNodeContext }) {
  const visible = contentVisible();
  const thread = () => props.ctx.stateThreadId?.() ?? props.ctx.threadId();
  const key = computed(() => `${codeBlockKey(props.ctx.owner() ?? "", props.block)}:${props.block.occurrenceIndex}`);
  // Other blocks share the toggle set. Their changes must not restart a busy retry.
  const sourceMode = computed(() => isToggled(`source:${key()}`));
  const zoomed = () => isToggled(`zoom:${key()}`);
  const theme = computed<MermaidTheme>(() => (colorScheme() === "dark" ? "dark" : "light"));

  const eligibility = computed(() => {
    const block = props.block;
    const liveTruncated = props.ctx.liveTruncated?.() === true;
    return resolveMermaidBlockEligibility({
      code: block.code,
      occurrenceIndex: block.occurrenceIndex,
      isClaimActive: block.isClaimActive?.(),
      liveTruncated,
      fenceState: () => props.ctx.fenceState?.(block) ?? "stale",
    });
  });
  const eligible = () => eligibility() === "eligible";

  // The source tab can outlive the native Image. Keep its switch back to the
  // diagram available without pinning SVG data or a Blob URL in a hidden tree.
  const showingSource = () => sourceMode() && eligible() && mermaidAuthState().envKey !== null;
  const wantsImage = () => visible() && eligible() && !sourceMode();

  const displayed = signal<DisplayedMermaid | null>(null);
  // Retain only natural dimensions (two numbers, zero image/SVG/Blob references) so releasing the lease
  // when hidden keeps the diagram card at its rendered height instead of collapsing back into a code block.
  const lastRenderedSize = signal<MermaidNaturalSize | null>(null);
  const loading = signal(false);
  const retryTick = signal(0);

  let mounted = true;
  let requestSeq = 0;
  let busyRetryCount = 0;
  let lastBusyIdentity = "";
  let busyRetryTimer: ReturnType<typeof setTimeout> | null = null;

  const clearBusyTimer = () => {
    if (busyRetryTimer !== null) {
      clearTimeout(busyRetryTimer);
      busyRetryTimer = null;
    }
  };

  const replaceDisplayed = (next: DisplayedMermaid | null) => {
    if (next) {
      const prevSize = untracked(lastRenderedSize);
      if (
        !prevSize ||
        prevSize.source !== next.source ||
        prevSize.naturalWidth !== next.lease.width ||
        prevSize.naturalHeight !== next.lease.height
      ) {
        lastRenderedSize.set({
          source: next.source,
          naturalWidth: next.lease.width,
          naturalHeight: next.lease.height,
        });
      }
    }
    const prev = untracked(displayed);
    if (prev === next) return;
    displayed.set(next);
    prev?.lease.release();
  };

  cleanup(() => {
    mounted = false;
    requestSeq += 1;
    clearBusyTimer();
    loading.set(false);
    const prev = untracked(displayed);
    if (prev) {
      displayed.set(null);
      prev.lease.release();
    }
  });

  effect(() => {
    const invVer = mermaidInvalidationVersion();
    const readyGen = mermaidReadyGeneration();
    const auth = mermaidAuthState();
    const needsImage = wantsImage();
    const currentSource = props.block.code;
    const currentTheme = theme();
    retryTick();

    clearBusyTimer();

    const prevSize = untracked(lastRenderedSize);
    if (prevSize && prevSize.source !== currentSource) {
      lastRenderedSize.set(null);
    }

    const prev = untracked(displayed);
    if (
      prev &&
      (prev.invalidationVersion !== invVer ||
        !needsImage ||
        prev.source !== currentSource ||
        prev.envKey !== auth.envKey)
    ) {
      replaceDisplayed(null);
    }

    if (!needsImage) {
      requestSeq += 1;
      loading.set(false);
      return;
    }

    const currentDisplayed = untracked(displayed);
    if (
      currentDisplayed &&
      currentDisplayed.source === currentSource &&
      currentDisplayed.theme === currentTheme &&
      currentDisplayed.invalidationVersion === invVer &&
      currentDisplayed.envKey === auth.envKey
    ) {
      loading.set(false);
      return;
    }

    if (auth.envKey !== null) {
      const peeked = peekMermaidDiagram(auth.envKey, currentSource, currentTheme);
      if (peeked.status === "hit") {
        const lease = acquireMermaidDisplayLease(
          auth.envKey,
          currentSource,
          currentTheme,
          peeked.payload,
          peeked.epoch,
        );
        if (lease) {
          requestSeq += 1;
          busyRetryCount = 0;
          loading.set(false);
          replaceDisplayed({
            source: currentSource,
            theme: currentTheme,
            envKey: auth.envKey,
            invalidationVersion: invVer,
            lease,
          });
          return;
        }
        lastRenderedSize.set(null);
      } else if (peeked.status === "failed") {
        requestSeq += 1;
        loading.set(false);
        lastRenderedSize.set(null);
        replaceDisplayed(null);
        return;
      }
    }

    if (!auth.canRequest || auth.envKey === null) {
      requestSeq += 1;
      loading.set(false);
      lastRenderedSize.set(null);
      return;
    }

    const targetIdentity = `${invVer}:${readyGen}:${auth.envKey}:${currentTheme}:${currentSource}`;
    if (targetIdentity !== lastBusyIdentity) {
      lastBusyIdentity = targetIdentity;
      busyRetryCount = 0;
    }

    const seq = ++requestSeq;
    const reqEnvKey = auth.envKey;
    const reqSource = currentSource;
    const reqTheme = currentTheme;
    const reqInvVer = invVer;
    loading.set(true);

    void requestMermaidDiagram(reqEnvKey, reqSource, reqTheme).then(
      (outcome) => {
        if (!mounted || seq !== requestSeq) return;
        if (
          untracked(mermaidInvalidationVersion) !== reqInvVer ||
          untracked(theme) !== reqTheme ||
          props.block.code !== reqSource ||
          !untracked(wantsImage)
        ) {
          loading.set(false);
          return;
        }

        if (outcome.status === "ok" || outcome.status === "hit") {
          const lease = acquireMermaidDisplayLease(reqEnvKey, reqSource, reqTheme, outcome.payload, outcome.epoch);
          if (!lease) {
            loading.set(false);
            lastRenderedSize.set(null);
            replaceDisplayed(null);
            return;
          }
          busyRetryCount = 0;
          loading.set(false);
          replaceDisplayed({
            source: reqSource,
            theme: reqTheme,
            envKey: reqEnvKey,
            invalidationVersion: reqInvVer,
            lease,
          });
          return;
        }

        if (outcome.status === "forbidden") {
          loading.set(false);
          lastRenderedSize.set(null);
          replaceDisplayed(null);
          return;
        }

        if (outcome.status === "stale") {
          loading.set(false);
          lastRenderedSize.set(null);
          return;
        }

        if (outcome.status === "transient") {
          if (outcome.autoRetry) {
            const delay = nextMermaidBusyRetryDelay(busyRetryCount);
            if (delay !== null) {
              busyRetryCount += 1;
              clearBusyTimer();
              loading.set(true);
              busyRetryTimer = setTimeout(() => {
                busyRetryTimer = null;
                if (!mounted || seq !== requestSeq) return;
                retryTick.set(untracked(retryTick) + 1);
              }, delay);
              return;
            }
          }
          loading.set(false);
          lastRenderedSize.set(null);
          return;
        }

        loading.set(false);
        lastRenderedSize.set(null);
        replaceDisplayed(null);
      },
      () => {
        if (!mounted || seq !== requestSeq) return;
        loading.set(false);
        lastRenderedSize.set(null);
      },
    );
  });

  const columnWidth = signal(0);
  const rendered = computed(() => {
    const item = displayed();
    if (!item) return null;
    const size = computeMermaidDisplaySize(item.lease.width, item.lease.height, zoomed(), columnWidth());
    if (!size) return null;
    return {
      item,
      size,
      imageKey: `${item.lease.url}:${size.width}x${size.height}`,
    };
  });

  const retainedPlaceholder = computed(() =>
    resolveMermaidPlaceholderSize({
      lastSize: lastRenderedSize(),
      currentSource: props.block.code,
      hasDisplayed: displayed() !== null,
      sourceMode: sourceMode(),
      eligible: eligible(),
      hasAuthEnv: mermaidAuthState().envKey !== null,
      visible: visible(),
      loading: loading(),
      zoomed: zoomed(),
      columnWidth: columnWidth(),
    }),
  );

  const handleImageError = (failed: DisplayedMermaid) => {
    const current = untracked(displayed);
    if (!current || current.lease.url !== failed.lease.url) return;
    markMermaidDecodeFailed(failed.envKey, failed.source, failed.theme, failed.lease.epoch);
    loading.set(false);
    lastRenderedSize.set(null);
    replaceDisplayed(null);
  };

  return (
    <If
      when={showingSource() || !!rendered() || !!retainedPlaceholder()}
      else={
        <CodeBlock block={props.block} owner={props.ctx.owner()} threadId={thread()} inCard={props.ctx.inCard?.()} />
      }
    >
      <View class={`w-full gap-2 ${RADIUS.xl} border border-border bg-background p-2`}>
        <View class="flex-row items-center gap-1">
          <Text class={`min-w-0 flex-1 pl-1 line-clamp-1 ${uiText("xs")} text-muted-foreground`}>
            {props.block.language}
          </Text>
          <Tabs
            accessibilityLabel={t("uiBlock.flowchartA11y")}
            class={SURFACE.segmentCompactTrack}
            indicatorClass={`inset-y-0.5 ${SURFACE.segmentCompactItem} bg-control-active shadow-sm`}
          >
            <Each of={["diagram", "source"]}>
              {(mode) => {
                const selected = () => sourceMode() === (mode() === "source");
                return (
                  <Tab
                    selected={selected()}
                    onPress={() => setToggled(`source:${key()}`, mode() === "source", thread())}
                    class={`group h-5 justify-center px-2 ${SURFACE.segmentCompactItem} cursor-pointer transition-colors duration-150 hover:bg-foreground/6 selected:hover:bg-transparent active:bg-accent focus-visible:outline-2 focus-visible:outline-ring`}
                  >
                    <Text
                      class={`${uiText("xs", 500)} ${selected() ? "text-foreground" : "text-muted-foreground group-hover:text-foreground"}`}
                    >
                      {mode() === "source" ? t("workbench.source") : t("message.diagram")}
                    </Text>
                  </Tab>
                );
              }}
            </Each>
          </Tabs>
          <If when={!sourceMode()} else={<View class="w-6" />}>
            <IconButton
              icon={zoomed() ? "restore" : "maximize"}
              size="xs"
              iconSize={16}
              tooltip
              label={zoomed() ? t("workbench.zoomOut") : t("workbench.zoomIn")}
              onPress={() => setToggled(`zoom:${key()}`, !zoomed(), thread())}
            />
          </If>
          <IconButton
            icon="copy"
            size="xs"
            iconSize={16}
            tooltip
            label={t("message.copyCode")}
            onPress={() => copyText(props.block.code)}
          />
        </View>
        <If
          when={rendered()}
          else={
            <If
              when={retainedPlaceholder()}
              else={
                <View selectable class="px-1 pb-1">
                  <CodeBlockContent block={props.block} owner={props.ctx.owner()} threadId={thread()} />
                </View>
              }
            >
              {(ph) => (
                <View
                  accessibilityLabel={t("uiBlock.flowchartA11y")}
                  class="w-full"
                  onLayout={({ bounds }) => columnWidth.set(bounds.size.width)}
                >
                  <View class="max-w-full self-center" style={{ width: ph().width, height: ph().height }} />
                </View>
              )}
            </If>
          }
        >
          {(view) => (
            <View
              accessibilityLabel={t("uiBlock.flowchartA11y")}
              class="w-full"
              onLayout={({ bounds }) => columnWidth.set(bounds.size.width)}
            >
              <Scroll horizontal class="max-w-full self-center" style={{ width: view().size.width }}>
                <Each of={[view().imageKey]} key={(k) => k}>
                  {() => (
                    <Image
                      src={view().item.lease.url}
                      fadeDuration={0}
                      onError={() => handleImageError(view().item)}
                      style={{
                        width: view().size.width,
                        height: view().size.height,
                        objectFit: "contain",
                      }}
                    />
                  )}
                </Each>
              </Scroll>
            </View>
          )}
        </If>
      </View>
    </If>
  );
}
