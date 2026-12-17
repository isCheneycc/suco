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
  assert.equal(await port.resolve({ ...ctx, raw: "suco://artifact/abc", text: "![a](suco://artifact/abc" }), null);
  assert.equal(await port.resolve({ ...ctx, raw: "a.p", text: "![a](a.p" }), null);
  assert.equal(calls.length, 0);
  await Promise.all(["a.png", "b.png", "a.png"].map((raw) => port.resolve({ ...ctx, raw, text: "![](" + raw + ")" })));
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
    await port.resolve({ ...ctx, raw, streaming: true, text: "![](" + raw + ")" });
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
