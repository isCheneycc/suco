import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFileTreeMenu, buildInlineFileMenu, resolveAssetFileSource } from "./fileContextMenu.ts";

test("buildInlineFileMenu orders Finder first for resolved workspace files and preserves :line", () => {
  const items = buildInlineFileMenu({
    rawPath: "App.tsx",
    line: 42,
    folder: "/Users/alice/work/suco",
    sameMachine: true,
    isMac: true,
    state: {
      kind: "resolved",
      repoPath: "apps/client/App.tsx",
      absolutePath: "/Users/alice/work/suco/apps/client/App.tsx",
    },
  });
  assert.deepEqual(
    items.map((item) => ({ id: item.id, disabled: item.disabled, action: item.action })),
    [
      {
        id: "reveal_in_finder",
        disabled: false,
        action: {
          kind: "reveal_workspace",
          repoPath: "apps/client/App.tsx",
          absolutePath: "/Users/alice/work/suco/apps/client/App.tsx",
        },
      },
      {
        id: "open_editor",
        disabled: false,
        action: {
          kind: "open_workspace_editor",
          repoPath: "apps/client/App.tsx",
          absolutePath: "/Users/alice/work/suco/apps/client/App.tsx",
          line: 42,
        },
      },
      {
        id: "copy_path",
        disabled: false,
        action: { kind: "copy_path", text: "/Users/alice/work/suco/apps/client/App.tsx:42", relative: false },
      },
      {
        id: "copy_relative_path",
        disabled: false,
        action: { kind: "copy_path", text: "apps/client/App.tsx:42", relative: true },
      },
    ],
  );
});

test("buildInlineFileMenu supports Finder reveal, editor open, absolute path, and relative path for outside_workspace files", () => {
  const items = buildInlineFileMenu({
    rawPath: "~/.gemini/config/skills.json",
    folder: "/Users/alice/Documents/ai/suco",
    sameMachine: true,
    isMac: true,
    state: {
      kind: "outside_workspace",
      absolutePath: "/Users/alice/.gemini/config/skills.json",
    },
  });
  assert.deepEqual(
    items.map((item) => ({ id: item.id, disabled: item.disabled, action: item.action })),
    [
      {
        id: "reveal_in_finder",
        disabled: false,
        action: { kind: "reveal_path", absolutePath: "/Users/alice/.gemini/config/skills.json" },
      },
      {
        id: "open_editor",
        disabled: false,
        action: { kind: "open_editor", absolutePath: "/Users/alice/.gemini/config/skills.json", line: undefined },
      },
      {
        id: "copy_path",
        disabled: false,
        action: { kind: "copy_path", text: "/Users/alice/.gemini/config/skills.json", relative: false },
      },
      {
        id: "copy_relative_path",
        disabled: false,
        action: { kind: "copy_path", text: "../../../.gemini/config/skills.json", relative: true },
      },
    ],
  );
});

test("buildInlineFileMenu disables local reveal/open on missing files while keeping raw path copy enabled", () => {
  const items = buildInlineFileMenu({
    rawPath: "SKILL.md",
    folder: "/Users/alice/Documents/ai/suco",
    sameMachine: true,
    isMac: true,
    state: { kind: "missing" },
  });
  assert.deepEqual(
    items.map((item) => ({ id: item.id, disabled: item.disabled, action: item.action })),
    [
      { id: "reveal_in_finder", disabled: true, action: null },
      { id: "open_editor", disabled: true, action: null },
      { id: "copy_path", disabled: false, action: { kind: "copy_path", text: "SKILL.md", relative: false } },
      { id: "copy_relative_path", disabled: false, action: { kind: "copy_path", text: "SKILL.md", relative: true } },
    ],
  );
});

test("buildInlineFileMenu disables local actions on remote or non-macOS while keeping copy actions enabled", () => {
  const remote = buildInlineFileMenu({
    rawPath: "App.tsx",
    folder: "/Users/alice/work/suco",
    sameMachine: false,
    isMac: true,
    state: {
      kind: "resolved",
      repoPath: "apps/client/App.tsx",
      absolutePath: "/Users/alice/work/suco/apps/client/App.tsx",
    },
  });
  assert.equal(remote[0]!.disabled, true);
  assert.equal(remote[1]!.disabled, true);
  assert.equal(remote[2]!.disabled, false);
  assert.equal(remote[3]!.disabled, false);

  const nonMac = buildInlineFileMenu({
    rawPath: "App.tsx",
    folder: "/home/alice/suco",
    sameMachine: true,
    isMac: false,
    state: {
      kind: "outside_workspace",
      absolutePath: "/home/alice/notes.md",
    },
  });
  assert.equal(nonMac[0]!.id, "reveal_in_finder");
  assert.equal(nonMac[0]!.disabled, true);
  assert.equal(nonMac[1]!.id, "open_editor");
  assert.equal(nonMac[1]!.disabled, false);
});

test("buildInlineFileMenu handles fallback without threadId and RPC error without blocking path copy", () => {
  const fallback = buildInlineFileMenu({
    rawPath: "~/Desktop/notes.md",
    line: 8,
    folder: "/Users/alice/work/suco",
    sameMachine: true,
    isMac: true,
    state: { kind: "fallback" },
  });
  assert.deepEqual(
    fallback.map((item) => ({ id: item.id, disabled: item.disabled, action: item.action })),
    [
      {
        id: "reveal_in_finder",
        disabled: false,
        action: { kind: "reveal_path", absolutePath: "/Users/alice/Desktop/notes.md" },
      },
      {
        id: "open_editor",
        disabled: false,
        action: { kind: "open_editor", absolutePath: "/Users/alice/Desktop/notes.md", line: 8 },
      },
      {
        id: "copy_path",
        disabled: false,
        action: { kind: "copy_path", text: "/Users/alice/Desktop/notes.md:8", relative: false },
      },
      {
        id: "copy_relative_path",
        disabled: false,
        action: { kind: "copy_path", text: "../../Desktop/notes.md:8", relative: true },
      },
    ],
  );

  const err = buildInlineFileMenu({
    rawPath: "skills-hub/manifest.yaml",
    folder: "/Users/alice/work/suco",
    sameMachine: true,
    isMac: true,
    state: { kind: "error", message: "offline" },
  });
  assert.deepEqual(err[0]!.action, { kind: "report_error", message: "offline" });
  assert.deepEqual(err[2]!.action, { kind: "copy_path", text: "skills-hub/manifest.yaml", relative: false });
  assert.deepEqual(err[3]!.action, { kind: "copy_path", text: "skills-hub/manifest.yaml", relative: true });

  const errHome = buildInlineFileMenu({
    rawPath: "~/.gemini/config/skills.json",
    folder: "/Users/alice/work/suco",
    sameMachine: true,
    isMac: true,
    state: { kind: "error", message: "offline" },
  });
  assert.deepEqual(errHome[3]!.action, {
    kind: "copy_path",
    text: "../../.gemini/config/skills.json",
    relative: true,
  });
});

test("buildFileTreeMenu adds Finder reveal and editor open for regular files, and Finder reveal for directories/symlinks", () => {
  const regular = buildFileTreeMenu({
    kind: "file",
    symlink: false,
    repoPath: "apps/client/App.tsx",
    workspacePath: "/Users/alice/work/suco",
    sameMachine: true,
    isMac: true,
  });
  assert.deepEqual(
    regular.map((item) => ({ id: item.id, disabled: item.disabled, action: item.action })),
    [
      {
        id: "reveal_in_finder",
        disabled: false,
        action: {
          kind: "reveal_workspace",
          repoPath: "apps/client/App.tsx",
          absolutePath: "/Users/alice/work/suco/apps/client/App.tsx",
        },
      },
      {
        id: "open_editor",
        disabled: false,
        action: {
          kind: "open_workspace_editor",
          repoPath: "apps/client/App.tsx",
          absolutePath: "/Users/alice/work/suco/apps/client/App.tsx",
        },
      },
      {
        id: "copy_path",
        disabled: false,
        action: { kind: "copy_path", text: "/Users/alice/work/suco/apps/client/App.tsx", relative: false },
      },
      {
        id: "copy_relative_path",
        disabled: false,
        action: { kind: "copy_path", text: "apps/client/App.tsx", relative: true },
      },
    ],
  );

  const dir = buildFileTreeMenu({
    kind: "directory",
    symlink: false,
    repoPath: "apps/client",
    workspacePath: "/Users/alice/work/suco",
    sameMachine: true,
    isMac: true,
  });
  assert.deepEqual(
    dir.map((item) => ({ id: item.id, disabled: item.disabled, action: item.action })),
    [
      {
        id: "reveal_in_finder",
        disabled: false,
        action: { kind: "reveal_path", absolutePath: "/Users/alice/work/suco/apps/client" },
      },
      {
        id: "copy_path",
        disabled: false,
        action: { kind: "copy_path", text: "/Users/alice/work/suco/apps/client", relative: false },
      },
      {
        id: "copy_relative_path",
        disabled: false,
        action: { kind: "copy_path", text: "apps/client", relative: true },
      },
    ],
  );

  const symlinkFile = buildFileTreeMenu({
    kind: "file",
    symlink: true,
    repoPath: "link.md",
    workspacePath: "/Users/alice/work/suco",
    sameMachine: true,
    isMac: true,
  });
  assert.deepEqual(
    symlinkFile.map((item) => item.id),
    ["reveal_in_finder", "copy_path", "copy_relative_path"],
  );
  assert.deepEqual(symlinkFile[0]!.action, { kind: "reveal_path", absolutePath: "/Users/alice/work/suco/link.md" });
});

test("resolveAssetFileSource keeps delegation previewThreadId separate from file resolution source and honors recordedOnly", () => {
  // Normal message: threadId is both preview owner and resolution source.
  assert.deepEqual(resolveAssetFileSource({ threadId: "main-1" }), {
    previewThreadId: "main-1",
    resolveThreadId: "main-1",
  });

  // Active child delegation summary: preview opens in requester, resolution stays bound to child sourceThreadId.
  assert.deepEqual(
    resolveAssetFileSource({
      sourceThreadId: "child-1",
      threadId: "child-1",
      previewThreadId: "parent-1",
      recordedOnly: false,
    }),
    {
      previewThreadId: "parent-1",
      resolveThreadId: "child-1",
    },
  );

  // Removed isolated worktree summary (recordedOnly): must never redirect into requester thread.
  assert.deepEqual(
    resolveAssetFileSource({
      sourceThreadId: undefined,
      threadId: "parent-1",
      previewThreadId: "parent-1",
      recordedOnly: true,
    }),
    {
      previewThreadId: "parent-1",
      resolveThreadId: undefined,
    },
  );

  // Deleted child thread without sourceThreadId: must never guess requester thread as file source.
  assert.deepEqual(
    resolveAssetFileSource({
      sourceThreadId: undefined,
      threadId: "parent-1",
      previewThreadId: "parent-1",
      recordedOnly: false,
    }),
    {
      previewThreadId: "parent-1",
      resolveThreadId: undefined,
    },
  );
});

test("buildInlineFileMenu uses open_system for outside_workspace and fallback raster images without line, denies remote open_system, and keeps open_editor for svg/line/non-images", () => {
  const outsideImg = buildInlineFileMenu({
    rawPath: "/Users/alice/verify-evidence/01-html-v3.png",
    folder: "/Users/alice/Documents/ai/suco",
    sameMachine: true,
    isMac: true,
    state: {
      kind: "outside_workspace",
      absolutePath: "/Users/alice/verify-evidence/01-html-v3.png",
    },
  });
  assert.equal(outsideImg[1]!.id, "open_system");
  assert.equal(outsideImg[1]!.disabled, false);
  assert.deepEqual(outsideImg[1]!.action, {
    kind: "open_system",
    absolutePath: "/Users/alice/verify-evidence/01-html-v3.png",
  });

  const remoteImg = buildInlineFileMenu({
    rawPath: "/Users/alice/verify-evidence/01-html-v3.png",
    folder: "/Users/alice/Documents/ai/suco",
    sameMachine: false,
    isMac: true,
    state: {
      kind: "outside_workspace",
      absolutePath: "/Users/alice/verify-evidence/01-html-v3.png",
    },
  });
  assert.equal(remoteImg[1]!.id, "open_system");
  assert.equal(remoteImg[1]!.disabled, true);
  assert.equal(remoteImg[1]!.action, null);

  const fallbackHeic = buildInlineFileMenu({
    rawPath: "~/Desktop/photo.HEIC",
    folder: "/Users/alice/work/suco",
    sameMachine: true,
    isMac: true,
    state: { kind: "fallback" },
  });
  assert.equal(fallbackHeic[1]!.id, "open_system");
  assert.deepEqual(fallbackHeic[1]!.action, { kind: "open_system", absolutePath: "/Users/alice/Desktop/photo.HEIC" });

  // `.svg`, `:line`, and executable `.command` files stay on `open_editor` (never routed to `open_system`).
  for (const input of [
    { path: "/Users/alice/verify-evidence/logo.svg" },
    { path: "/Users/alice/verify-evidence/01.png", line: 5 },
    { path: "/Users/alice/evil.command" },
  ]) {
    const items = buildInlineFileMenu({
      rawPath: input.path,
      line: input.line,
      folder: "/Users/alice/work/suco",
      sameMachine: true,
      isMac: true,
      state: { kind: "outside_workspace", absolutePath: input.path },
    });
    assert.equal(items[1]!.id, "open_editor", input.path);
  }
});

test("buildInlineFileMenu computes accurate macOS /private/var relative paths for outside_workspace files", () => {
  const items = buildInlineFileMenu({
    rawPath: "/Users/alice/skills.json",
    folder: "/private/var/folders/ws",
    sameMachine: true,
    isMac: true,
    state: { kind: "outside_workspace", absolutePath: "/Users/alice/skills.json" },
  });
  assert.deepEqual(items[3]!.action, {
    kind: "copy_path",
    text: "../../../../Users/alice/skills.json",
    relative: true,
  });
});
