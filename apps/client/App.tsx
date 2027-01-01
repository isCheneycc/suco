import { computed, effect, lifecycle, mount, untracked, wakeCount } from "nsh";
import { Application, Window } from "nsh/desktop";
import { UI_BLOCK_FENCE_LANGUAGE } from "@suco/protocol/client";
import { z } from "zod";
import {
  initMarkdownPrefetch,
  type MarkdownFenceBlockInput,
  type MarkdownNodeContext,
  registerMarkdownFenceExtension,
} from "./src/features/markdown/index.ts";
import { LegacyUiBlock } from "./src/features/session/blocks/LegacyUiBlock.tsx";
import { initMermaidRendering } from "./src/services/mermaid.ts";
import { initImageThumbnails } from "./src/services/thumbnails.ts";
import { MERMAID_MAX_DIAGRAMS_PER_MESSAGE } from "./src/stores/mermaid.ts";
import { MermaidBlock } from "./src/features/session/blocks/MermaidBlock.tsx";
import { openUiFenceExtension } from "./src/features/session/openUiFence.tsx";
import { isCandidateFenceWithinSharedBudget } from "./src/stores/contentBlocks.ts";
import { openOnboardingConnect, openOnboardingReplay } from "./src/features/onboarding/actions.ts";
import { openPalette } from "./src/features/palette/actions.ts";
import { openAddProject } from "./src/features/projects/actions.ts";
import { openSettings } from "./src/features/settings/actions.ts";
import { openNewGroup } from "./src/features/threads/actions.ts";
import { fileFocus } from "./src/features/workbench/openFile.ts";
import { openRequestThread } from "./src/features/workbench/requests.ts";
import { revealMain } from "./src/layouts/panels.ts";
import { AppShell } from "./src/layouts/AppShell.tsx";
import {
  draftStore,
  flushDrafts,
  HOME_DRAFT_KEY,
  loadDrafts,
  pruneDrafts,
  threadDraftKey,
} from "./src/platform/drafts.ts";
import { clearLegacyHomeMigrationMarker, loadHomeDrafts, migrateLegacyHomeDraft } from "./src/platform/homeDrafts.ts";
import { pendingPromoteConflictIds, transferComposerDraft } from "./src/stores/composerPort.ts";
import { attachmentsOf } from "./src/features/session/ComposerAttachments.tsx";
import { liveThreadIdsForDraftPrune, reconcilePromotedDrafts } from "./src/stores/sideChat.ts";
import { initLocaleSync } from "./src/platform/i18n.ts";
import { startMemoryMonitor } from "./src/platform/memoryMonitor.ts";
import { loadProviderCache } from "./src/platform/providerCache.ts";
import { startApplicationMenu } from "./src/platform/menu.ts";
import { startNotifications } from "./src/platform/notifications.ts";
import { loadShortcuts, startGlobalShortcut } from "./src/platform/shortcuts.ts";
import { showTray } from "./src/platform/tray.ts";
import { quotaOpen } from "./src/features/quota/QuotaButton.tsx";
import { startUpdates } from "./src/platform/updates.ts";
import { connection } from "./src/services/host.ts";
import { registerCommands } from "./src/stores/commandBus.ts";
import { onOrchestrationEvent, orchestration, orchestrationSync } from "./src/stores/host.ts";
import { lastThread, loadUiState, mainView, openHome, openThread, windowOpen } from "./src/stores/ui.ts";
import { loadModelNames } from "./src/stores/modelNames.ts";
import { startSidebarActivity } from "./src/features/threads/activity.ts";

// Release builds disable eval / new Function, where zod already falls back to jitless; forcing it here keeps
// development builds on the same code path.
z.config({ jitless: true });

/**
 * Reactive read-only wrapper for retired fenced ```` ```suco-ui ```` blocks:
 * stays silent while an unclosed fence streams (preventing partial JSON flashes), preserves streaming
 * occurrence identity and the shared 4-block native budget with `openui` fences, and delegates finalized
 * or closed fences to `<LegacyUiBlock>` (static root flowchart when compliant & in budget, otherwise
 * read-only summary + collapsed raw source without misreporting render failure).
 */
function UiFenceBlock(props: { block: MarkdownFenceBlockInput; ctx: MarkdownNodeContext }) {
  const isStreaming = () => props.ctx.streaming?.() === true;
  const fenceState = computed(() => (isStreaming() ? props.ctx.fenceState?.(props.block) : "closed"));
  const isUnclosed = () => fenceState() === "open";
  const hasStreamingClaim = props.block.isClaimActive !== undefined;
  const claimActive = () => props.block.isClaimActive?.() !== false;
  // Suppress displaced streaming snapshots for 1 microtask while `<TextView>` unmounts them on takeover,
  // stream end, or when the fence body has already advanced/closed past this stale `block.code` snapshot.
  const isStaleStreamingSnapshot = () =>
    hasStreamingClaim && (!claimActive() || !isStreaming() || fenceState() === "stale");
  const eligible = () =>
    claimActive() &&
    isCandidateFenceWithinSharedBudget(
      props.ctx.fenceSource?.().text,
      UI_BLOCK_FENCE_LANGUAGE,
      props.block.occurrenceIndex,
      isStreaming(),
    );

  return (
    <If when={!isStaleStreamingSnapshot() && !isUnclosed()}>
      <LegacyUiBlock
        input={props.block.code}
        source="fence"
        blockIndex={props.block.occurrenceIndex}
        withinBudget={eligible()}
        owner={props.ctx.owner()}
        threadId={props.ctx.stateThreadId ? props.ctx.stateThreadId() : props.ctx.threadId()}
      />
    </If>
  );
}

async function main() {
  startSidebarActivity();
  registerMarkdownFenceExtension({
    name: UI_BLOCK_FENCE_LANGUAGE,
    language: UI_BLOCK_FENCE_LANGUAGE,
    render: (block, ctx) => <UiFenceBlock block={block} ctx={ctx} />,
  });
  registerMarkdownFenceExtension(openUiFenceExtension);
  registerMarkdownFenceExtension({
    name: "mermaid",
    language: "mermaid",
    maxStreamingOccurrences: MERMAID_MAX_DIAGRAMS_PER_MESSAGE,
    render: (block, ctx) => <MermaidBlock block={block} ctx={ctx} />,
  });
  initMermaidRendering();
  initImageThumbnails();
  initMarkdownPrefetch();
  registerCommands({
    openSettings,
    openPalette,
    openAddProject,
    openNewGroup,
    newChat: openHome,
    openOnboarding: (mode) => {
      if (mode === "connect") openOnboardingConnect();
      else openOnboardingReplay();
    },
  });
  // Load language preference and activate NSH locale before theme parsing and Host startup.
  await loadUiState(initLocaleSync);
  initLocaleSync();
  startMemoryMonitor();
  connection.start();
  let lastWakeCount = untracked(wakeCount);
  effect(() => {
    const wakes = wakeCount();
    if (wakes === lastWakeCount) return;
    lastWakeCount = wakes;
    untracked(() => connection.probeHealth());
  });
  const lastThreadPromise = lastThread();
  await Promise.all([loadShortcuts(), loadModelNames(), loadProviderCache(), loadDrafts(), loadHomeDrafts()]);
  const legacyHome = draftStore.get(HOME_DRAFT_KEY);
  if (legacyHome && (await migrateLegacyHomeDraft(legacyHome))) {
    void draftStore.delete(HOME_DRAFT_KEY, { immediate: true, lossless: true }).then(() => {
      if (!draftStore.has(HOME_DRAFT_KEY) && !draftStore.isDirty() && !draftStore.isStorageBlocked()) {
        void clearLegacyHomeMigrationMarker();
      }
    });
  } else if (!legacyHome && !draftStore.isStorageBlocked()) {
    void clearLegacyHomeMigrationMarker();
  }
  // Event-driven migration: survives RPC timeout or lost reply whenever `thread.sidePromoted` arrives (R1-5).
  onOrchestrationEvent((event) => {
    if (event.type === "thread.sidePromoted") {
      void transferComposerDraft(event.payload.sideThreadId, event.payload.threadId);
    }
  });
  startApplicationMenu();
  showTray();
  startGlobalShortcut();
  // A pressed notification brings the window forward at what it is about.
  void startNotifications((target) => {
    windowOpen.set(true);
    setTimeout(() => Window.get("main")?.focus(), 0);
    if (target.kind === "quota") quotaOpen.set(true);
    else openOnceLoaded(target.threadId, target.requestId);
  });
  // Closing the window keeps the app (and its conversations) running in the menu bar, or quits, as set.
  Application.setQuitMode("explicit");
  Application.on("reopen", () => windowOpen.set(true));
  Application.on("quit", () => flushDrafts());
  // Flush pending debounced drafts whenever the app loses focus so abrupt termination keeps them too.
  effect(() => {
    if (lifecycle() !== "active") void flushDrafts();
  });
  pruneDraftsOnceLoaded();
  openLastAtLaunch(lastThreadPromise);
  mount(() => (
    <Window
      id="main"
      title="Suco"
      smoothWheel
      // The app draws its own top bars: the traffic lights sit in their
      // first 48 pt; top bars drag the window and leave the traffic lights room (platform/windowControls.ts).
      titleBar={{ style: "hidden", height: 48 }}
      // Zoom on the current desktop until NSH has a saved placement for this window.
      defaultMode="maximized"
      restoreBounds
      defaultSize={{ width: 1280, height: 820 }}
      minSize={{ width: 480, height: 420 }}
      open={windowOpen()}
      onFocusChange={({ focused }) => {
        if (focused) fileFocus.set(fileFocus() + 1);
      }}
      onOpenChange={({ open }) => {
        if (open) return;
        if (orchestration().settings.stayInMenuBar) {
          void flushDrafts();
          windowOpen.set(false);
        } else {
          void flushDrafts().finally(() => Application.quit());
        }
      }}
    >
      <AppShell />
    </Window>
  ));
  startUpdates();
}

/** Opens a conversation once the conversations are known (a notification may start the app), if it is there. */
function openOnceLoaded(threadId: string, requestId?: string) {
  let done = false;
  effect(() => {
    if (done || !orchestrationSync().loaded) return;
    done = true;
    untracked(() => {
      const state = orchestration();
      if (requestId) {
        for (const [id, requests] of state.pendingRequests) {
          if (requests.some((r) => r.id === requestId) && openRequestThread(id)) return;
        }
      }
      if (state.threads.has(threadId)) {
        openThread(threadId);
        revealMain();
      }
    });
  });
}

/** Reconciles promoted side-chat drafts (R1-5) on load and reconnect BEFORE pruning orphaned drafts. */
function pruneDraftsOnceLoaded() {
  let pruned = false;
  let lastGen = -1;
  effect(() => {
    const sync = orchestrationSync();
    if (!sync.loaded || !sync.caughtUp || sync.generation === lastGen) return;
    lastGen = sync.generation;
    const shouldPrune = !pruned;
    pruned = true;
    untracked(() => {
      const threads = orchestration().threads;
      const run = reconcilePromotedDrafts(
        threads.values(),
        (sideId) => draftStore.has(threadDraftKey(sideId)) || attachmentsOf(sideId).length > 0,
        (sideId, childId) => transferComposerDraft(sideId, childId),
      );
      if (shouldPrune) {
        void run.finally(() => {
          void pruneDrafts(liveThreadIdsForDraftPrune(orchestration().threads.keys(), pendingPromoteConflictIds()));
        });
      }
    });
  });
}

/** "Open the last conversation" at launch: once the conversations are known, if it is still there. */
function openLastAtLaunch(prefetchedLastThread: Promise<string | null>) {
  let done = false;
  effect(() => {
    if (done || !orchestrationSync().loaded) return;
    done = true;
    untracked(() => {
      if (orchestration().settings.launchView !== "last") return;
      void prefetchedLastThread.then((id) => {
        const thread = id ? orchestration().threads.get(id) : undefined;
        if (thread && thread.archivedAt === null && mainView().kind === "home") {
          openThread(thread.id, { leaveHome: false });
        }
      });
    });
  });
}

// No top-level await in NSH apps.
void main();
