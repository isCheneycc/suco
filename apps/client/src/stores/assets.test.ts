import assert from "node:assert/strict";
import { test } from "node:test";
import { createClientAssets } from "./assets.ts";
import { formatAssetUri, parseAssetLocator, type ResourceRef } from "@suco/protocol";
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

test("silently retries transient resource_io_error with bounded backoff without retrying permanent errors", async () => {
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

  let cancelCalls = 0;
  const cancelPort = createClientAssets(
    async ({ targets }) => {
      cancelCalls++;
      return targets.map(() => ({ kind: "error", reason: "resource_io_error" }));
    },
    0,
    [500],
  );
  const pending = cancelPort.resolve({ threadId: "t", raw: "cancelled.png" });
  await new Promise((r) => setTimeout(r, 20));
  cancelPort.clear();
  assert.equal(await pending, null);
  assert.equal(cancelCalls, 1);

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
  const racePort = createClientAssets(
    async ({ targets }) => {
      callNum++;
      if (callNum === 1) return targets.map(() => ({ kind: "error", reason: "resource_io_error" }));
      if (callNum === 2) {
        return new Promise((resolve) => {
          releaseSlowRetry = resolve;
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
    [1],
  );
  const slowPromise = racePort.resolve({ threadId: "t", raw: "live.png" });
  await new Promise((r) => setTimeout(r, 15));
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
  const before = { threadId: "a", raw, accessVersion: 1 };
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
