// Intelligent UI L1 native zero-WebView host shell for validated `suco-ui` blocks.
// Prefers Host-precompiled IR (`precompiledUi`) with exact `rawHash` parity (M6), anchors interactive state
// stably by `(threadId, itemId, source, blockIndex)` with domain-normalized reconciliation (S1) and strict
// component-local isolation for anonymous renders (S2), computes one unified `renderSnapshot` per state update
// (M2 + M3), dispatches nodes via `UI_NODE_REGISTRY`, and isolates faults inside `<ErrorBoundary>`.
import { computed, effect, ErrorBoundary, signal, Text, untracked, View } from "nsh";
import {
  type ContentBlockEnvelope,
  type PrecompiledUiEntry,
  type PrecompiledUiSource,
  UI_BLOCK_TYPE,
  UI_BLOCK_VERSION,
} from "@suco/protocol/client";
import {
  type CompiledUiBlock,
  isSafeUiKey,
  type UiBlockCompileResult,
  type UiButtonSubmitAction,
  type UiDocumentRenderSnapshot,
  type UiStateRecord,
} from "@suco/shared";
import { replyText, uiBodyFont, uiText } from "../../../platform/fonts.ts";
import { t } from "../../../platform/i18n.ts";
import { describeFailure } from "../../../services/host.ts";
import { buildUiSubmittedActionRef, type UiBlockActionPort } from "../../../stores/uiActions.ts";
import {
  compileUiBlockCached,
  deleteUiBlockState,
  evaluateUiRenderSnapshot,
  evaluateUiVisible,
  isInteractiveOpacityAllowed,
  loadUiBlockStateSnapshot,
  readUiRenderedText,
  reconcileUiBlockStateSnapshot,
  resolvePrecompiledUiResult,
  resolveUiFallbackDisplayText,
  saveUiBlockState,
  UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE,
  UI_INTERACTIVE_NODE_TYPES,
  uiBlockStateKey,
  updateUiStateKey,
} from "../../../stores/uiBlockRuntime.ts";
import type { UiNodeRenderContext } from "./uiNodeContext.ts";
import { renderRegisteredUiNode } from "./uiNodeRegistry.ts";

/** Graceful plain-text degradation when a `suco-ui` / content block fails validation, exceeds budget, or hits a render error. */
export function UiBlockFallbackCard(props: {
  fallbackText: string;
  /** Retained for caller compatibility; raw payloads stay out of chat UI. */
  raw?: string;
  /** Retained for caller compatibility; raw payloads stay out of chat UI. */
  rawValue?: unknown;
  /** Diagnostic reason logged via `console.warn` without exposing internal codes in the chat UI. */
  detail?: string;
  /** Retained for caller compatibility. */
  onRetry?: () => void;
}) {
  let lastLoggedDetail: string | undefined;
  effect(() => {
    const detail = props.detail?.trim();
    if (!detail) {
      lastLoggedDetail = undefined;
      return;
    }
    if (detail !== lastLoggedDetail) {
      lastLoggedDetail = detail;
      console.warn("[suco-ui] degraded to plain text:", detail);
    }
  });

  const text = () => resolveUiFallbackDisplayText(props.fallbackText, props.raw);
  return (
    <View class="my-1 w-full">
      <If
        when={text() !== ""}
        else={<Text class={`${uiText("xs")} text-faint`}>{t("uiBlock.fallbackNoticeEmpty")}</Text>}
      >
        <View class="w-full gap-1">
          <View selectable>
            <Text class={`${replyText()} ${uiBodyFont()} text-foreground`}>{text()}</Text>
          </View>
          <Text class={`${uiText("xs")} text-faint`}>{t("uiBlock.fallbackNotice")}</Text>
        </View>
      </If>
    </View>
  );
}

function UiBlockErrorFallback(props: {
  error: unknown;
  reset: () => void;
  stateKey: () => string | null;
  compiled: () => UiBlockCompileResult | null;
  input: () => string | ContentBlockEnvelope;
  fallbackText: string;
}) {
  const failedKey = untracked(props.stateKey);
  const failedCompiled = untracked(props.compiled);
  const failedInput = untracked(props.input);
  effect(() => {
    if (props.stateKey() !== failedKey || props.compiled() !== failedCompiled || props.input() !== failedInput) {
      props.reset();
    }
  });
  return (
    <UiBlockFallbackCard
      fallbackText={props.fallbackText}
      raw={(() => {
        const v = props.input();
        return typeof v === "string" ? v : undefined;
      })()}
      rawValue={(() => {
        const v = props.input();
        return typeof v === "string" ? undefined : v;
      })()}
      detail={describeFailure(props.error)}
      onRetry={props.reset}
    />
  );
}

function CompiledUiBlockView(props: {
  doc: CompiledUiBlock;
  stateKey: string | null;
  isPartial?: boolean;
  readOnly?: boolean;
  onOpenFile?: (path: string, line?: number, endLine?: number) => void;
  onSubmitAction?: (action: UiButtonSubmitAction, formattedMessage: string) => void;
  isActionSubmitted?: (actionId: string) => boolean;
  isActionPending?: (actionId: string) => boolean;
}) {
  const isReadOnly = () => props.isPartial === true || props.readOnly === true;
  const initialKey = untracked(() => props.stateKey);
  const initialDoc = untracked(() => props.doc);
  const initialPartial = untracked(() => props.isPartial === true);
  const initialReadOnly = untracked(isReadOnly);
  const initialSnap =
    initialKey !== null
      ? loadUiBlockStateSnapshot(initialKey, initialDoc, { preserveUnknownTouched: initialPartial })
      : reconcileUiBlockStateSnapshot(undefined, initialDoc, undefined, { preserveUnknownTouched: initialPartial });
  const localState = signal<Readonly<UiStateRecord>>(initialSnap.state);
  let touchedKeys = new Set<string>(initialSnap.touched);

  let lastKey = initialKey;
  let lastDoc = initialDoc;
  let lastPartial = initialPartial;
  let lastReadOnly = initialReadOnly;
  effect(() => {
    const nextKey = props.stateKey;
    const nextDoc = props.doc;
    const nextPartial = props.isPartial === true;
    const nextReadOnly = isReadOnly();
    if (nextKey === lastKey && nextDoc === lastDoc && nextPartial === lastPartial && nextReadOnly === lastReadOnly) {
      return;
    }
    const sameBlock = nextKey === lastKey;
    lastKey = nextKey;
    lastDoc = nextDoc;
    lastPartial = nextPartial;
    lastReadOnly = nextReadOnly;
    const reconcileOptions = { preserveUnknownTouched: nextPartial };
    if (sameBlock) {
      const current = untracked(localState);
      const snap = reconcileUiBlockStateSnapshot(current, nextDoc, touchedKeys, reconcileOptions);
      touchedKeys = snap.touched;
      localState.set(snap.state);
      // M4 + M3-R2: never mutate or prune shared state cache while rendering read-only/partial previews.
      if (!nextReadOnly && nextKey !== null) {
        if (snap.touched.size > 0) saveUiBlockState(nextKey, snap.state, snap.touched);
        else deleteUiBlockState(nextKey);
      }
      return;
    }
    const snap =
      nextKey !== null
        ? loadUiBlockStateSnapshot(nextKey, nextDoc, reconcileOptions)
        : reconcileUiBlockStateSnapshot(undefined, nextDoc, undefined, reconcileOptions);
    touchedKeys = snap.touched;
    localState.set(snap.state);
  });

  // M2 + M3 + MF-2: evaluate computed scope, unique `visibleWhen`/`disabledWhen` conditions, dynamic exprValues,
  // and templates in one budgeted snapshot.
  const renderSnapshot = computed<UiDocumentRenderSnapshot>(() => evaluateUiRenderSnapshot(props.doc, localState()));

  const setKey: UiNodeRenderContext["setKey"] = (key, value) => {
    // M1/S1 + M3-R2: partial and truncated-snapshot previews are strictly read-only and never mutate state or shared cache.
    if (untracked(isReadOnly)) return;
    if (!isSafeUiKey(key)) return;
    if (typeof value === "number" && !Number.isFinite(value)) return;
    const current = untracked(localState);
    const next = updateUiStateKey(current, key, value);
    const newlyTouched = !touchedKeys.has(key);
    if (next === current && !newlyTouched) return;
    touchedKeys.add(key);
    if (next !== current) localState.set(next);
    // S2: anonymous blocks (`stateKey === null`) keep strictly local state and never write shared cache.
    const currentKey = untracked(() => props.stateKey);
    if (currentKey !== null) {
      saveUiBlockState(currentKey, next, touchedKeys);
    }
  };

  const setKeys: UiNodeRenderContext["setKeys"] = (updates) => {
    // M1/S1 + M3-R2: partial and truncated-snapshot previews are strictly read-only and never mutate state or shared cache.
    if (untracked(isReadOnly)) return;
    const current = untracked(localState);
    let next: UiStateRecord | null = null;
    const changed: string[] = [];
    for (const key of Object.keys(updates)) {
      if (!isSafeUiKey(key)) continue;
      const val = updates[key];
      if (typeof val !== "boolean" && typeof val !== "string" && !(typeof val === "number" && Number.isFinite(val))) {
        continue;
      }
      const normalized = typeof val === "number" && val === 0 ? 0 : val;
      if (Object.hasOwn(current, key) && Object.is(current[key], normalized)) {
        continue;
      }
      next ??= { ...current };
      next[key] = normalized;
      changed.push(key);
    }
    if (!next) return;
    for (const key of changed) touchedKeys.add(key);
    localState.set(next);
    const currentKey = untracked(() => props.stateKey);
    if (currentKey !== null) {
      saveUiBlockState(currentKey, next, touchedKeys);
    }
  };

  const formatText = (template: string) => readUiRenderedText(renderSnapshot(), template);
  const isVisible: UiNodeRenderContext["isVisible"] = (condition) => evaluateUiVisible(condition, renderSnapshot());

  // M3: propagate cumulative `effectiveOpacity` downward and never mount interactive targets under invisible subtrees.
  const makeCtx = (effectiveOpacity: number): UiNodeRenderContext => {
    const scopedCtx: UiNodeRenderContext = {
      doc: () => props.doc,
      state: localState,
      snapshot: renderSnapshot,
      renderSnapshot,
      scope: () => renderSnapshot().scope,
      effectiveOpacity,
      get isPartial() {
        return props.isPartial === true;
      },
      get readOnly() {
        return isReadOnly();
      },
      setKey,
      setKeys,
      formatText,
      isVisible,
      renderNode: (node, nextOpacity = effectiveOpacity) => {
        const blockedByOpacity = UI_INTERACTIVE_NODE_TYPES.has(node.type) && !isInteractiveOpacityAllowed(nextOpacity);
        if (blockedByOpacity) return null;
        const childCtx = nextOpacity === effectiveOpacity ? scopedCtx : makeCtx(nextOpacity);
        return <If when={childCtx.isVisible(node.visibleWhen)}>{renderRegisteredUiNode(node, childCtx)}</If>;
      },
      get onOpenFile() {
        if (isReadOnly()) return undefined;
        const fn = props.onOpenFile;
        return fn ? (path: string, line?: number, endLine?: number) => fn(path, line, endLine) : undefined;
      },
      get onSubmitAction() {
        if (isReadOnly()) return undefined;
        const fn = props.onSubmitAction;
        return fn
          ? (action: UiButtonSubmitAction, formattedMessage: string) => fn(action, formattedMessage)
          : undefined;
      },
      get isActionSubmitted() {
        if (isReadOnly()) return undefined;
        const fn = props.isActionSubmitted;
        return fn ? (actionId: string) => fn(actionId) : undefined;
      },
      get isActionPending() {
        if (isReadOnly()) return undefined;
        const fn = props.isActionPending;
        return fn ? (actionId: string) => fn(actionId) : undefined;
      },
    };
    return scopedCtx;
  };

  const ctx = makeCtx(1);

  const topTitle = () => (props.doc.title ? ctx.formatText(props.doc.title) : "");
  return (
    <View class="my-1.5 w-full gap-2">
      <If when={topTitle() !== "" && props.doc.root.type !== "card"}>
        <View selectable>
          <Text class={`${uiText(14, 600, 20)} text-foreground`}>{topTitle()}</Text>
        </View>
      </If>
      {ctx.renderNode(props.doc.root)}
    </View>
  );
}

/**
 * Renders an untrusted `suco-ui` block (raw fenced JSON string or structured `ContentBlockEnvelope`) into
 * native NSH components + `nsh/base/plot` GPU charts. Prefers Host-precompiled IR (`precompiledUi`) with
 * exact `rawHash` verification and safe local fallback, and anchors interactive state stably by
 * `${threadId}\0${owner}\0${source}\0${blockIndex}` (or component-local state when anonymous).
 */
export function NativeUiBlock(props: {
  input: string | ContentBlockEnvelope;
  threadId?: string;
  owner?: string;
  source?: PrecompiledUiSource;
  blockIndex?: number;
  precompiledUi?: readonly PrecompiledUiEntry[];
  /** True while rendering an unclosed streaming fence via Host-precompiled `partial` IR (never falls back to strict parse). */
  streamingUnclosed?: boolean;
  /** Pre-validated streaming partial compile result provided when `streamingUnclosed` is true. */
  streamingPartialResult?: UiBlockCompileResult | null;
  /** True when interactive controls, state mutations, file links, and submit actions must stay read-only (`isUnclosed || liveTruncated`, M3-R2). */
  readOnly?: boolean;
  onOpenFile?: (path: string, line?: number, endLine?: number) => void;
  actionPort?: UiBlockActionPort;
  onSubmitAction?: (action: UiButtonSubmitAction, formattedMessage: string) => void;
  isActionSubmitted?: (actionId: string) => boolean;
  isActionPending?: (actionId: string) => boolean;
}) {
  const source = (): PrecompiledUiSource => props.source ?? (typeof props.input === "string" ? "fence" : "block");
  const blockIndex = () => props.blockIndex ?? 0;
  const isUnclosedPartial = () => props.streamingUnclosed === true;
  const isReadOnly = () => isUnclosedPartial() || props.readOnly === true;
  let hasClosedCache = false;
  let cachedClosedSource: PrecompiledUiSource = "fence";
  let cachedClosedIndex = -1;
  let cachedClosedInput: string | ContentBlockEnvelope | undefined;
  let cachedClosedResult: UiBlockCompileResult | null = null;
  const compiled = computed<UiBlockCompileResult | null>(() => {
    if (isUnclosedPartial()) {
      hasClosedCache = false;
      cachedClosedInput = undefined;
      cachedClosedResult = null;
      return props.streamingPartialResult ?? null;
    }
    const src = source();
    const idx = blockIndex();
    const input = props.input;
    if (
      hasClosedCache &&
      src === cachedClosedSource &&
      idx === cachedClosedIndex &&
      Object.is(input, cachedClosedInput)
    ) {
      return cachedClosedResult;
    }
    const result = resolvePrecompiledUiResult(props.precompiledUi, src, idx, input) ?? compileUiBlockCached(input);
    hasClosedCache = true;
    cachedClosedSource = src;
    cachedClosedIndex = idx;
    cachedClosedInput = input;
    cachedClosedResult = result;
    return result;
  });
  const stateKey = computed(() => uiBlockStateKey(props.threadId, props.owner, source(), blockIndex()));
  // Block-scoped submit binding anchored to exact `(owner, source, blockIndex)` so sibling fences/blocks never collide.
  const boundAction = computed(() => {
    if (isReadOnly()) return null;
    const port = props.actionPort;
    if (!port) return null;
    const probe = buildUiSubmittedActionRef({
      itemId: props.owner,
      source: source(),
      blockIndex: blockIndex(),
      actionId: "a",
    });
    if (!probe) return null;
    return {
      submit: (action: UiButtonSubmitAction, formattedMessage: string) => {
        const ref = buildUiSubmittedActionRef({
          itemId: probe.sourceItemId,
          source: probe.source,
          blockIndex: probe.blockIndex,
          actionId: action.actionId,
        });
        if (!ref) return;
        port.submit(ref, formattedMessage);
      },
      isSubmitted: (actionId: string) => {
        const ref = buildUiSubmittedActionRef({
          itemId: probe.sourceItemId,
          source: probe.source,
          blockIndex: probe.blockIndex,
          actionId,
        });
        return ref ? port.isSubmitted(ref) : false;
      },
      isPending: (actionId: string) => {
        const ref = buildUiSubmittedActionRef({
          itemId: probe.sourceItemId,
          source: probe.source,
          blockIndex: probe.blockIndex,
          actionId,
        });
        return ref ? port.isPending(ref) : false;
      },
    };
  });
  const okDoc = computed(() => {
    const result = compiled();
    return result !== null && result.ok ? result.doc : null;
  });
  const failedResult = computed(() => {
    const result = compiled();
    return result !== null && !result.ok ? result : null;
  });

  return (
    <ErrorBoundary
      fallback={(error, reset) => {
        const current = untracked(compiled);
        const fallbackText = current === null ? "" : current.ok ? current.doc.fallbackText : current.fallbackText;
        return (
          <UiBlockErrorFallback
            error={error}
            reset={reset}
            stateKey={stateKey}
            compiled={compiled}
            input={() => props.input}
            fallbackText={fallbackText}
          />
        );
      }}
    >
      {/* M3: native `<View>` wrapper restores dynamic tracking inside NSH `<ErrorBoundary>` (`untracked_with`). */}
      <View class="w-full">
        <If
          when={okDoc()}
          else={
            <If when={failedResult()}>
              {(err) => (
                <UiBlockFallbackCard
                  fallbackText={err().fallbackText}
                  raw={typeof props.input === "string" ? props.input : undefined}
                  rawValue={typeof props.input === "string" ? undefined : props.input}
                  detail={err().reason}
                />
              )}
            </If>
          }
        >
          {(doc) => (
            <CompiledUiBlockView
              doc={doc()}
              stateKey={stateKey()}
              isPartial={isUnclosedPartial()}
              readOnly={isReadOnly()}
              onOpenFile={isReadOnly() ? undefined : props.onOpenFile}
              onSubmitAction={
                isReadOnly()
                  ? undefined
                  : (boundAction()?.submit ?? (props.actionPort === undefined ? props.onSubmitAction : undefined))
              }
              isActionSubmitted={
                isReadOnly()
                  ? undefined
                  : (boundAction()?.isSubmitted ??
                    (props.actionPort === undefined ? props.isActionSubmitted : undefined))
              }
              isActionPending={
                isReadOnly()
                  ? undefined
                  : (boundAction()?.isPending ?? (props.actionPort === undefined ? props.isActionPending : undefined))
              }
            />
          )}
        </If>
      </View>
    </ErrorBoundary>
  );
}

type PlannedStructuredBlock =
  | { readonly kind: "native"; readonly block: ContentBlockEnvelope; readonly blockIndex: number }
  | { readonly kind: "over_budget"; readonly block: ContentBlockEnvelope; readonly blockIndex: number }
  | { readonly kind: "unsupported_type"; readonly block: ContentBlockEnvelope; readonly blockIndex: number }
  | { readonly kind: "unsupported_version"; readonly block: ContentBlockEnvelope; readonly blockIndex: number };

/**
 * Renders structured `assistant_message.blocks` below reply Markdown (M13), sharing the per-message
 * `UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE` (4) native budget with fenced ```` ```suco-ui ```` blocks (M2).
 * Preserves each block's original `blocks` array index (`source: "block"`) to align 1:1 with Host `precompiledUi`.
 */
export function AssistantContentBlocks(props: {
  threadId?: string;
  owner?: string;
  blocks: readonly ContentBlockEnvelope[];
  precompiledUi?: readonly PrecompiledUiEntry[];
  /** Number of fenced ```` ```suco-ui ```` blocks already rendered in the same message's Markdown body. */
  fencedUiCount: number;
  onOpenFile?: (path: string, line?: number, endLine?: number) => void;
  actionPort?: UiBlockActionPort;
  onSubmitAction?: (action: UiButtonSubmitAction, formattedMessage: string) => void;
  isActionSubmitted?: (actionId: string) => boolean;
  isActionPending?: (actionId: string) => boolean;
}) {
  const planned = computed<readonly PlannedStructuredBlock[]>(() => {
    let remaining = Math.max(0, UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE - props.fencedUiCount);
    return props.blocks.map((block, idx) => {
      if (block.type !== UI_BLOCK_TYPE) {
        return { kind: "unsupported_type", block, blockIndex: idx };
      }
      if (block.version !== UI_BLOCK_VERSION) {
        return { kind: "unsupported_version", block, blockIndex: idx };
      }
      if (remaining <= 0) {
        return { kind: "over_budget", block, blockIndex: idx };
      }
      remaining -= 1;
      return { kind: "native", block, blockIndex: idx };
    });
  });

  return (
    <If when={props.blocks.length > 0}>
      <View class="w-full gap-1.5 pt-1">
        <Each of={planned()}>
          {(entry) => {
            const item = entry();
            if (item.kind === "native") {
              return (
                <NativeUiBlock
                  input={item.block}
                  threadId={props.threadId}
                  owner={props.owner}
                  source="block"
                  blockIndex={item.blockIndex}
                  precompiledUi={props.precompiledUi}
                  onOpenFile={props.onOpenFile}
                  actionPort={props.actionPort}
                  onSubmitAction={props.onSubmitAction}
                  isActionSubmitted={props.isActionSubmitted}
                  isActionPending={props.isActionPending}
                />
              );
            }
            const detail =
              item.kind === "unsupported_type"
                ? `unsupported_type:${item.block.type}`
                : item.kind === "unsupported_version"
                  ? `unsupported_version:${item.block.version}`
                  : `budget_exceeded:${UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE}`;
            return <UiBlockFallbackCard fallbackText={item.block.fallbackText} rawValue={item.block} detail={detail} />;
          }}
        </Each>
      </View>
    </If>
  );
}
