// Lightweight per-composer branch info when no full change inventory subscription is active.
// Reuses an active full inventory when present; otherwise reads `git.branchInfo({ threadId })` on workspace updates.
import { batch, cleanup, computed, effect, signal, untracked } from "nsh";
import type { GitChanges, RpcResult, Thread } from "@suco/protocol/client";
import { connection, describeFailure } from "../../services/host.ts";
import { createSingleFlight, type ReadFailure, type RefreshMode, type SingleFlight } from "../../stores/changes.ts";
import { deviceCache, orchestration } from "../../stores/host.ts";
import { access } from "../worktrees/access.ts";
import { changesOf, hasActiveChanges, refreshChanges } from "./data.ts";
import {
  acquireWorkspaceContent,
  bumpWorkspaceContent,
  classifyReadFailure,
  contentVersionOf,
  forbiddenFailure,
  threadAccessFailure,
  threadBindingKey,
} from "./workspaceContent.ts";

export type BranchInfo = NonNullable<RpcResult<"git.branchInfo">>;
export type BranchLoad =
  | { readonly status: "loading" }
  | ReadFailure
  | { readonly status: "ready"; readonly info: BranchInfo | null };

const fromChanges = (changes: GitChanges): BranchInfo | null =>
  changes.state === "ready" ? { branch: changes.branch, head: changes.head, atRoot: true } : null;

export function useThreadBranchInfo(thread: () => Thread | null) {
  const local = signal<{ readonly bindingKey: string; readonly load: BranchLoad } | null>(null);
  let activeFlight: { readonly threadId: string; readonly flight: SingleFlight } | null = null;

  cleanup(deviceCache.onClear(() => local.set(null)));

  const key = computed(() => {
    const t = thread();
    return t && t.projectId !== null ? threadBindingKey(orchestration(), t.id) : null;
  });
  const grant = computed(access);

  effect(() => {
    const bindingKey = key();
    const t = untracked(thread);
    const hasInventory = t ? hasActiveChanges(t.id) : false;
    const forbidden = grant() === "forbidden";
    const ready = connection.status().phase === "ready";

    if (bindingKey === null || forbidden || !ready || hasInventory || !t) {
      if (bindingKey === null || forbidden) untracked(() => local.set(null));
      return;
    }

    let alive = true;
    const threadId = t.id;
    // Seed from a fresh same-binding inventory when leaving the workbench to avoid flashing "loading".
    untracked(() => {
      if (local()?.bindingKey === bindingKey) return;
      const cached = changesOf(threadId);
      local.set(
        cached?.status === "ready" && cached.bindingKey === bindingKey
          ? { bindingKey, load: { status: "ready", info: fromChanges(cached.changes) } }
          : null,
      );
    });

    const flight = createSingleFlight(
      async (mode) => {
        if (!alive) return false;
        if (untracked(access) === "forbidden") {
          local.set({ bindingKey, load: forbiddenFailure() });
          return false;
        }
        const prev = untracked(local);
        const hasReady = prev?.bindingKey === bindingKey && prev.load.status === "ready";
        if (mode === "manual" ? !hasReady : !prev || prev.bindingKey !== bindingKey) {
          local.set({ bindingKey, load: { status: "loading" } });
        }
        try {
          const info = await connection.request("git.branchInfo", { threadId });
          if (!alive || threadBindingKey(untracked(orchestration), threadId) !== bindingKey) return false;
          local.set({
            bindingKey,
            load: untracked(access) === "forbidden" ? forbiddenFailure() : { status: "ready", info },
          });
          return untracked(access) !== "forbidden";
        } catch (error) {
          if (!alive || threadBindingKey(untracked(orchestration), threadId) !== bindingKey) return false;
          const { failure, fatal } = classifyReadFailure(error);
          const latest = untracked(local);
          if (!fatal && mode === "background" && latest?.bindingKey === bindingKey && latest.load.status === "ready") {
            console.warn("[branchInfo] background refresh failed:", threadId, describeFailure(error));
            return true;
          }
          local.set({ bindingKey, load: failure });
          return !fatal;
        }
      },
      () => untracked(() => contentVersionOf(threadId)),
    );
    activeFlight = { threadId, flight };

    const release = untracked(() =>
      acquireWorkspaceContent(t, bindingKey, { onContentChange: () => void flight.run("background") }),
    );
    void flight.run("background");

    cleanup(() => {
      alive = false;
      if (activeFlight?.flight === flight) activeFlight = null;
      flight.cancel();
      untracked(release);
    });
  });

  const load = (): BranchLoad => {
    const t = thread();
    if (!t || t.projectId === null) return { status: "ready", info: null };
    const state = orchestration();
    const blocked = threadAccessFailure(state, t.id);
    if (blocked) return blocked;
    if (hasActiveChanges(t.id)) {
      const entry = changesOf(t.id);
      if (!entry) return { status: "loading" };
      return entry.status === "ready" ? { status: "ready", info: fromChanges(entry.changes) } : entry;
    }
    const entry = local();
    const bindingKey = threadBindingKey(state, t.id);
    return entry && bindingKey !== null && entry.bindingKey === bindingKey ? entry.load : { status: "loading" };
  };

  const refresh = (mode: RefreshMode = "manual"): Promise<void> => {
    const t = untracked(thread);
    if (!t || t.projectId === null) return Promise.resolve();
    if (untracked(() => hasActiveChanges(t.id))) return refreshChanges(t.id, mode);
    if (activeFlight?.threadId !== t.id) return Promise.resolve();
    const flight = activeFlight.flight;
    let pending!: Promise<void>;
    batch(() => {
      if (mode === "manual") bumpWorkspaceContent(t.id);
      pending = flight.run(mode);
    });
    return pending;
  };

  return { load, refresh };
}
