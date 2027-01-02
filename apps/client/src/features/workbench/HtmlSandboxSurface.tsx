// Isolated offline HTML preview surface for Host-managed HTML/bundle artifacts (`artifact_revision` + `text/html`).
// Runs exclusively in an ephemeral loopback origin via `preview.createSession` with zero host business bridge
// permissions, embedded inside a minimal trusted host wrapper iframe (`SANDBOX_FRAME_ORIGIN`) in an `incognito`
// WebView (`previewViews.tsx`), with `hostProof`-authenticated lifecycle signals and immediate
// `preview.revokeSession` on failure, unmount, or switch-away, when its web process goes too.
// Another version of the artifact loads in place: the surface follows `props.tab`.
import { cleanup, computed, effect, signal, Text, untracked, View } from "nsh";
import { resourceName, type PreviewGrant } from "@suco/protocol/client";
import { Button, ErrorState, Hint, IconButton, TooltipText } from "../../components/index.ts";
import { t } from "../../platform/i18n.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { deferredError } from "../../stores/errors.ts";
import { onOrchestrationEvent, onOrchestrationReset } from "../../stores/host.ts";
import {
  buildSandboxWrapperHtml,
  canRetrySandboxCrash,
  classifySandboxWebViewError,
  generateSandboxSecret,
  nextSandboxRenewalDelayMs,
  parseSandboxHostMessage,
  SANDBOX_FRAME_ORIGIN,
  SANDBOX_LOAD_TIMEOUT_MS,
} from "../../stores/htmlSandbox.ts";
import { fileModeSegments, type ArtifactTab } from "../../stores/surfaceSpecs.ts";
import { showToast } from "../../stores/toast.ts";
import { saveFileMode } from "../../stores/workbench.ts";
import {
  getSurfaceState,
  reportWorkbenchTabKind,
  saveHtmlViewMode,
  surfaceStateKey,
  type HtmlViewMode,
} from "../../stores/workbenchSurfaceState.ts";
import { updateWorkbench } from "../../stores/workbenchState.ts";
import { readFailure } from "../changes/data.ts";
import { ResourceActionMenu } from "../resources/ResourceActionMenu.tsx";
import { LOADING_HINT_DELAY_MS, LoadingHint } from "./LoadingHint.tsx";
import { MediaViewer } from "./MediaViewer.tsx";
import { revokeFile } from "./openFile.ts";
import { type PreviewView, releasePreviewView, takePreviewView, webViewAvailable } from "./previewViews.tsx";
import { VersionMenu } from "./VersionMenu.tsx";
import { WorkbenchSegmentedControl, WorkbenchSubBar } from "./WorkbenchSubBar.tsx";

export function HtmlSandboxSurface(props: { ownerId: string; tab: ArtifactTab }) {
  const owner = props.ownerId;
  const initial = untracked(() => props.tab);
  const resource = () => props.tab.key.resource;
  // The tab also changes when the same version is opened again, which loads nothing.
  const revisionId = computed(() => resource().revisionId);
  const persistedKey = surfaceStateKey(
    owner,
    initial.id,
    JSON.stringify(["html_artifact", initial.key.resource.artifactId]),
  );

  effect(() => reportWorkbenchTabKind(owner, props.tab, "html_artifact"));

  const initialMode = (): HtmlViewMode => {
    const saved = getSurfaceState(persistedKey)?.htmlMode;
    if (saved) return saved;
    return initial.manualMode === "source" || initial.manualMode === "diff" ? "source" : "preview";
  };

  const mode = signal<HtmlViewMode>(initialMode());
  const previewRefresh = signal(0);
  const sourceRefresh = signal(0);

  const setMode = (next: HtmlViewMode) => {
    mode.set(next);
    saveHtmlViewMode(persistedKey, next);
    updateWorkbench((s) => saveFileMode(s, initial.id, next), owner);
  };

  const refresh = () => {
    if (untracked(mode) === "preview") previewRefresh.set(untracked(previewRefresh) + 1);
    else sourceRefresh.set(untracked(sourceRefresh) + 1);
  };

  const title = () => resourceName(resource());
  const tooltip = () => {
    const { entryPath } = resource();
    return entryPath && entryPath !== title() ? `${title()} · ${entryPath}` : title();
  };
  const segments = computed(() =>
    fileModeSegments("html_artifact").map((item) => ({
      id: item.id as HtmlViewMode,
      label: t(item.labelKey),
    })),
  );

  return (
    <View class="flex-1">
      <WorkbenchSubBar class="gap-1.5">
        <View class="min-w-0 flex-1 flex-row items-center gap-1">
          <View class="min-w-0 shrink" tooltip={<TooltipText text={tooltip()} />}>
            <Text class="line-clamp-1 text-xs text-muted-foreground">{title()}</Text>
          </View>
          <VersionMenu ownerId={owner} tab={props.tab} />
        </View>
        <WorkbenchSegmentedControl items={segments()} value={mode()} onChange={setMode} />
        <IconButton icon="refresh" label={t("workbench.refreshFile")} size="xs" tooltip onPress={refresh} />
        <ResourceActionMenu resource={resource()} size="xs" surface={props.tab.tool ? "tool_file" : "message_file"} />
      </WorkbenchSubBar>
      <If
        when={mode() === "preview"}
        else={
          <Each of={[`${revisionId()}\0${sourceRefresh()}`]} key={(k) => k}>
            {() => {
              const tab = untracked(() => props.tab);
              return (
                <MediaViewer ownerId={owner} tab={tab} source={{ kind: "resource", resource: tab.key.resource }} />
              );
            }}
          </Each>
        }
      >
        <HtmlSandboxFrame
          threadId={props.tab.sourceThreadId}
          artifactId={initial.key.resource.artifactId}
          revisionId={revisionId()}
          refresh={previewRefresh()}
          onSwitchToSource={() => setMode("source")}
        />
      </If>
    </View>
  );
}

function HtmlSandboxFrame(props: {
  threadId: string;
  artifactId: string;
  revisionId: string;
  refresh: number;
  onSwitchToSource: () => void;
}) {
  // One view for every version: loading the next page into it is faster than a new view and keeps the last page on
  // screen until then.
  const view = signal<PreviewView | null>(null);
  const granted = signal(false);
  // Until the iframe has navigated (`frame_loaded`).
  const loading = signal(true);
  const restarting = signal(false);
  const error = signal<ReturnType<typeof readFailure> | null>(null);
  const internalRetry = signal(0);

  // The crash budget belongs to a version and the user's own Refresh or Retry. `frame_loaded` never resets it: a page
  // that crashes after loading would restart forever.
  let crashes = 0;
  let lastRequest: string | undefined;
  let lastIdentity: object | undefined;
  let disposeCurrent: (() => void) | null = null;

  const retry = () => internalRetry.set(untracked(internalRetry) + 1);
  const clearPage = () => {
    untracked(view)?.page.set(null);
  };
  const removePage = () => {
    const shown = untracked(view);
    if (!shown) return;
    view.set(null);
    releasePreviewView(shown);
  };
  cleanup(removePage);

  // The version may have lost its last reference here: nothing of it shows while the Host checks.
  const recheck = () => {
    removePage();
    retry();
  };
  cleanup(onOrchestrationReset(recheck));
  cleanup(
    onOrchestrationEvent((event) => {
      if (
        (event.type === "queue.removed" || event.type === "thread.rolledBack") &&
        event.payload.threadId === props.threadId
      ) {
        recheck();
      }
    }),
  );

  const fail = (reason: unknown, forbidden = false) => {
    disposeCurrent?.();
    removePage();
    const failure = readFailure(reason);
    error.set({ ...failure, forbidden: forbidden || failure.forbidden });
    loading.set(false);
    restarting.set(false);
  };

  effect(() => {
    if (webViewAvailable() !== true) return;
    const { artifactId, revisionId } = props;
    const request = `${revisionId}\0${props.refresh}`;
    if (request !== lastRequest) {
      lastRequest = request;
      crashes = 0;
      restarting.set(false);
    }
    internalRetry();

    const identity = connection.resourceSession()?.identity;
    const ready = connection.status().phase === "ready";
    if (identity !== lastIdentity) {
      lastIdentity = identity;
      removePage();
    }
    granted.set(false);
    loading.set(true);
    error.set(null);

    if (!identity || !ready) {
      fail(deferredError("resources.disabledOffline"));
      return;
    }

    let active = true;
    let issuedId: string | undefined;
    let renewalTimer: ReturnType<typeof setTimeout> | undefined;
    let loadTimer: ReturnType<typeof setTimeout> | undefined;

    /** Idempotent disposal shared by terminal `fail()` and effect `cleanup` to guarantee zero lingering sessions/timers. */
    const disposeSession = () => {
      active = false;
      clearTimeout(renewalTimer);
      clearTimeout(loadTimer);
      if (issuedId !== undefined) {
        const toRevoke = issuedId;
        issuedId = undefined;
        revokeFile(toRevoke);
      }
    };
    disposeCurrent = disposeSession;

    cleanup(() => {
      disposeSession();
      if (disposeCurrent === disposeSession) disposeCurrent = null;
    });

    const stillValid = () => active && identity === connection.resourceSession()?.identity;

    const handleMessage = (rawData: string, grant: PreviewGrant, hostProof: string) => {
      if (!active || parseSandboxHostMessage(rawData, { grant, hostProof })?.type !== "frame_loaded") return;
      clearTimeout(loadTimer);
      loading.set(false);
      restarting.set(false);
    };

    const handleWebError = (e: { message: string; code?: string }, grant: PreviewGrant) => {
      if (!active) return;
      switch (classifySandboxWebViewError(e.code, !untracked(loading))) {
        case "restart":
          if (!canRetrySandboxCrash(crashes)) {
            fail(deferredError("workbench.sandboxLoadFailed"));
            return;
          }
          crashes++;
          removePage();
          restarting.set(true);
          retry();
          return;
        case "unavailable":
          disposeSession();
          removePage();
          webViewAvailable.set(false);
          return;
        case "toast_blocked":
          showToast(t("workbench.sandboxNavigationBlocked"), { tone: "error" });
          return;
        case "fail":
          fail(
            deferredError("workbench.sandboxLoadFailedWithError", { cause: e.message, redact: grant.nonce }),
            e.code === "ERR_ACCESS_DENIED",
          );
          return;
      }
    };

    void (async () => {
      try {
        const grant = await connection.request("preview.createSession", {
          artifactId,
          revisionId,
          frameOrigin: SANDBOX_FRAME_ORIGIN,
        });

        if (!stillValid()) {
          revokeFile(grant.session.id);
          return;
        }

        if (grant.session.allowedActions.length > 0) {
          revokeFile(grant.session.id);
          fail(deferredError("workbench.sandboxLoadFailed"));
          return;
        }

        issuedId = grant.session.id;
        const hostProof = generateSandboxSecret();
        const html = buildSandboxWrapperHtml({
          entryUrl: grant.entryUrl,
          previewOrigin: grant.session.origin,
          previewSessionId: grant.session.id,
          hostProof,
          cspNonce: generateSandboxSecret(),
        });

        const delayMs = nextSandboxRenewalDelayMs(grant.session.expiresAt, Date.now());
        if (delayMs === null) {
          fail(deferredError("workbench.sandboxExpired"), true);
          return;
        }

        renewalTimer = setTimeout(() => {
          if (!active) return;
          if (grant.session.expiresAt <= Date.now()) fail(deferredError("workbench.sandboxExpired"), true);
          else retry();
        }, delayMs);

        loadTimer = setTimeout(() => {
          if (active) fail(deferredError("workbench.sandboxLoadFailed"));
        }, SANDBOX_LOAD_TIMEOUT_MS);

        granted.set(true);
        const shown = untracked(view) ?? takePreviewView();
        view.set(shown);
        shown.page.set({
          html,
          origin: grant.session.origin,
          onMessage: (data) => handleMessage(data, grant, hostProof),
          onError: (e) => handleWebError(e, grant),
        });
      } catch (reason: unknown) {
        if (active) fail(reason);
      }
    })();
  });

  // The last page stays for a quick switch only. Once the wait has a message, clear it in place so the mounted
  // WebView stays alive for the incoming version without passing the old page off as the new one.
  effect(() => {
    if (granted() || !view()) return;
    const timer = setTimeout(clearPage, LOADING_HINT_DELAY_MS);
    cleanup(() => clearTimeout(timer));
  });

  const failureTitle = () => (error()?.forbidden ? t("workbench.noAccessFile") : t("workbench.sandboxLoadFailed"));

  return (
    <View class="relative flex-1">
      <If when={webViewAvailable() === false}>
        <View class="flex-1 items-center justify-center">
          <ErrorState
            title={t("workbench.sandboxUnavailable")}
            error={t("workbench.sandboxUnavailableDetail")}
            retryLabel={t("workbench.viewSource")}
            onRetry={props.onSwitchToSource}
          />
        </View>
      </If>
      <If when={webViewAvailable() !== false ? error() : null}>
        {(e) => (
          <View class="flex-1 items-center justify-center">
            <ErrorState
              title={failureTitle()}
              error={describeFailure(e().error)}
              onRetry={() => {
                crashes = 0;
                retry();
              }}
            />
            <Button label={t("workbench.viewSource")} variant="secondary" size="sm" onPress={props.onSwitchToSource} />
          </View>
        )}
      </If>
      <If when={view()}>{(shown) => <View class="flex-1">{shown().element()}</View>}</If>
      <If when={webViewAvailable() !== false && !error() && loading()}>
        <View class="absolute inset-0 items-center justify-center" style={{ pointerEvents: "none" }}>
          <If when={restarting()} else={<LoadingHint class="py-6 text-center" />}>
            <Hint class="py-6 text-center" text={t("workbench.previewRestarting")} />
          </If>
        </View>
      </If>
    </View>
  );
}
