// System notifications: what to tell comes from `stores/notifications.ts`; this shows it with NSH's
// `Notifications`, as the settings say (kept per device), and reads whether the system lets Suco show any. The
// permission is asked only when the user presses to allow it; an unsigned development build has none to ask for
// (`unavailable`), which settings say as it is.
import { effect, lifecycle, type NotificationPermission, Notifications, signal, Storage, untracked } from "nsh";
import {
  type ActivityInput,
  type ActivityMemory,
  createNotificationPrefsStorageController,
  DEFAULT_NOTIFICATION_PREFS,
  type EndedTurns,
  isReplayBaseline,
  type NotificationPrefs,
  type NotificationTarget,
  noteTarget,
  type Note,
  type QuotaMemory,
  shouldShow,
  watchActivity,
  watchQuota,
} from "../stores/notifications.ts";
import { onOrchestrationEvent, orchestration, orchestrationSync, providers } from "../stores/host.ts";
import { enabledProviders } from "../stores/providerMeta.ts";
import { windowOpen } from "../stores/ui.ts";

export const notificationPrefs = signal<NotificationPrefs>(DEFAULT_NOTIFICATION_PREFS);

/** Whether the system lets Suco show notifications: being read, as it said, or why it could not be read. */
export type PermissionState =
  | { kind: "loading" }
  | { kind: "known"; permission: NotificationPermission }
  | { kind: "failed"; error: string };
export const notificationPermission = signal<PermissionState>({ kind: "loading" });

const controller = createNotificationPrefsStorageController(Storage);

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Changes the settings; the promise settles once they are saved (rejects when they cannot be). */
export async function setNotificationPrefs(patch: Partial<NotificationPrefs>): Promise<void> {
  const persisted = await controller.savePatch(patch, untracked(notificationPrefs));
  notificationPrefs.set(persisted);
}

/** Every setting back to its default (local data cleared). */
export async function resetNotificationPrefs(): Promise<void> {
  const persisted = await controller.reset();
  notificationPrefs.set(persisted);
}

/** Reads the permission again, without asking (settings opens). */
export async function refreshNotificationPermission(): Promise<void> {
  try {
    notificationPermission.set({ kind: "known", permission: await Notifications.permission() });
  } catch (error) {
    notificationPermission.set({ kind: "failed", error: describe(error) });
  }
}

/** Asks the system to let Suco show notifications (the user pressed to allow them). */
export async function requestNotificationPermission(): Promise<void> {
  try {
    notificationPermission.set({ kind: "known", permission: await Notifications.requestPermission() });
  } catch (error) {
    notificationPermission.set({ kind: "failed", error: describe(error) });
  }
}

/** Suco is in front: its window open and the app active. */
const inFront = () => windowOpen() && lifecycle() === "active";

function show(note: Note) {
  const prefs = notificationPrefs();
  if (!shouldShow(note.kind, prefs, inFront())) return;
  Notifications.show({ id: note.id, title: note.title, body: note.body, silent: !prefs.sound }).catch(
    (error: unknown) => console.log("[client] could not show a notification:", describe(error)),
  );
}

/**
 * Loads the settings, reads the permission and starts telling what changes. `onPress` opens what a pressed
 * notification is about (one that started the app included).
 */
export async function startNotifications(onPress: (target: NotificationTarget) => void): Promise<void> {
  const loaded = await controller.load();
  if (loaded.status === "read_error") {
    console.log("[client] ignoring unreadable notification settings:", loaded.message);
  } else if (loaded.status === "unsupported_version") {
    console.log("[client] ignoring notification settings:", loaded.message);
  } else if (loaded.status === "invalid_format") {
    console.log(`[client] ignoring invalid notification settings (${loaded.reason})`);
  } else if (loaded.status === "ok") {
    notificationPrefs.set(loaded.prefs);
  }
  void refreshNotificationPermission();
  try {
    Notifications.on("press", ({ id }) => {
      const target = noteTarget(id);
      if (target) onPress(target);
    });
  } catch (error) {
    console.log("[client] notifications cannot be pressed:", describe(error));
  }

  // How turns ended, from the events since the last look (a snapshot after a reconnect says nothing of it).
  const ended: Map<string, EndedTurns extends ReadonlyMap<string, infer V> ? V : never> = new Map();
  onOrchestrationEvent((event) => {
    if (event.type === "turn.completed") {
      ended.set(event.payload.turnId, { status: event.payload.status, error: event.payload.error });
    }
  });

  let memory: ActivityMemory | null = null;
  let last: ActivityInput | null = null;
  let lastGeneration = -1;
  effect(() => {
    const state = orchestration();
    const sync = orchestrationSync();
    if (!sync.loaded) return;
    untracked(() => {
      // Every new subscription, snapshot reset, and replayed event through `head` (inclusive) rebuilds the baseline:
      // only live events after `head` (`sequence > head`) emit new notifications; withdrawals still run throughout.
      const rebaselining = isReplayBaseline(state.sequence, sync, lastGeneration);
      lastGeneration = sync.generation;
      if (
        !rebaselining &&
        last &&
        ended.size === 0 &&
        last.activeTurns === state.activeTurns &&
        last.pendingRequests === state.pendingRequests &&
        last.tasks === state.tasks
      ) {
        return;
      }
      last = state;
      const change = watchActivity(memory, state, ended, rebaselining);
      ended.clear();
      memory = change.memory;
      for (const note of change.notes) show(note);
      for (const id of change.withdrawn) {
        Notifications.close(id).catch((error: unknown) =>
          console.log("[client] could not take a notification back:", describe(error)),
        );
      }
    });
  });

  let quotaMemory: QuotaMemory = new Map();
  effect(() => {
    const snapshots = providers();
    const disabled = orchestration().settings.disabledProviders;
    untracked(() => {
      const change = watchQuota(quotaMemory, snapshots ? enabledProviders(snapshots, disabled) : null);
      quotaMemory = change.memory;
      for (const note of change.notes) show(note);
    });
  });
}
