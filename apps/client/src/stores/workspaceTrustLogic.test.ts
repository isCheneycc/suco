import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProviderSnapshot } from "@suco/protocol";
import {
  canGrantWorkspaceTrust,
  isWorkspaceTrustDismissed,
  resolveWorkspaceTrustTarget,
  shouldConfirmWorkspaceTrustInDialog,
  shouldPromptWorkspaceTrust,
  shouldShowMenuTrustFooter,
  shouldShowOverviewTrustRow,
  workspaceTrustCacheKey,
  workspaceTrustEntryFromStatus,
  workspaceTrustRevision,
} from "./workspaceTrustLogic.ts";

const TOKEN_A = "a".repeat(64);

function readySnapshot(provider: string, overrides: Partial<ProviderSnapshot> = {}): ProviderSnapshot {
  return {
    provider,
    displayName: provider === "grok" ? "Grok Build" : "Codex",
    status: {
      state: "ready",
      version: "2.0.25",
      executable: `/usr/local/bin/${provider}`,
      account: { label: "user", plan: null, billing: "subscription" },
    },
    models: [],
    commands: [],
    plugins: null,
    discoveryError: null,
    quota: null,
    capabilities: {
      steer: true,
      permissionModes: ["full"],
      contextBreakdown: false,
      promptSuggestions: false,
      ultracode: false,
      directGoalClear: false,
      accent: "foreground",
      mcpStatus: true,
    },
    updatedAt: 1,
    ...overrides,
  };
}

const PROJECTS = new Map([
  ["p1", { id: "p1", name: "Suco", defaultWorkspaceId: "ws-local" }],
  ["p-scratch", { id: "p-scratch", name: "Scratch", defaultWorkspaceId: "ws-scratch" }],
]);

const WORKSPACES = new Map([
  ["ws-local", { id: "ws-local", kind: "local" as const, path: "/Users/dev/suco", version: 1 }],
  ["ws-worktree", { id: "ws-worktree", kind: "worktree" as const, path: "/Users/dev/suco-wt", version: 2 }],
  ["ws-scratch", { id: "ws-scratch", kind: "scratch" as const, path: "/tmp/suco-scratch/t1", version: 1 }],
]);

const THREADS = new Map([
  ["t-local", { id: "t-local", projectId: "p1", workspaceId: "ws-local" }],
  ["t-wt", { id: "t-wt", projectId: "p1", workspaceId: "ws-worktree" }],
  ["t-scratch", { id: "t-scratch", projectId: null, workspaceId: "ws-scratch" }],
]);

test("resolveWorkspaceTrustTarget shares workspaceKey across home project and thread in the same folder and skips scratch/remote/unready", () => {
  const snapshots = [
    readySnapshot("grok"),
    readySnapshot("codex", { status: { state: "not_logged_in", version: "1.0.0", message: "login" } }),
  ];
  const base = {
    threads: THREADS,
    projects: PROJECTS,
    workspaces: WORKSPACES,
    snapshots,
    disabledProviders: [] as string[],
    isLocalDesktop: true,
  };

  const fromProject = resolveWorkspaceTrustTarget({ ...base, provider: "grok", projectId: "p1" });
  const fromThread = resolveWorkspaceTrustTarget({ ...base, provider: "grok", threadId: "t-local" });
  assert.ok(fromProject && fromThread);
  assert.equal(fromProject.workspaceKey, fromThread.workspaceKey);
  assert.deepEqual(fromProject.rpcTarget, { provider: "grok", projectId: "p1" });
  assert.deepEqual(fromThread.rpcTarget, { provider: "grok", threadId: "t-local" });
  assert.equal(fromProject.workspaceName, "Suco");

  const fromWorktree = resolveWorkspaceTrustTarget({ ...base, provider: "grok", threadId: "t-wt" });
  assert.ok(fromWorktree);
  assert.equal(fromWorktree.workspaceKey, "/Users/dev/suco-wt");

  assert.equal(resolveWorkspaceTrustTarget({ ...base, provider: "grok", threadId: "t-scratch" }), null);
  assert.equal(resolveWorkspaceTrustTarget({ ...base, provider: "grok", projectId: "p-scratch" }), null);
  assert.equal(resolveWorkspaceTrustTarget({ ...base, provider: "grok", projectId: null }), null);
  assert.equal(
    resolveWorkspaceTrustTarget({ ...base, provider: "grok", projectId: "p1", isLocalDesktop: false }),
    null,
  );
  assert.equal(
    resolveWorkspaceTrustTarget({ ...base, provider: "grok", projectId: "p1", disabledProviders: ["grok"] }),
    null,
  );
  assert.equal(resolveWorkspaceTrustTarget({ ...base, provider: "codex", projectId: "p1" }), null);
  assert.notEqual(workspaceTrustRevision(snapshots[0]!, 1, "/repo"), workspaceTrustRevision(snapshots[0]!, 2, "/repo"));
});

test("prompting and granting require a Host confirmationToken and enforce modal and dismissal boundaries", () => {
  const withToken = workspaceTrustEntryFromStatus({
    state: "untrusted",
    canGrant: true,
    targetPath: "/Users/dev/suco",
    confirmationToken: TOKEN_A,
  });
  const missingToken = workspaceTrustEntryFromStatus({
    state: "untrusted",
    canGrant: true,
    targetPath: "/Users/dev/suco",
  });
  const blankToken = workspaceTrustEntryFromStatus({
    state: "untrusted",
    canGrant: true,
    targetPath: "/Users/dev/suco",
    confirmationToken: "   ",
  });
  const trusted = workspaceTrustEntryFromStatus({
    state: "trusted",
    canGrant: false,
    targetPath: "/Users/dev/suco",
    confirmationToken: TOKEN_A,
  });

  assert.equal(canGrantWorkspaceTrust(withToken), true);
  assert.equal(canGrantWorkspaceTrust(missingToken), false);
  assert.equal(canGrantWorkspaceTrust(blankToken), false);
  assert.equal(trusted.confirmationToken, null);

  // Without a Host confirmationToken, neither auto-prompt nor menu/overview quick-trust actions can grant.
  assert.equal(
    shouldShowMenuTrustFooter({
      isLocalDesktop: true,
      provider: "grok",
      hasWorkspaceTarget: true,
      entry: missingToken,
    }),
    false,
  );
  assert.equal(
    shouldShowOverviewTrustRow({ isLocalDesktop: true, hasWorkspaceTarget: true, entry: missingToken }),
    false,
  );
  assert.equal(
    shouldShowMenuTrustFooter({ isLocalDesktop: true, provider: "grok", hasWorkspaceTarget: true, entry: withToken }),
    true,
  );

  const base = {
    visible: true,
    isLocalDesktop: true,
    modalOpen: false,
    onboardingOpen: false,
    hasActivePrompt: false,
    provider: "grok",
    workspaceKey: "/Users/dev/suco",
    entry: withToken,
    dismissedKeys: new Set<string>(),
    granting: false,
  };

  assert.equal(shouldPromptWorkspaceTrust(base), true);
  assert.equal(shouldPromptWorkspaceTrust({ ...base, entry: missingToken }), false);
  assert.equal(shouldPromptWorkspaceTrust({ ...base, isLocalDesktop: false }), false);
  assert.equal(shouldPromptWorkspaceTrust({ ...base, modalOpen: true }), false);
  assert.equal(shouldPromptWorkspaceTrust({ ...base, onboardingOpen: true }), false);
  assert.equal(shouldPromptWorkspaceTrust({ ...base, hasActivePrompt: true }), false);
  assert.equal(shouldPromptWorkspaceTrust({ ...base, granting: true }), false);

  // Dismissal is scoped strictly to (provider, workspaceKey).
  const dismissed = new Set([workspaceTrustCacheKey("grok", "/Users/dev/suco")]);
  assert.equal(isWorkspaceTrustDismissed(dismissed, "grok", "/Users/dev/suco"), true);
  assert.equal(shouldPromptWorkspaceTrust({ ...base, dismissedKeys: dismissed }), false);
  assert.equal(shouldPromptWorkspaceTrust({ ...base, provider: "codex", dismissedKeys: dismissed }), true);
  assert.equal(
    shouldPromptWorkspaceTrust({ ...base, workspaceKey: "/Users/dev/other", dismissedKeys: dismissed }),
    true,
  );
});

test("quick-trust shortcuts require confirmation dialog whenever targetPath differs from workspacePath", () => {
  assert.equal(shouldConfirmWorkspaceTrustInDialog("/repo/packages/a", "/repo"), true);
  assert.equal(shouldConfirmWorkspaceTrustInDialog("/tmp/link", "/private/tmp/real"), true);
  assert.equal(shouldConfirmWorkspaceTrustInDialog("/repo", "/repo"), false);
  assert.equal(shouldConfirmWorkspaceTrustInDialog("/repo", null), false);
});
