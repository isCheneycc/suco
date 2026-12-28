import { test } from "node:test";
import assert from "node:assert/strict";
import { ArtifactDraft, ResourceRef, RpcMethods, previewEnvelope } from "./index.ts";
const file = (path: string) => ({
  path,
  mime: "text/html",
  upload: {
    environmentId: "80000000-1111-4111-8111-111111111111",
    uploadId: "80000000-1111-4111-8111-111111111112",
    expiresAt: 1,
    digest: "0".repeat(64),
    size: 1,
  },
});
test("v30 manifests reject absolute, ambiguous or colliding paths, links and missing entries", () => {
  assert.ok(ArtifactDraft.safeParse({ entryPath: "index.html", entries: [file("index.html")] }).success);
  for (const path of ["/x", "C:/x", "a//b", "../file", "a/./file", "x/..", "x\\y", "a\0b", "a\nb", "./x", "foo/"]) {
    assert.equal(ArtifactDraft.safeParse({ entryPath: path, entries: [file(path)] }).success, false, path);
  }
  for (const path of ["index.html", "Index.HTML", "index.html/sub"]) {
    assert.equal(
      ArtifactDraft.safeParse({ entryPath: "index.html", entries: [file("index.html"), file(path)] }).success,
      false,
      path,
    );
  }
  assert.equal(ArtifactDraft.safeParse({ entryPath: "missing", entries: [file("index.html")] }).success, false);
  assert.equal(
    ArtifactDraft.safeParse({ entryPath: "index.html", entries: [{ ...file("index.html"), link: "../outside" }] })
      .success,
    false,
  );
  assert.equal(
    ResourceRef.safeParse({ kind: "image", id: "img", name: "f", size: 1, mime: "image/png" }).success,
    false,
  );
  assert.deepEqual(RpcMethods["artifacts.revise"].scope, ["read", "write"]);
  assert.equal(
    RpcMethods["artifacts.revise"].params.safeParse({
      commandId: "c",
      artifactId: "80000000-1111-4111-8111-111111111111",
      draft: { entryPath: "a", entries: [file("a")] },
    }).success,
    false,
  );
});

test("v34 preview supports explicit selection and bound renewal only, never absolute path requests", () => {
  const params = RpcMethods["preview.openFile"].params;
  const ok = (source: unknown) => params.safeParse({ threadId: "t", source }).success;
  assert.ok(ok({ kind: "pick" }));
  assert.ok(!ok({ kind: "pick", path: "/tmp/file" }));
  assert.ok(!ok({ kind: "external", path: "/tmp/file" }));
  assert.ok(!ok({ kind: "workspace", workspaceId: "w", path: "../file", revision: "a".repeat(64) }));
  assert.ok(!ok({ kind: "workspace", workspaceId: "w", path: "/tmp/file", revision: "a".repeat(64) }));
});

test("v50 preview.createSession rejects inline hash fields and previewEnvelope refuses zero-permission grants", () => {
  const createParams = RpcMethods["preview.createSession"].params;
  const base = {
    artifactId: "80000000-1111-4111-8111-111111111111",
    revisionId: "80000000-1111-4111-8111-111111111112",
  };
  assert.ok(createParams.safeParse(base).success);
  assert.ok(
    createParams.safeParse({ ...base, allowedActions: [], frameOrigin: "http://suco-preview.invalid" }).success,
  );
  assert.ok(createParams.safeParse({ ...base, allowedActions: ["read_manifest"] }).success);
  assert.equal(createParams.safeParse({ ...base, inlineScriptHashes: ["0".repeat(64)] }).success, false);
  assert.equal(createParams.safeParse({ ...base, inlineStyleHashes: ["0".repeat(64)] }).success, false);

  const sessionId = "80000000-1111-4111-8111-111111111113";
  const nonce = "A".repeat(43);
  const win = {};
  const zeroGrant = {
    session: {
      id: sessionId,
      environmentId: "80000000-1111-4111-8111-111111111110",
      hostInstanceId: "80000000-1111-4111-8111-111111111114",
      sessionId: "80000000-1111-4111-8111-111111111115",
      actorId: "actor",
      artifactId: base.artifactId,
      revisionId: base.revisionId,
      origin: "http://127.0.0.1:41234",
      allowedActions: [],
      expiresAt: 1000,
      revokedAt: null,
      createdAt: 1,
    },
    entryUrl: `http://127.0.0.1:41234/p/${sessionId}/index.html`,
    nonce,
    channelId: "B".repeat(43),
  };
  assert.equal(
    previewEnvelope(zeroGrant, win, {
      source: win,
      origin: zeroGrant.session.origin,
      data: { action: "read_manifest", previewSessionId: sessionId, nonce, requestId: "req-1" },
    }),
    null,
  );
});
