import { effect, lifecycle, mount, untracked } from "nsh";
import { Application, Window } from "nsh/desktop";
import { z } from "zod";
import { AppShell } from "./src/layouts/AppShell.tsx";
import { flushDrafts, loadDrafts, pruneDrafts } from "./src/platform/drafts.ts";
import { loadProviderCache } from "./src/platform/providerCache.ts";
import { startApplicationMenu } from "./src/platform/menu.ts";
import { startNotifications } from "./src/platform/notifications.ts";
import { loadShortcuts, startGlobalShortcut } from "./src/platform/shortcuts.ts";
import { showTray } from "./src/platform/tray.ts";
import { quotaOpen } from "./src/features/quota/QuotaButton.tsx";
import { startUpdates } from "./src/platform/updates.ts";
import { connection } from "./src/services/host.ts";
import { orchestration, orchestrationSync } from "./src/stores/host.ts";
import { lastThread, loadUiState, mainView, openThread, windowOpen } from "./src/stores/ui.ts";
import { loadModelNames } from "./src/stores/modelNames.ts";
import { startSidebarActivity } from "./src/features/threads/activity.ts";

// Release builds disable eval / new Function, where zod already falls back to jitless; forcing it here keeps
// development builds on the same code path.
z.config({ jitless: true });

async function main() {
  startSidebarActivity();
  connection.start();
  await loadUiState();
  await loadShortcuts();
  await loadModelNames();
  await loadProviderCache();
  await loadDrafts();
  startApplicationMenu();
  showTray();
  startGlobalShortcut();
  // A pressed notification brings the window forward at what it is about.
  void startNotifications((target) => {
    windowOpen.set(true);
    setTimeout(() => Window.get("main")?.focus(), 0);
    if (target.kind === "quota") quotaOpen.set(true);
    else openOnceLoaded(target.threadId);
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
  openLastAtLaunch();
  mount(() => (
    <Window
      id="main"
      title="Suco"
      // The app draws its own top bars: the traffic lights sit in their
      // first 48 pt; top bars drag the window and leave the traffic lights room (platform/windowControls.ts).
      titleBar={{ style: "hidden", height: 48 }}
      defaultSize={{ width: 1280, height: 820 }}
      minSize={{ width: 480, height: 420 }}
      open={windowOpen()}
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
function openOnceLoaded(threadId: string) {
  let done = false;
  effect(() => {
    if (done || !orchestrationSync().loaded) return;
    done = true;
    untracked(() => {
      if (orchestration().threads.has(threadId)) openThread(threadId);
    });
  });
}

/** Drops persisted drafts belonging to deleted conversations once the Host snapshot is loaded. */
function pruneDraftsOnceLoaded() {
  let done = false;
  effect(() => {
    if (done || !orchestrationSync().loaded) return;
    done = true;
    untracked(() => {
      void pruneDrafts(new Set(orchestration().threads.keys()));
    });
  });
}

/** "Open the last conversation" at launch: once the conversations are known, if it is still there. */
function openLastAtLaunch() {
  let done = false;
  effect(() => {
    if (done || !orchestrationSync().loaded) return;
    done = true;
    untracked(() => {
      if (orchestration().settings.launchView !== "last") return;
      void lastThread().then((id) => {
        const thread = id ? orchestration().threads.get(id) : undefined;
        if (thread && thread.archivedAt === null && mainView().kind === "home") openThread(thread.id);
      });
    });
  });
}

// No top-level await in NSH apps.
void main();
