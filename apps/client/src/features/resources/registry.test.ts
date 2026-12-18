import assert from "node:assert/strict";
import { test } from "node:test";
import type { ArtifactRef, UserInputRef, WorkspaceFileRef } from "@suco/protocol";
import {
  canRetryLocal,
  localFailure,
  updateLocalFailures,
  rowTarget,
  workspaceTarget,
  registry,
  resolveResourceActions,
  type ResourceContext,
} from "./registry.ts";
import { clearImageFailure } from "../session/imageRetry.ts";

const common = { environmentId: crypto.randomUUID(), mime: "text/plain", size: 5 };
const file: WorkspaceFileRef = {
  ...common,
  kind: "workspace_file",
  workspaceId: "w",
  repoPath: "lib/a.txt",
  name: "a.txt",
};
const input: UserInputRef = {
  ...common,
  kind: "user_input",
  inputId: crypto.randomUUID(),
  name: "a.txt",
  mediaKind: "file",
  blobDigest: "0".repeat(64),
};
const artifact: ArtifactRef = {
  ...common,
  kind: "artifact_revision",
  artifactId: crypto.randomUUID(),
  revisionId: crypto.randomUUID(),
  manifestId: crypto.randomUUID(),
  entryPath: "a.txt",
  title: "a",
  artifactKind: "file",
};
const context: ResourceContext = {
  ref: file,
  workspacePath: "/work/project",
  connection: "ready",
  platform: "macos",
  sameMachine: true,
  capabilities: { download: true, clipboard: true },
  scopes: ["read"],
  surface: "changes_list",
};
const ids = (ctx: ResourceContext) => resolveResourceActions(ctx).map((a) => a.id);

test("macOS menus prioritize Finder, then system open, with editor and copy path/relative path where applicable", () => {
  assert.deepEqual(ids(context), ["reveal_in_finder", "open_local", "open_editor", "copy_path", "copy_relative_path"]);
  assert.ok(resolveResourceActions(context).every((a) => a.enabled && !a.disabledReason));
  assert.deepEqual(ids({ ...context, surface: "message_file", ref: { ...file, digest: "0".repeat(64) } }), [
    "reveal_in_finder",
    "open_local",
    "copy_path",
    "copy_relative_path",
    "download",
  ]);
  for (const ref of [input, artifact])
    for (const surface of ["message_file", "image_preview", "tool_image"] as const) {
      const ctx = { ...context, ref, surface };
      assert.deepEqual(ids(ctx), ["reveal_in_finder", "open_local", "download"]);
      assert.ok(resolveResourceActions(ctx).every((a) => a.enabled));
    }
  const deleted = resolveResourceActions({ ...context, deleted: true });
  assert.ok(deleted.filter((a) => a.intent).every((a) => !a.enabled && a.disabledReason === "文件已不存在或已被移除"));
  assert.deepEqual(
    deleted.filter((a) => a.enabled).map((a) => a.id),
    ["copy_path", "copy_relative_path"],
  );
  // Without workspacePath, copy_path (absolute) is disabled while copy_relative_path remains enabled.
  const noWorkspace = resolveResourceActions({ ...context, workspacePath: null });
  const copyAbs = noWorkspace.find((a) => a.id === "copy_path");
  const copyRel = noWorkspace.find((a) => a.id === "copy_relative_path");
  assert.equal(copyAbs?.enabled, false);
  assert.equal(copyAbs?.disabledReason, "无法定位该文件所在工作区");
  assert.equal(copyRel?.enabled, true);
});

test("remote and non-native contexts keep only safe actions enabled; lack of read takes precedence", () => {
  for (const platform of ["desktop", "web", "mobile", "macos"] as const) {
    for (const ref of [file, input, artifact]) {
      const ctx = { ...context, platform, ref, sameMachine: false };
      const actions = resolveResourceActions(ctx);
      assert.deepEqual(
        actions.filter((a) => a.enabled).map((a) => a.id),
        ref === file ? ["copy_path", "copy_relative_path"] : ["download"],
      );
      assert.ok(
        actions.filter((a) => a.intent).every((a) => !a.enabled && a.disabledReason === "远程环境无法在本地访达中打开"),
      );
      if (platform !== "macos") assert.deepEqual(resolveResourceActions({ ...ctx, sameMachine: true }), actions);
      for (const sameMachine of [true, false]) {
        assert.ok(
          resolveResourceActions({ ...ctx, sameMachine, scopes: ["write"] }).every(
            (a) => !a.enabled && a.disabledReason === "没有权限访问该文件",
          ),
        );
      }
    }
  }
  assert.deepEqual(ids({ ...context, capabilities: { download: false, clipboard: false }, ref: artifact }), [
    "reveal_in_finder",
    "open_local",
  ]);
});

test("an adapter can add a surface-specific definition without changing menu consumers", () => {
  const actions = resolveResourceActions(context, [
    ...registry,
    { id: "compare", label: "对比", icon: "preview", priority: 15, applies: (ctx) => ctx.surface === "changes_list" },
  ]);
  assert.deepEqual(
    actions.map((a) => a.id),
    ["reveal_in_finder", "compare", "open_local", "open_editor", "copy_path", "copy_relative_path"],
  );
  assert.ok(actions[1]?.enabled);
});

test("local draft retry drops just the failed object URL, preserving other attachments", () => {
  const failures = new Map([
    ["blob:local", "failed"],
    ["blob:other", "other"],
  ]);
  const next = clearImageFailure(failures, "blob:local");
  assert.deepEqual([...next], [["blob:other", "other"]]);
  assert.equal(failures.size, 2);
  assert.equal(clearImageFailure(next, null), next);
});

test("disconnect, environment change, revoked read and reconnect have distinct states", () => {
  for (const [connection, reason] of [
    ["offline", "未连接到后台服务"],
    ["mismatch", "执行环境不匹配"],
    ["revoked", "没有权限访问该文件"],
  ] as const) {
    assert.ok(
      resolveResourceActions({ ...context, connection, scopes: [] }).every(
        (a) => !a.enabled && a.disabledReason === reason,
      ),
    );
  }
  assert.ok(resolveResourceActions({ ...context, connection: "ready" }).every((a) => a.enabled));
});

test("structured tool paths are scoped to the selected workspace before entering the registry", () => {
  const workspace = { id: "w", environmentId: common.environmentId, path: "/work/project" };
  const absolute = workspaceTarget(workspace, "/work/project/lib/a.txt");
  assert.equal(absolute?.repoPath, "lib/a.txt");
  assert.deepEqual(absolute, workspaceTarget(workspace, "lib/a.txt"));
  for (const invalid of ["../outside", "/work/project2/x", "/work/project/../a", "~/x", "/elsewhere", ""])
    assert.equal(workspaceTarget(workspace, invalid), null);
  assert.deepEqual(ids({ ...context, surface: "tool_file" }), [
    "reveal_in_finder",
    "open_local",
    "open_editor",
    "copy_path",
    "copy_relative_path",
  ]);
});

test("forked tool rows use the copied turn's workspace and version, never the current scratch by name", () => {
  const original = { id: "old", path: "/old", version: 1, environmentId: common.environmentId };
  const fork = { ...original, id: "new", path: "/new" };
  const workspaces = new Map([
    [original.id, original],
    [fork.id, fork],
  ]);
  const turn = { workspaceId: "old", workspaceVersion: 1 };
  const source = { surface: "tool_file" as const, turn };
  assert.equal(rowTarget(workspaces, source, "same.txt")?.workspaceId, original.id);
  assert.equal(
    rowTarget(workspaces, { surface: "changes_list", workspaceId: "new" }, "same.txt")?.workspaceId,
    fork.id,
  );
  assert.equal(rowTarget(workspaces, { ...source, turn: undefined }, "same.txt"), null);
  assert.equal(rowTarget(workspaces, source, "/new/same.txt"), null);
  workspaces.set(original.id, { ...original, version: 2 });
  assert.equal(rowTarget(workspaces, source, "same.txt"), null);
  workspaces.delete(original.id);
  assert.equal(rowTarget(workspaces, source, "same.txt"), null);
});

test("confirmed failures disable every local intent until the exact resource is rechecked on that connection", () => {
  const identity = {};
  for (const reason of [
    "resource_missing",
    "resource_tampered",
    "workspace_unavailable",
    "resource_io_error",
    "remote_environment",
    "resource_revoked",
  ] as const) {
    const failed = updateLocalFailures(null, identity, file, reason);
    assert.equal(localFailure(failed, {}, file), undefined);
    assert.equal(localFailure(failed, identity, { ...file, workspaceId: "other" }), undefined);
    assert.equal(localFailure(failed, identity, { ...file, digest: "a".repeat(64) }), undefined);
    const ctx = { ...context, localFailure: localFailure(failed, identity, { ...file }) };
    assert.equal(ctx.localFailure, reason);
    assert.deepEqual(
      resolveResourceActions(ctx)
        .filter((a) => a.enabled)
        .map((a) => a.id),
      ["copy_path", "copy_relative_path"],
    );
    assert.equal(canRetryLocal(ctx), !["remote_environment", "resource_revoked"].includes(reason));
    assert.equal(canRetryLocal({ ...ctx, deleted: true }), false);
    assert.equal(canRetryLocal({ ...ctx, sameMachine: false }), false);
    assert.equal(canRetryLocal({ ...ctx, scopes: [] }), false);
    for (const connection of ["offline", "mismatch", "revoked"] as const) {
      assert.equal(canRetryLocal({ ...ctx, connection }), false);
      assert.ok(resolveResourceActions({ ...ctx, connection }).every((a) => !a.enabled));
    }
    const cleared = updateLocalFailures(failed, identity, file, null);
    assert.equal(localFailure(cleared, identity, file), undefined);
    assert.equal(localFailure(failed, identity, file), reason);
  }
});

test("live downloads require an explicit workspace preview revision and download capability", () => {
  const live = { threadId: "t", revision: "a".repeat(64) };
  assert.ok(ids({ ...context, live }).includes("download"));
  assert.ok(!ids({ ...context, live, capabilities: { clipboard: true, download: false } }).includes("download"));
  assert.ok(!ids(context).includes("download"));
});
