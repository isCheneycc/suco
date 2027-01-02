import assert from "node:assert/strict";
import { test } from "node:test";
import { createClientAssets, findFailedAssetReason, resolveAssetSync } from "./assets.ts";
import {
  formatAssetUri,
  formatShortRefHandle,
  parseAssetLocator,
  type FailedAssetBinding,
  type InlineAssetBinding,
  type ResourceRef,
} from "@suco/protocol";
const ref: ResourceRef = {
  kind: "workspace_file",
  name: "a b.png",
  repoPath: "图/a b.png",
  environmentId: "env",
  workspaceId: "w",
  mime: "image/png",
  size: 4,
  digest: "a".repeat(64),
};
test("closed streaming destinations batch once, recorded images use the snapshot directly", async () => {
  const calls: string[][] = [];
  const port = createClientAssets(async ({ targets }) => {
    calls.push(targets);
    return targets.map(() => ({ kind: "resolved", ref, mime: ref.mime }));
  }, 1);
  const ctx = { threadId: "t", streaming: true };
  assert.equal(await port.resolve({ ...ctx, raw: "suco://artifact/abc" }), null);
  // Incomplete Markdown destinations are filtered by NSH (suco-native/src/markdown.rs).
  assert.equal(calls.length, 0);
  await Promise.all(["a.png", "b.png", "a.png"].map((raw) => port.resolve({ ...ctx, raw })));
  assert.deepEqual(calls, [["a.png", "b.png"]]);
  assert.deepEqual(
    await port.resolve({ threadId: "t", raw: "gone.png", assetTargets: ["gone.png"], resources: [ref] }),
    { kind: "resolved", ref, mime: ref.mime },
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(parseAssetLocator(formatAssetUri(ref)), {
    kind: "suco_workspace",
    workspaceId: "w",
    path: ref.repoPath,
    digest: ref.digest,
  });
  assert.equal(parseAssetLocator("suco://workspace/w/%2e%2e/passwd").kind, "invalid");
});

test("workspace paths stay relative on RPC and deleted child snapshots remain addressable", async () => {
  const calls: string[] = [];
  const port = createClientAssets(async ({ targets }) => {
    calls.push(...targets);
    return targets.map(() => ({ kind: "error", reason: "resource_missing" }));
  }, 1);
  const ctx = { threadId: "t", workspacePath: "/work/test" };
  for (const raw of [
    "file:///work/test/docs/a%20b.pdf",
    "/work/test/x.png",
    "/work/test2/other.png",
    "/work/test/../other.png",
  ])
    await port.resolve({ ...ctx, raw, streaming: true });
  assert.deepEqual(calls, ["docs/a%20b.pdf", "x.png"]);
});
test("a summary uses the delivered snapshot without a live child workspace", async () => {
  const port = createClientAssets(async () => assert.fail("must use snapshot"));
  const value = await port.resolve({ threadId: "parent", raw: "图/a%20b.png", resources: [ref] });
  assert.deepEqual(value, { kind: "resolved", ref, mime: ref.mime });
});

test("child asset paths never fall back to the requester after deletion", async () => {
  const calls: string[] = [];
  const port = createClientAssets(async ({ targets }) => {
    calls.push(...targets);
    return targets.map(() => ({ kind: "error", reason: "resource_missing" }));
  });
  const ctx = { threadId: "parent", workspacePath: "/isolated", assetWorkspaceId: "w", resources: [ref] };
  for (const raw of ["/isolated/图/a%20b.png", "file:///isolated/图/a%20b.png"]) {
    assert.deepEqual(await port.resolve({ ...ctx, recordedOnly: true, raw }), {
      kind: "resolved",
      ref,
      mime: ref.mime,
    });
  }
  await port.resolve({ ...ctx, raw: "report.pdf" });
  await port.resolve({ ...ctx, raw: "file:///isolated/docs/report%20two.pdf" });
  await port.resolve({ ...ctx, raw: "/parent/report.pdf" });
  await port.resolve({ ...ctx, recordedOnly: true, raw: "report.pdf" });
  assert.deepEqual(calls, ["suco://workspace/w/report.pdf", "suco://workspace/w/docs/report%20two.pdf"]);
});

test("tilde worktree paths resolve to workspace-relative targets or forward to Host instead of premature outside_scope", async () => {
  const calls: string[] = [];
  const port = createClientAssets(async ({ targets }) => {
    calls.push(...targets);
    return targets.map(() => ({ kind: "error", reason: "resource_missing" }));
  }, 1);
  const wtPath = "/Users/alice/.suco-verify/worktrees/env/wt1";
  // Matches home-based workspacePath -> converted to workspace-relative path
  await port.resolve({
    threadId: "t",
    workspacePath: wtPath,
    raw: "~/.suco-verify/worktrees/env/wt1/docs/sample.pdf",
  });
  // Matches recorded snapshot directly via ~/ path
  assert.deepEqual(
    await port.resolve({
      threadId: "t",
      workspacePath: wtPath,
      resources: [ref],
      raw: "~/.suco-verify/worktrees/env/wt1/图/a%20b.png",
    }),
    { kind: "resolved", ref, mime: ref.mime },
  );
  // Tilde path with non-/Users workspacePath still forwards to Host so Host checks real homedir()
  await port.resolve({
    threadId: "t",
    workspacePath: "/custom-home/.suco/worktrees/env/wt1",
    raw: "~/.suco/worktrees/env/wt1/docs/guide.pdf",
  });
  // Path traversal in ~/ is still rejected upfront
  assert.deepEqual(
    await port.resolve({
      threadId: "t",
      workspacePath: wtPath,
      raw: "~/.suco-verify/worktrees/env/wt1/../../secret.pdf",
    }),
    { kind: "error", reason: "outside_scope" },
  );
  assert.deepEqual(calls, ["docs/sample.pdf", "~/.suco/worktrees/env/wt1/docs/guide.pdf"]);
});

test("silently retries transient resource_io_error with bounded backoff without retrying permanent errors", async (ctx) => {
  let attempts = 0;
  const port = createClientAssets(
    async ({ targets }) => {
      attempts++;
      return targets.map((t) => {
        if (t === "missing.png") return { kind: "error", reason: "resource_missing" };
        if (t === "flaky.png" && attempts < 3) return { kind: "error", reason: "resource_io_error" };
        return { kind: "resolved", ref, mime: ref.mime };
      });
    },
    0,
    [1, 1],
  );
  const [missing, flaky] = await Promise.all([
    port.resolve({ threadId: "t", raw: "missing.png" }),
    port.resolve({ threadId: "t", raw: "flaky.png" }),
  ]);
  assert.deepEqual(missing, { kind: "error", reason: "resource_missing" });
  assert.deepEqual(flaky, { kind: "resolved", ref, mime: ref.mime });
  assert.equal(attempts, 3);

  // Permanent resource_missing alone never triggers a retry
  let missingCalls = 0;
  const missingPort = createClientAssets(
    async ({ targets }) => {
      missingCalls++;
      return targets.map(() => ({ kind: "error", reason: "resource_missing" }));
    },
    0,
    [1, 1],
  );
  assert.deepEqual(await missingPort.resolve({ threadId: "t", raw: "gone.png" }), {
    kind: "error",
    reason: "resource_missing",
  });
  assert.equal(missingCalls, 1);

  // Exhausted transient retries settle honestly to resource_io_error, and clear() cancels pending retry timers
  let failCalls = 0;
  const failingPort = createClientAssets(
    async () => {
      failCalls++;
      throw new Error("temporary disconnect");
    },
    0,
    [1, 1],
  );
  assert.deepEqual(await failingPort.resolve({ threadId: "t", raw: "broken.png" }), {
    kind: "error",
    reason: "resource_io_error",
  });
  assert.equal(failCalls, 3);

  ctx.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let cancelCalls = 0;
    let notifyCancelAttempt!: () => void;
    const cancelAttempted = new Promise<void>((resolve) => {
      notifyCancelAttempt = resolve;
    });
    const cancelPort = createClientAssets(
      async ({ targets }) => {
        cancelCalls++;
        notifyCancelAttempt();
        return targets.map(() => ({ kind: "error", reason: "resource_io_error" }));
      },
      0,
      [500],
    );
    const pending = cancelPort.resolve({ threadId: "t", raw: "cancelled.png" });
    ctx.mock.timers.tick(0);
    await cancelAttempted;
    await Promise.resolve();
    await Promise.resolve();
    cancelPort.clear();
    assert.equal(await pending, null);
    ctx.mock.timers.tick(500);
    assert.equal(cancelCalls, 1);
  } finally {
    ctx.mock.timers.reset();
  }

  // Permanent protocol rejections (command_rejected / invalid_params / forbidden) never retry
  for (const [error, expectedReason] of [
    [{ code: "command_rejected", reason: "resource_invalid" }, "resource_io_error"],
    [{ code: "invalid_params", message: "bad target" }, "resource_io_error"],
    [{ code: "forbidden", message: "denied" }, "outside_scope"],
  ] as const) {
    let calls = 0;
    const permPort = createClientAssets(
      async () => {
        calls++;
        throw error;
      },
      0,
      [1, 1],
    );
    assert.deepEqual(await permPort.resolve({ threadId: "t", raw: "perm.png" }), {
      kind: "error",
      reason: expectedReason,
    });
    assert.equal(calls, 1);
  }

  // Stale in-flight retry returning an older revision must NOT overwrite a newer cached resolution
  let callNum = 0;
  let releaseSlowRetry!: (res: import("@suco/protocol").ResolvedAssetItem[]) => void;
  let notifySlowRetryEntered!: () => void;
  const slowRetryEntered = new Promise<void>((resolve) => {
    notifySlowRetryEntered = resolve;
  });
  const racePort = createClientAssets(
    async ({ targets }) => {
      callNum++;
      if (callNum === 1) return targets.map(() => ({ kind: "error", reason: "resource_io_error" }));
      if (callNum === 2) {
        return new Promise((resolve) => {
          releaseSlowRetry = resolve;
          notifySlowRetryEntered();
        });
      }
      return targets.map(() => ({
        kind: "resolved",
        ref,
        mime: ref.mime,
        revision: "new-rev",
        grant: { ticket: "t-new", expiresAt: Date.now() + 60_000 },
      }));
    },
    0,
    [0],
  );
  const slowPromise = racePort.resolve({ threadId: "t", raw: "live.png" });
  await slowRetryEntered;
  const fastResult = await racePort.resolve({ threadId: "t", raw: "live.png" });
  assert.equal(fastResult?.kind === "resolved" ? fastResult.revision : null, "new-rev");
  releaseSlowRetry([
    {
      kind: "resolved",
      ref,
      mime: ref.mime,
      revision: "old-rev",
      grant: { ticket: "t-old", expiresAt: Date.now() + 60_000 },
    },
  ]);
  await slowPromise;
  const cachedResult = await racePort.resolve({ threadId: "t", raw: "live.png" });
  assert.equal(cachedResult?.kind === "resolved" ? cachedResult.revision : null, "new-rev");
});

test("rollback separates cached and in-flight artifact lookups without dropping another session's grant", async () => {
  const artifact: ResourceRef = {
    kind: "artifact_revision",
    artifactId: "fd0ff296-6842-430f-99cb-d76a10d079b8",
    revisionId: "365e02c5-2684-434a-ba31-5b8bd7d69ddd",
    environmentId: "env",
    manifestId: "5c9c2350-fdf5-45c5-9d76-5c068fac6288",
    entryPath: "report.txt",
    title: "Report",
    artifactKind: "file",
    size: 4,
    mime: "text/plain",
  };
  const raw = formatAssetUri(artifact).replace("suco://artifact/", "suco://%61rtifact/");
  assert.equal(parseAssetLocator(raw).kind, "suco_artifact");
  const hit = { kind: "resolved", ref: artifact, mime: artifact.mime } as const;
  const miss = { kind: "error", reason: "outside_scope" } as const;
  const calls: string[] = [];
  let release!: () => void;
  let notify!: () => void;
  const slow = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    notify = resolve;
  });
  let authorized = true;
  const port = createClientAssets(async ({ threadId, turnId }) => {
    calls.push(threadId);
    if (turnId && authorized) {
      notify();
      await slow;
      return [hit];
    }
    return [authorized ? hit : miss];
  }, 0);
  const before = { threadId: "a", raw, accessVersion: 1, streaming: true };
  const other = { ...before, threadId: "b" };
  assert.deepEqual(await port.resolve(before), hit);
  assert.deepEqual(await port.resolve(other), hit);
  const late = port.resolve({ ...before, turnId: "turn" });
  await started;
  authorized = false;
  const after = { ...before, accessVersion: 2 };
  assert.deepEqual(await port.resolve(after), miss);
  assert.deepEqual(await port.resolve(other), hit);
  release();
  await late;
  assert.deepEqual(await port.resolve({ ...after, turnId: "turn" }), miss);
  assert.deepEqual(calls, ["a", "b", "a", "a", "a"]);
});

test("short handles enforce closed binding on persisted messages and allow live RPC while streaming", async () => {
  const artifact: ResourceRef = {
    kind: "artifact_revision",
    artifactId: "fd0ff296-6842-430f-99cb-d76a10d079b8",
    revisionId: "365e02c5-2684-434a-ba31-5b8bd7d69ddd",
    environmentId: "env",
    manifestId: "5c9c2350-fdf5-45c5-9d76-5c068fac6288",
    entryPath: "preview.html",
    title: "Preview",
    artifactKind: "html",
    size: 42,
    mime: "text/html",
  };
  const validShort = formatShortRefHandle(48);
  const memberShort = formatShortRefHandle(48, "styles.css");
  const badCheckShort = "suco://ref/48-9";
  assert.equal(parseAssetLocator(badCheckShort).kind, "invalid");

  const rpcCalls: string[][] = [];
  const port = createClientAssets(async ({ targets }) => {
    rpcCalls.push(targets);
    return targets.map(() => ({ kind: "resolved", ref: artifact, mime: artifact.mime }));
  }, 0);

  // Streaming incomplete prefix returns null without RPC.
  assert.equal(await port.resolve({ threadId: "t", raw: "suco://ref/48", streaming: true }), null);
  assert.equal(rpcCalls.length, 0);

  // Streaming complete valid short handle is allowed to resolve via RPC.
  assert.deepEqual(await port.resolve({ threadId: "t", raw: validShort, streaming: true }), {
    kind: "resolved",
    ref: artifact,
    mime: artifact.mime,
  });
  assert.deepEqual(rpcCalls, [[validShort]]);

  // Persisted unbound valid short handle NEVER triggers RPC: reports invalid_reference or binding_truncated.
  assert.deepEqual(await port.resolve({ threadId: "t", raw: validShort }), {
    kind: "error",
    reason: "invalid_reference",
  });
  assert.deepEqual(await port.resolve({ threadId: "t", raw: validShort, assetBindingTruncated: true }), {
    kind: "error",
    reason: "binding_truncated",
  });
  // Persisted malformed suco:// URI reports invalid_reference (never outside_scope or binding_truncated).
  assert.deepEqual(await port.resolve({ threadId: "t", raw: "suco://ref/48", assetBindingTruncated: true }), {
    kind: "error",
    reason: "invalid_reference",
  });
  assert.deepEqual(await port.resolve({ threadId: "t", raw: badCheckShort }), {
    kind: "error",
    reason: "invalid_reference",
  });
  // recordedOnly unbound suco:// URI distinguishes invalid_reference / binding_truncated vs workspace resource_missing.
  assert.deepEqual(await port.resolve({ threadId: "t", raw: formatAssetUri(artifact), recordedOnly: true }), {
    kind: "error",
    reason: "invalid_reference",
  });
  assert.deepEqual(
    await port.resolve({
      threadId: "t",
      raw: formatAssetUri(artifact),
      recordedOnly: true,
      assetBindingTruncated: true,
    }),
    { kind: "error", reason: "binding_truncated" },
  );
  assert.equal(rpcCalls.length, 1);

  // Persisted short handle hitting inlineAssets or assetTargets resolves synchronously without RPC.
  const memberRef: ResourceRef = { ...artifact, memberPath: "styles.css", mime: "text/css" };
  const inlineAssets: InlineAssetBinding[] = [
    { target: validShort, ref: artifact },
    { target: memberShort, ref: memberRef },
  ];
  assert.deepEqual(await port.resolve({ threadId: "t", raw: validShort, inlineAssets }), {
    kind: "resolved",
    ref: artifact,
    mime: artifact.mime,
  });
  assert.deepEqual(await port.resolve({ threadId: "t", raw: memberShort, inlineAssets }), {
    kind: "resolved",
    ref: memberRef,
    mime: "text/css",
  });
  assert.deepEqual(
    await port.resolve({ threadId: "t", raw: validShort, assetTargets: [validShort], resources: [artifact] }),
    { kind: "resolved", ref: artifact, mime: artifact.mime },
  );
  assert.equal(rpcCalls.length, 1);

  // S2: Persisted failedAssets reasons take precedence over assetBindingTruncated and never trigger RPC.
  const outsideShort = formatShortRefHandle(49);
  const missingShort = formatShortRefHandle(50);
  const ioShort = formatShortRefHandle(51);
  const longUri = formatAssetUri(artifact);
  const failedAssets: FailedAssetBinding[] = [
    { target: outsideShort, reason: "outside_scope" },
    { target: missingShort, reason: "resource_missing" },
    { target: ioShort, reason: "resource_io_error" },
    { target: longUri, reason: "outside_scope" },
  ];
  assert.deepEqual(
    await port.resolve({ threadId: "t", raw: outsideShort, failedAssets, assetBindingTruncated: true }),
    { kind: "error", reason: "outside_scope" },
  );
  assert.deepEqual(
    await port.resolve({ threadId: "t", raw: missingShort, failedAssets, assetBindingTruncated: true }),
    { kind: "error", reason: "resource_missing" },
  );
  assert.deepEqual(await port.resolve({ threadId: "t", raw: ioShort, failedAssets, assetBindingTruncated: true }), {
    kind: "error",
    reason: "resource_io_error",
  });
  assert.deepEqual(await port.resolve({ threadId: "t", raw: longUri, failedAssets, assetBindingTruncated: true }), {
    kind: "error",
    reason: "outside_scope",
  });
  assert.deepEqual(
    await port.resolve({
      threadId: "t",
      raw: longUri,
      recordedOnly: true,
      failedAssets,
      assetBindingTruncated: true,
    }),
    { kind: "error", reason: "outside_scope" },
  );
  // Unlisted valid short handle still falls back to binding_truncated / invalid_reference without RPC.
  assert.deepEqual(await port.resolve({ threadId: "t", raw: validShort, failedAssets, assetBindingTruncated: true }), {
    kind: "error",
    reason: "binding_truncated",
  });
  // R2-M4: Unbound immutable long URIs (suco_artifact, suco_input, suco_workspace with digest) on normal persisted
  // messages also enforce closed binding (0 RPC calls) even when assetBindingTruncated omitted them from failedAssets.
  const otherArtifactUri = "suco://artifact/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
  const otherInputUri = "suco://input/33333333-3333-4333-8333-333333333333";
  const snapshotUri = formatAssetUri(ref);
  for (const uri of [otherArtifactUri, otherInputUri, snapshotUri]) {
    assert.deepEqual(await port.resolve({ threadId: "t", raw: uri, assetBindingTruncated: true }), {
      kind: "error",
      reason: "binding_truncated",
    });
    assert.deepEqual(await port.resolve({ threadId: "t", raw: uri }), {
      kind: "error",
      reason: "invalid_reference",
    });
  }
  assert.equal(rpcCalls.length, 1);

  // Live non-digest workspace URI retains dynamic RPC resolution on persisted messages.
  assert.deepEqual(await port.resolve({ threadId: "t", raw: "suco://workspace/w/live.txt" }), {
    kind: "resolved",
    ref: artifact,
    mime: artifact.mime,
  });
  assert.deepEqual(rpcCalls, [[validShort], ["suco://workspace/w/live.txt"]]);

  // Streaming ignores persisted failedAssets and still resolves via live RPC.
  assert.deepEqual(await port.resolve({ threadId: "t", raw: outsideShort, failedAssets, streaming: true }), {
    kind: "resolved",
    ref: artifact,
    mime: artifact.mime,
  });
  assert.deepEqual(rpcCalls, [[validShort], ["suco://workspace/w/live.txt"], [outsideShort]]);
});

test("resolveAssetSync enforces closed binding synchronously without falling through to dynamic resolution", () => {
  const artifact: ResourceRef = {
    kind: "artifact_revision",
    artifactId: "fd0ff296-6842-430f-99cb-d76a10d079b8",
    revisionId: "365e02c5-2684-434a-ba31-5b8bd7d69ddd",
    environmentId: "env",
    manifestId: "5c9c2350-fdf5-45c5-9d76-5c068fac6288",
    entryPath: "preview.html",
    title: "Preview",
    artifactKind: "html",
    size: 42,
    mime: "text/html",
  };
  const validShort = formatShortRefHandle(48);
  const failedAssets: FailedAssetBinding[] = [{ target: validShort, reason: "outside_scope" }];

  assert.equal(findFailedAssetReason(failedAssets, validShort), "outside_scope");
  assert.equal(findFailedAssetReason(failedAssets, "suco://ref/99-0"), null);

  assert.equal(resolveAssetSync({ threadId: "t", raw: "suco://ref/48", streaming: true }), null);
  assert.deepEqual(resolveAssetSync({ threadId: "t", raw: "https://example.com/a.png" }), {
    kind: "external_url",
    url: "https://example.com/a.png",
  });
  assert.deepEqual(
    resolveAssetSync({ threadId: "t", raw: validShort, inlineAssets: [{ target: validShort, ref: artifact }] }),
    { kind: "resolved", ref: artifact, mime: artifact.mime },
  );
  // Persisted failedAssets takes precedence over assetBindingTruncated.
  assert.deepEqual(resolveAssetSync({ threadId: "t", raw: validShort, failedAssets, assetBindingTruncated: true }), {
    kind: "error",
    reason: "outside_scope",
  });
  // Invalid suco:// vs non-suco:// locators settle synchronously with distinct reasons.
  assert.deepEqual(resolveAssetSync({ threadId: "t", raw: "suco://ref/48", assetBindingTruncated: true }), {
    kind: "error",
    reason: "invalid_reference",
  });
  assert.deepEqual(resolveAssetSync({ threadId: "t", raw: "javascript:alert(1)" }), {
    kind: "error",
    reason: "outside_scope",
  });
  // Unbound persisted immutable locators settle synchronously to binding_truncated / invalid_reference.
  for (const uri of [
    validShort,
    formatAssetUri(artifact),
    "suco://input/33333333-3333-4333-8333-333333333333",
    formatAssetUri(ref),
  ]) {
    assert.deepEqual(resolveAssetSync({ threadId: "t", raw: uri }), {
      kind: "error",
      reason: "invalid_reference",
    });
    assert.deepEqual(resolveAssetSync({ threadId: "t", raw: uri, assetBindingTruncated: true }), {
      kind: "error",
      reason: "binding_truncated",
    });
    // While streaming, valid immutable locators defer to async live RPC.
    assert.equal(resolveAssetSync({ threadId: "t", raw: uri, streaming: true }), null);
  }
  // Non-immutable live workspace locators defer to dynamic resolution.
  assert.equal(resolveAssetSync({ threadId: "t", raw: "suco://workspace/w/live.png" }), null);
  assert.equal(resolveAssetSync({ threadId: "t", raw: "docs/diagram.png" }), null);
});

test("createClientAssets.peek returns cached streaming resolutions without RPC and preserves closed binding", async () => {
  const shortHandle = formatShortRefHandle(72);
  let rpcCount = 0;
  const port = createClientAssets(async ({ targets }) => {
    rpcCount++;
    return targets.map(() => ({ kind: "resolved", ref, mime: ref.mime }));
  }, 0);

  assert.equal(port.peek({ threadId: "t", raw: shortHandle, streaming: true }), null);
  assert.equal(rpcCount, 0);

  await port.resolve({ threadId: "t", raw: shortHandle, streaming: true });
  assert.equal(rpcCount, 1);

  // Streaming peek returns the cached resolution without triggering a new RPC.
  assert.deepEqual(port.peek({ threadId: "t", raw: shortHandle, streaming: true }), {
    kind: "resolved",
    ref,
    mime: ref.mime,
  });
  assert.equal(rpcCount, 1);

  // Once finalized (!streaming), unbound immutable handle stays refused (never resurrects streaming cache).
  assert.deepEqual(port.peek({ threadId: "t", raw: shortHandle, streaming: false }), {
    kind: "error",
    reason: "invalid_reference",
  });
  assert.equal(rpcCount, 1);
});
