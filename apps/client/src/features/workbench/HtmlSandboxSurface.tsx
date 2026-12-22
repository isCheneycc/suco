// Intelligent UI L2 isolated preview surface for Host-managed HTML/bundle artifacts (`artifact_revision` + `text/html`).
// Runs exclusively in an ephemeral loopback origin via `preview.createSession`, embedded inside a minimal trusted host
// wrapper iframe (`SANDBOX_FRAME_ORIGIN`) with strict CSP, `incognito` WebView, nonce/hostProof bridge authentication,
// and immediate `preview.revokeSession` on failure, unmount, or switch-away (zero resident WebKit processes).
import { cleanup, computed, effect, signal, Text, untracked, View, WebView, type WebViewRef } from "nsh";
import { resourceName, type ArtifactRef, type PreviewGrant } from "@suco/protocol/client";
import { Button, ErrorState, Hint, IconButton, TooltipText } from "../../components/index.ts";
import { t } from "../../platform/i18n.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { deferredError } from "../../stores/errors.ts";
import { onOrchestrationEvent, onOrchestrationReset } from "../../stores/host.ts";
import {
  buildSandboxWrapperHtml,
  canRetrySandboxCrash,
  classifySandboxWebViewError,
  extractInlineHashes,
  formatSandboxBridgeReply,
  generateSandboxSecret,
  nextSandboxRenewalDelayMs,
  parseSandboxHostMessage,
  SANDBOX_FRAME_BASE_URL,
  SANDBOX_FRAME_ORIGIN,
  SANDBOX_LOAD_TIMEOUT_MS,
  SANDBOX_MAX_HTML_SCAN_BYTES,
  type InlineCspHashResult,
} from "../../stores/htmlSandbox.ts";
import { fileModeSegments, type TabOf } from "../../stores/surfaceSpecs.ts";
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
import { MediaViewer } from "./MediaViewer.tsx";
import { revokeFile } from "./openFile.ts";
import { WorkbenchSegmentedControl, WorkbenchSubBar } from "./WorkbenchSubBar.tsx";

export interface HtmlSandboxSurfaceProps {
  ownerId: string;
  tab: TabOf<"file" | "image" | "pdf">;
  resource: ArtifactRef;
}

interface ActiveSandboxSession {
  readonly grant: PreviewGrant;
  readonly hostProof: string;
  readonly html: string;
}

type InlineHashNotice = "truncated" | "oversized";

class SandboxHashFetchError extends Error {
  readonly forbidden: boolean;
  constructor(message: string, forbidden: boolean) {
    super(message);
    this.forbidden = forbidden;
  }
}

async function resolveInlineHashes(
  resource: ArtifactRef,
  stillValid: () => boolean,
): Promise<InlineCspHashResult | null> {
  if (resource.size <= 0) {
    return {
      inlineScriptHashes: [],
      inlineStyleHashes: [],
      scriptsTruncated: false,
      stylesTruncated: false,
      status: "ok",
    };
  }
  if (resource.size > SANDBOX_MAX_HTML_SCAN_BYTES) {
    return {
      inlineScriptHashes: [],
      inlineStyleHashes: [],
      scriptsTruncated: false,
      stylesTruncated: false,
      status: "oversized",
    };
  }
  const endpoint = connection.contentEndpoint();
  if (!endpoint) {
    throw new SandboxHashFetchError("content endpoint unavailable", true);
  }
  const { url } = await connection.contentGrant(resource, endpoint, "download", undefined, resource.entryPath);
  if (!stillValid()) return null;
  const response = await fetch(url);
  if (!stillValid()) return null;
  if (!response.ok) {
    throw new SandboxHashFetchError(`HTTP ${response.status}`, response.status === 401 || response.status === 403);
  }
  const html = await response.text();
  if (!stillValid()) return null;
  return await extractInlineHashes(html);
}

export function HtmlSandboxSurface(props: HtmlSandboxSurfaceProps) {
  const tab = props.tab;
  const owner = props.ownerId;
  const resource = props.resource;
  const sourceKey = JSON.stringify(["html_artifact", resource.artifactId, resource.revisionId, resource.entryPath]);
  const persistedKey = surfaceStateKey(owner, tab.id, sourceKey);

  reportWorkbenchTabKind(owner, tab, "html_artifact");

  const initialMode = (): HtmlViewMode => {
    const saved = getSurfaceState(persistedKey)?.htmlMode;
    if (saved) return saved;
    return tab.manualMode === "source" || tab.manualMode === "diff" ? "source" : "preview";
  };

  const mode = signal<HtmlViewMode>(initialMode());
  const previewRefresh = signal(0);
  const sourceRefresh = signal(0);

  const setMode = (next: HtmlViewMode) => {
    mode.set(next);
    saveHtmlViewMode(persistedKey, next);
    updateWorkbench((s) => saveFileMode(s, tab.id, next), owner);
  };

  const refresh = () => {
    if (untracked(mode) === "preview") previewRefresh.set(untracked(previewRefresh) + 1);
    else sourceRefresh.set(untracked(sourceRefresh) + 1);
  };

  const title = resourceName(resource);
  const tooltip = resource.entryPath && resource.entryPath !== title ? `${title} · ${resource.entryPath}` : title;
  const segments = computed(() =>
    fileModeSegments("html_artifact").map((item) => ({
      id: item.id as HtmlViewMode,
      label: t(item.labelKey),
    })),
  );

  return (
    <View class="flex-1">
      <WorkbenchSubBar class="gap-1.5">
        <View class="min-w-0 flex-1" tooltip={<TooltipText text={tooltip} />}>
          <Text class="line-clamp-1 text-xs text-muted-foreground">{title}</Text>
        </View>
        <WorkbenchSegmentedControl items={segments()} value={mode()} onChange={setMode} />
        <IconButton icon="refresh" label={t("workbench.refreshFile")} size="xs" tooltip onPress={refresh} />
        <ResourceActionMenu resource={resource} size="xs" surface={tab.tool ? "tool_file" : "message_file"} />
      </WorkbenchSubBar>
      <If
        when={mode() === "preview"}
        else={
          <Each of={[sourceRefresh()]} key={(n) => n}>
            {() => <MediaViewer ownerId={owner} tab={tab} source={{ kind: "resource", resource }} />}
          </Each>
        }
      >
        <HtmlSandboxFrame
          threadId={tab.sourceThreadId}
          resource={resource}
          refresh={previewRefresh}
          onSwitchToSource={() => setMode("source")}
        />
      </If>
    </View>
  );
}

function HtmlSandboxFrame(props: {
  threadId: string;
  resource: ArtifactRef;
  refresh: () => number;
  onSwitchToSource: () => void;
}) {
  const webAvailable = signal<boolean | null>(null);
  const session = signal<ActiveSandboxSession | null>(null);
  const webRef = signal<WebViewRef | null>(null);
  // Tracks iframe navigation completion (`frame_loaded`): clears loading overlay and 30s hang timeout only.
  const frameNavigated = signal(false);
  const restarting = signal(false);
  const inlineHashNotice = signal<InlineHashNotice | null>(null);
  const error = signal<ReturnType<typeof readFailure> | null>(null);
  const internalRetry = signal(0);

  // Crash budget resets ONLY on explicit user Refresh or Retry (never on `frame_loaded`) to prevent crash loops.
  let crashes = 0;
  let lastUserRefresh = untracked(props.refresh);
  let activeLoadTimer: ReturnType<typeof setTimeout> | undefined;
  let disposeCurrent: (() => void) | null = null;
  let mounted = true;
  cleanup(() => {
    mounted = false;
  });

  void WebView.available().then(
    (ok) => {
      if (mounted) webAvailable.set(ok);
    },
    () => {
      if (mounted) webAvailable.set(false);
    },
  );

  const retry = () => internalRetry.set(untracked(internalRetry) + 1);

  cleanup(onOrchestrationReset(retry));
  cleanup(
    onOrchestrationEvent((event) => {
      if (
        (event.type === "queue.removed" || event.type === "thread.rolledBack") &&
        event.payload.threadId === props.threadId
      ) {
        retry();
      }
    }),
  );

  const fail = (reason: unknown, forbidden = false) => {
    disposeCurrent?.();
    const failure = readFailure(reason);
    const reasonForbidden = reason instanceof SandboxHashFetchError ? reason.forbidden : false;
    error.set({ ...failure, forbidden: forbidden || reasonForbidden || failure.forbidden });
    session.set(null);
    webRef.set(null);
    frameNavigated.set(false);
    restarting.set(false);
    inlineHashNotice.set(null);
  };

  effect(() => {
    const available = webAvailable();
    if (available !== true) return;
    const userRefresh = props.refresh();
    if (userRefresh !== lastUserRefresh) {
      lastUserRefresh = userRefresh;
      crashes = 0;
    }
    internalRetry();

    const identity = connection.resourceSession()?.identity;
    const ready = connection.status().phase === "ready";
    session.set(null);
    webRef.set(null);
    frameNavigated.set(false);
    inlineHashNotice.set(null);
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
      if (renewalTimer !== undefined) {
        clearTimeout(renewalTimer);
        renewalTimer = undefined;
      }
      if (loadTimer !== undefined) {
        clearTimeout(loadTimer);
        if (activeLoadTimer === loadTimer) activeLoadTimer = undefined;
        loadTimer = undefined;
      }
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

    void (async () => {
      try {
        const hashes = await resolveInlineHashes(props.resource, stillValid);
        if (!hashes || !stillValid()) return;

        const grant = await connection.request("preview.createSession", {
          artifactId: props.resource.artifactId,
          revisionId: props.resource.revisionId,
          allowedActions: ["read_manifest"],
          frameOrigin: SANDBOX_FRAME_ORIGIN,
          ...(hashes.inlineScriptHashes.length > 0 ? { inlineScriptHashes: hashes.inlineScriptHashes } : {}),
          ...(hashes.inlineStyleHashes.length > 0 ? { inlineStyleHashes: hashes.inlineStyleHashes } : {}),
        });

        if (!stillValid()) {
          revokeFile(grant.session.id);
          return;
        }

        issuedId = grant.session.id;
        const hostProof = generateSandboxSecret();
        const cspNonce = generateSandboxSecret();
        const html = buildSandboxWrapperHtml({
          entryUrl: grant.entryUrl,
          previewOrigin: grant.session.origin,
          previewSessionId: grant.session.id,
          nonce: grant.nonce,
          allowedActions: grant.session.allowedActions,
          hostProof,
          cspNonce,
          frameOrigin: SANDBOX_FRAME_ORIGIN,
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
          if (active && !untracked(frameNavigated)) {
            fail(deferredError("workbench.sandboxLoadFailed"));
          }
        }, SANDBOX_LOAD_TIMEOUT_MS);
        activeLoadTimer = loadTimer;

        inlineHashNotice.set(hashes.status === "ok" ? null : hashes.status);
        session.set({ grant, hostProof, html });
      } catch (reason: unknown) {
        if (active) fail(reason);
      }
    })();
  });

  const handleMessage = async (rawData: string, current: ActiveSandboxSession) => {
    const isSameSession = () => mounted && untracked(session)?.grant.session.id === current.grant.session.id;
    if (!isSameSession()) return;

    const parsed = parseSandboxHostMessage(rawData, { grant: current.grant, hostProof: current.hostProof });
    if (!parsed) return;

    if (parsed.type === "frame_loaded") {
      if (!isSameSession()) return;
      if (activeLoadTimer) {
        clearTimeout(activeLoadTimer);
        activeLoadTimer = undefined;
      }
      frameNavigated.set(true);
      restarting.set(false);
      return;
    }

    if (parsed.type === "shell_ready") return;

    if (parsed.type === "bridge_rejected") {
      if (parsed.requestId && isSameSession()) {
        webRef()?.postMessage(
          formatSandboxBridgeReply(current.hostProof, parsed.requestId, { ok: false, error: parsed.reason }),
        );
      }
      return;
    }

    if (!isSameSession()) return;
    const requestId = parsed.envelope.request.requestId;
    try {
      const response = await connection.request("preview.bridgeAction", parsed.envelope);
      if (!isSameSession()) return;
      webRef()?.postMessage(formatSandboxBridgeReply(current.hostProof, requestId, { ok: true, response }));
    } catch (reason: unknown) {
      if (!isSameSession()) return;
      webRef()?.postMessage(
        formatSandboxBridgeReply(current.hostProof, requestId, { ok: false, error: describeFailure(reason) }),
      );
    }
  };

  const handleWebError = (e: { message: string; code?: string }, current: ActiveSandboxSession) => {
    if (!mounted || untracked(session)?.grant.session.id !== current.grant.session.id) return;
    switch (classifySandboxWebViewError(e.code, untracked(frameNavigated))) {
      case "restart":
        if (!canRetrySandboxCrash(crashes)) {
          fail(deferredError("workbench.sandboxLoadFailed"));
          return;
        }
        crashes++;
        restarting.set(true);
        retry();
        return;
      case "unavailable":
        disposeCurrent?.();
        session.set(null);
        webRef.set(null);
        frameNavigated.set(false);
        restarting.set(false);
        inlineHashNotice.set(null);
        webAvailable.set(false);
        return;
      case "toast_blocked":
        showToast(t("workbench.sandboxNavigationBlocked"), { tone: "error" });
        return;
      case "fail":
        fail(
          deferredError("workbench.sandboxLoadFailedWithError", {
            cause: e.message,
            redact: current.grant.nonce,
          }),
          e.code === "ERR_ACCESS_DENIED",
        );
        return;
    }
  };

  const failureTitle = () => (error()?.forbidden ? t("workbench.noAccessFile") : t("workbench.sandboxLoadFailed"));

  return (
    <View class="flex-1">
      <If when={webAvailable() === true && !error() ? inlineHashNotice() : null}>
        {(noticeKind) => (
          <View class="shrink-0 flex-row items-center gap-2 border-b border-border/60 bg-warning/10 px-3 py-1.5">
            <Text class="min-w-0 flex-1 text-xs text-foreground">
              {noticeKind() === "oversized"
                ? t("workbench.sandboxOversizedInlineNotice")
                : t("workbench.sandboxInlineLimitNotice")}
            </Text>
            <Button label={t("workbench.viewSource")} variant="secondary" size="sm" onPress={props.onSwitchToSource} />
          </View>
        )}
      </If>
      <View class="relative flex-1">
        <If when={webAvailable() === false}>
          <View class="flex-1 items-center justify-center">
            <ErrorState
              title={t("workbench.sandboxUnavailable")}
              error={t("workbench.sandboxUnavailableDetail")}
              retryLabel={t("workbench.viewSource")}
              onRetry={props.onSwitchToSource}
            />
          </View>
        </If>
        <If when={webAvailable() !== false ? error() : null}>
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
              <Button
                label={t("workbench.viewSource")}
                variant="secondary"
                size="sm"
                onPress={props.onSwitchToSource}
              />
            </View>
          )}
        </If>
        <Each of={webAvailable() === true && session() ? [session()!] : []} key={(s) => s.grant.session.id}>
          {(item) => {
            const current = item();
            return (
              <WebView
                class="flex-1"
                html={current.html}
                baseUrl={SANDBOX_FRAME_BASE_URL}
                allowOrigin={current.grant.session.origin}
                incognito
                ref={(node) => webRef.set(node)}
                onMessage={(event) => void handleMessage(event.data, current)}
                onError={(e) => handleWebError(e, current)}
              />
            );
          }}
        </Each>
        <If when={webAvailable() !== false && !error() && (!session() || !frameNavigated())}>
          <View class="absolute inset-0 items-center justify-center" style={{ pointerEvents: "none" }}>
            <Hint
              class="py-6 text-center"
              text={restarting() ? t("workbench.previewRestarting") : t("common.loading")}
            />
          </View>
        </If>
      </View>
    </View>
  );
}
