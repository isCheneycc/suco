// Native OpenUI host shell wrapping the platform-registered `suco/openui` SwiftUI component
// (`OpenUIView` + `SucoOpenUILibrary`). Delivers one atomic `OpenUiSnapshot` prop (eliminating
// prop tearing and JS reactive cascades), anchors restorable state externally by `blockId` in
// `openUiBlockState.ts`, bridges `SubmitButton` via `UiBlockActionPort` and `FileRef` via `onOpenFile`,
// enforces graded callback validation, and degrades strictly on explicit `status.state === "rejected"`.
import { colorScheme, computed, nativeComponent, openUrl, signal, untracked, View } from "nsh";
import { OpenUiRuntime } from "suco-native";
import { OPENUI_FENCE_LANGUAGE } from "@suco/protocol/client";
import { t } from "../../../platform/i18n.ts";
import { touchMapLru } from "../../../stores/boundedCache.ts";
import {
  allocOpenUiInstanceId,
  isOpenUiActionEventAllowed,
  isOpenUiDiagnosticEventAllowed,
  isOpenUiStateChangeEventAllowed,
  loadOpenUiBlockState,
  OPENUI_BLOCK_STATE_MAX_ENTRIES,
  type OpenUiBlockSourceKind,
  openUiBlockStateKey,
  type OpenUiFailureCode,
  type OpenUiPhase,
  type OpenUiProgramStateName,
  type OpenUiSnapshot,
  saveOpenUiBlockState,
  shouldOpenUiDegrade,
  transitionOpenUiSnapshot,
} from "../../../stores/openUiBlockState.ts";
import { showToast } from "../../../stores/toast.ts";
import { buildUiSubmittedActionRef, type UiBlockActionPort } from "../../../stores/uiActions.ts";
import { ContentBlockFallbackCard } from "./ContentBlockFallbackCard.tsx";

export { OPENUI_FENCE_LANGUAGE };

export interface OpenUiBridgeError {
  readonly source: string;
  readonly code: string;
  readonly message: string;
  readonly statementId?: string | null;
  readonly component?: string | null;
  readonly path?: string | null;
  readonly hint?: string | null;
}

export interface OpenUiBridgeFailureEventPayload {
  readonly source: string;
  readonly code: string;
  readonly eventName?: string;
  readonly message: string;
}

export interface OpenUiActionEventPayload {
  readonly blockId: string;
  readonly instanceId: number;
  readonly contentRevision: number;
  readonly type: "submit" | "open_file" | "open_url" | "continue_conversation" | "custom";
  readonly actionId?: string | null;
  readonly message?: string | null;
  readonly url?: string | null;
  readonly path?: string | null;
  readonly line?: number | null;
  readonly endLine?: number | null;
  readonly customName?: string | null;
  readonly contextJson?: string | null;
  readonly formName?: string | null;
  readonly formStateJson?: string | null;
  readonly paramsJson: string;
}

export interface OpenUiStateChangePayload {
  readonly blockId: string;
  readonly instanceId: number;
  readonly stateJson: string;
}

export interface OpenUiErrorsPayload {
  readonly blockId: string;
  readonly instanceId: number;
  readonly revision: number;
  readonly contentRevision: number;
  readonly errors: readonly OpenUiBridgeError[];
}

export interface OpenUiStatusPayload {
  readonly blockId: string;
  readonly instanceId: number;
  readonly revision: number;
  readonly contentRevision: number;
  readonly state: OpenUiProgramStateName;
  readonly failureCode?: OpenUiFailureCode | null;
  readonly errorCount: number;
  readonly blockedCalls: readonly string[];
}

interface SucoOpenUiNativeProps {
  snapshot: OpenUiSnapshot;
}

interface SucoOpenUiNativeEvents {
  action: OpenUiActionEventPayload;
  stateChange: OpenUiStateChangePayload;
  error: OpenUiErrorsPayload;
  status: OpenUiStatusPayload;
  bridgeError: OpenUiBridgeFailureEventPayload;
}

const SucoOpenUiNativeView = nativeComponent<SucoOpenUiNativeProps, SucoOpenUiNativeEvents>("suco/openui", {
  props: ["snapshot"],
  events: ["action", "stateChange", "error", "status", "bridgeError"],
});

let nextAnonymousBlockId = 1;
const EMPTY_ACTION_IDS: readonly string[] = [];
// SwiftUI reports intrinsic heights only after the list has laid out each native view.
// Keep a small, in-memory hint per stable block so remounting a conversation doesn't
// collapse all of its cards to zero first. Never retain the source or a native view.
const measuredHeights = new Map<string, number>();
const currentOpenUiTheme = (): "light" | "dark" => (colorScheme() === "dark" ? "dark" : "light");

function openExternalWebUrl(url: string): void {
  if (!/^https?:\/\//i.test(url)) return;
  openUrl(url).then(
    ({ opened }) => {
      if (!opened) showToast(t("message.openLinkNoApp"), { tone: "error" });
    },
    (error: unknown) => {
      showToast(t("dock.openLinkFailed", { error: error instanceof Error ? error.message : String(error) }), {
        tone: "error",
      });
    },
  );
}

export interface OpenUiBlockProps {
  source: string;
  threadId?: string;
  owner?: string;
  sourceKind?: OpenUiBlockSourceKind;
  blockIndex?: number;
  phase?: OpenUiPhase;
  isStreaming?: boolean;
  readOnly?: boolean;
  recordedOnly?: boolean;
  canSubmit?: boolean;
  fallbackText?: string;
  actionPort?: UiBlockActionPort;
  onOpenFile?: (path: string, line?: number, endLine?: number) => void;
  onAction?: (event: OpenUiActionEventPayload) => void;
  onStatus?: (status: OpenUiStatusPayload) => void;
}

/**
 * Renders one OpenUI Lang block via macOS (and future iOS) native SwiftUI `OpenUIView`.
 * Produces one atomic immutable `OpenUiSnapshot` per reactive update and degrades strictly on
 * explicit native rejection (`status.state === "rejected"`) or unavailable runtime.
 */
export function OpenUiBlock(props: OpenUiBlockProps) {
  const anonymousId = `anon:${nextAnonymousBlockId++}`;
  const sourceKind = (): OpenUiBlockSourceKind => props.sourceKind ?? "openuiFence";
  const blockIndex = () => props.blockIndex ?? 0;
  const phase = (): OpenUiPhase => props.phase ?? (props.isStreaming === true ? "streaming" : "final");
  const isReadOnly = () => props.readOnly === true;
  const isRecordedOnly = () => props.recordedOnly === true;
  const canSubmit = () =>
    phase() === "final" && !isReadOnly() && props.canSubmit !== false && props.actionPort !== undefined;

  const stateKey = computed(() => openUiBlockStateKey(props.threadId, props.owner, sourceKind(), blockIndex()));
  const blockId = computed(() => stateKey() ?? anonymousId);
  const measuredKey = signal<string | null>(null);
  const reservedHeight = () => {
    const key = stateKey();
    return key && measuredKey() !== key && phase() === "final" ? measuredHeights.get(key) : undefined;
  };

  // Single-button Host-backed submitted/pending locks (never persisted into restorable Swift local state).
  const submittedActionIds = computed<readonly string[]>(() => {
    if (phase() !== "final" || isReadOnly() || !props.actionPort?.listSubmittedIds || !props.owner) {
      return EMPTY_ACTION_IDS;
    }
    return props.actionPort.listSubmittedIds(props.owner, sourceKind(), blockIndex());
  });
  const pendingActionIds = computed<readonly string[]>(() => {
    if (phase() !== "final" || isReadOnly() || !props.actionPort?.listPendingIds || !props.owner) {
      return EMPTY_ACTION_IDS;
    }
    return props.actionPort.listPendingIds(props.owner, sourceKind(), blockIndex());
  });

  // Single atomic snapshot transition (zero cascading `effect`s, zero prop tearing).
  let prevSnapshot: OpenUiSnapshot | null = null;
  let prevRecordedOnly = false;
  const snapshot = computed<OpenUiSnapshot>(() => {
    const nextBlockId = blockId();
    const nextStateKey = stateKey();
    const nextRecordedOnly = isRecordedOnly();
    const nextReadOnly = isReadOnly();
    const nextPhase = phase();
    const exitingRecordedOnly = prevSnapshot !== null && prevRecordedOnly && !nextRecordedOnly && !nextReadOnly;
    prevRecordedOnly = nextRecordedOnly;

    const next = transitionOpenUiSnapshot(
      prevSnapshot,
      {
        blockId: nextBlockId,
        source: props.source,
        phase: nextPhase,
        readOnly: nextReadOnly,
        canSubmit: canSubmit(),
        theme: currentOpenUiTheme(),
        submittedActionIds: submittedActionIds(),
        pendingActionIds: pendingActionIds(),
        reset: exitingRecordedOnly,
        loadInitialState: () => loadOpenUiBlockState(nextStateKey),
      },
      allocOpenUiInstanceId,
    );
    prevSnapshot = next;
    return next;
  });

  const acceptedStatus = signal<OpenUiStatusPayload | null>(null);
  const acceptedErrors = signal<OpenUiErrorsPayload | null>(null);

  const nativeAvailable = OpenUiRuntime.available();

  const shouldDegrade = computed(() => shouldOpenUiDegrade(snapshot(), nativeAvailable, acceptedStatus()));

  const fallbackDetail = computed(() => {
    if (!nativeAvailable) return "openui_native_unavailable";
    const snap = snapshot();
    const status = acceptedStatus();
    const errsPayload = acceptedErrors();
    const matchingErrors =
      errsPayload &&
      errsPayload.blockId === snap.blockId &&
      errsPayload.instanceId === snap.instanceId &&
      errsPayload.contentRevision === snap.contentRevision
        ? errsPayload.errors
        : [];
    if (matchingErrors.length > 0) {
      return matchingErrors.map((e) => `${e.code}: ${e.message}`).join("; ");
    }
    if (status?.failureCode) return status.failureCode;
    return "openui_rejected";
  });

  return (
    <View class="my-1.5 w-full" style={{ minHeight: shouldDegrade() ? undefined : reservedHeight() }}>
      <If
        when={!shouldDegrade()}
        else={
          <ContentBlockFallbackCard
            fallbackText={props.fallbackText ?? ""}
            raw={props.source}
            detail={fallbackDetail()}
          />
        }
      >
        <SucoOpenUiNativeView
          class="w-full"
          onLayout={({ bounds }) => {
            const key = stateKey();
            const { width, height } = bounds.size;
            if (!key || phase() !== "final" || width <= 0 || height <= 0 || !Number.isFinite(height)) return;
            touchMapLru(measuredHeights, key, height, OPENUI_BLOCK_STATE_MAX_ENTRIES);
            // Constrain only the wrapper until the child has its own measurement.
            // A narrower or wider layout can then grow or shrink freely.
            measuredKey.set(key);
          }}
          focusable
          snapshot={snapshot()}
          onStateChange={(payload) => {
            const snap = untracked(snapshot);
            if (!isOpenUiStateChangeEventAllowed(snap, payload)) {
              return;
            }
            saveOpenUiBlockState(untracked(stateKey), payload.stateJson);
          }}
          onAction={(payload) => {
            const snap = untracked(snapshot);
            if (!isOpenUiActionEventAllowed(snap, payload)) {
              return;
            }
            if (payload.type === "submit") {
              const port = props.actionPort;
              if (!port || typeof payload.actionId !== "string" || typeof payload.message !== "string") return;
              const ref = buildUiSubmittedActionRef({
                itemId: props.owner,
                source: sourceKind(),
                blockIndex: blockIndex(),
                actionId: payload.actionId,
                streaming: snap.phase !== "final",
                recordedOnly: snap.readOnly,
              });
              if (!ref) return;
              port.submit(ref, payload.message);
              return;
            }
            if (payload.type === "open_file") {
              const path = typeof payload.path === "string" ? payload.path.trim() : "";
              if (!path) return;
              const line =
                typeof payload.line === "number" && Number.isInteger(payload.line) ? payload.line : undefined;
              const endLine =
                typeof payload.endLine === "number" && Number.isInteger(payload.endLine) ? payload.endLine : undefined;
              props.onOpenFile?.(path, line, endLine);
              return;
            }
            if (payload.type === "open_url" && typeof payload.url === "string") {
              openExternalWebUrl(payload.url);
              return;
            }
            props.onAction?.(payload);
          }}
          onError={(payload) => {
            const snap = untracked(snapshot);
            if (!isOpenUiDiagnosticEventAllowed(snap, payload)) {
              return;
            }
            const errors = Array.isArray(payload.errors) ? payload.errors : [];
            acceptedErrors.set({ ...payload, errors });
            if (errors.length > 0 && snap.phase === "final") {
              console.warn("[openui] diagnostics:", errors.map((e) => `${e.code}: ${e.message}`).join(" | "));
            }
          }}
          onStatus={(payload) => {
            const snap = untracked(snapshot);
            if (!isOpenUiDiagnosticEventAllowed(snap, payload)) {
              return;
            }
            acceptedStatus.set(payload);
            props.onStatus?.(payload);
          }}
          onBridgeError={(payload) => {
            console.warn(
              "[openui] bridge error:",
              payload?.code ?? "unknown",
              payload?.eventName ? `(${payload.eventName})` : "",
              payload?.message ?? "",
            );
          }}
        />
      </If>
    </View>
  );
}
