import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ComposerStash, ResourceRef } from "@suco/protocol";
import {
  buildStashSource,
  canPopStashAttachments,
  executePopComposerStash,
  orderedStashes,
  shouldWarnCrossWorkspaceFiles,
  stashAttachmentCounts,
  stashPreviewText,
  stashSourceLabel,
} from "./composerStash.ts";
import { withFallbackLocale } from "./i18n.ts";

const ENV_ID = "00000000-0000-4000-8000-000000000001";
const imageRef = (id: string, name: string): ResourceRef => ({
  kind: "user_input",
  environmentId: ENV_ID,
  inputId: id,
  blobDigest: "a".repeat(64),
  mediaKind: "image",
  name,
  mime: "image/png",
  size: 128,
});
const fileRef = (id: string, name: string): ResourceRef => ({
  kind: "user_input",
  environmentId: ENV_ID,
  inputId: id,
  blobDigest: "b".repeat(64),
  mediaKind: "file",
  name,
  mime: "text/plain",
  size: 64,
});
const makeStash = (id: string, createdAt: number, patch: Partial<ComposerStash> = {}): ComposerStash => ({
  id,
  doc: { source: false, json: { type: "doc", content: [{ type: "paragraph" }] } },
  text: "",
  resources: [],
  source: { kind: "home", threadId: null, projectId: null, title: "" },
  createdAt,
  ...patch,
});

describe("composerStash", () => {
  test("orderedStashes sorts newest first with deterministic id tie-breaking", () => {
    const map = new Map<string, ComposerStash>([
      ["a", makeStash("a", 100)],
      ["c", makeStash("c", 200)],
      ["b", makeStash("b", 200)],
    ]);
    assert.deepEqual(
      orderedStashes(map).map((s) => s.id),
      ["c", "b", "a"],
    );
  });

  test("stashPreviewText strips internal model/thread markers, collapses lines, and handles pure-attachment fallbacks", () => {
    assert.equal(
      stashPreviewText(
        makeStash("s1", 1, {
          text: "请 @Claude Sonnet{suco-model:claude/sonnet} 看看\n第二行 @「旧会话」[suco-thread:t9]",
        }),
      ),
      "请 @Claude Sonnet 看看 第二行 @「旧会话」",
    );

    const img1 = imageRef("00000000-0000-4000-8000-000000000011", "screen.png");
    const img2 = imageRef("00000000-0000-4000-8000-000000000012", "crop.png");
    const txt1 = fileRef("00000000-0000-4000-8000-000000000013", "log.txt");

    assert.equal(stashPreviewText(makeStash("s2", 1, { resources: [img1] })), "screen.png");

    withFallbackLocale("en", () => {
      assert.equal(stashPreviewText(makeStash("s3", 1, { resources: [img1, img2] })), "2 images");
      assert.equal(stashPreviewText(makeStash("s4", 1, { resources: [img1, txt1] })), "2 attachments");
    });
    withFallbackLocale("zh-CN", () => {
      assert.equal(stashPreviewText(makeStash("s3", 1, { resources: [img1, img2] })), "2 张图片");
      assert.equal(stashPreviewText(makeStash("s4", 1, { resources: [img1, txt1] })), "2 个附件");
    });
  });

  test("stashSourceLabel resolves live titles and falls back cleanly for deleted threads, side chats, and Home", () => {
    const threads = new Map([
      ["t1", { id: "t1", title: "新标题", parentThreadId: null }],
      ["side1", { id: "side1", title: "", parentThreadId: "t1" }],
    ]);
    const projects = new Map([["p1", { id: "p1", name: "Suco" }]]);

    withFallbackLocale("zh-CN", () => {
      assert.equal(
        stashSourceLabel({ kind: "thread", threadId: "t1", projectId: "p1", title: "旧标题" }, threads, projects),
        "新标题",
      );
      assert.equal(
        stashSourceLabel(
          { kind: "thread", threadId: "deleted", projectId: null, title: "已删会话" },
          threads,
          projects,
        ),
        "已删会话",
      );
      assert.equal(
        stashSourceLabel({ kind: "side", threadId: "side1", projectId: "p1", title: "" }, threads, projects),
        "旁聊 · 新标题",
      );
      assert.equal(
        stashSourceLabel({ kind: "home", threadId: null, projectId: "p1", title: "" }, threads, projects),
        "首页 · Suco",
      );
      assert.equal(
        stashSourceLabel({ kind: "home", threadId: null, projectId: null, title: "" }, threads, projects),
        "首页",
      );
    });
  });

  test("stashAttachmentCounts, canPopStashAttachments, and buildStashSource compute metadata accurately", () => {
    const img = imageRef("00000000-0000-4000-8000-000000000011", "a.png");
    const doc = fileRef("00000000-0000-4000-8000-000000000012", "b.txt");
    assert.deepEqual(stashAttachmentCounts([img, doc]), { total: 2, images: 1, files: 1 });
    assert.equal(canPopStashAttachments(8, 2), true);
    assert.equal(canPopStashAttachments(8, 3), false);

    assert.deepEqual(
      buildStashSource({
        thread: { id: "s1", origin: "side", title: "", projectId: "p1", parentThreadId: "t1" },
        ownerThread: { title: "Main Session" },
        workspaceKey: "thread:s1:w1:p1",
      }),
      {
        kind: "side",
        threadId: "s1",
        projectId: "p1",
        title: "Main Session",
        workspaceKey: "thread:s1:w1:p1",
      },
    );
  });

  test("executePopComposerStash applies before deleting, preserves content on delete failure, and blocks overflow/failures without deleting", async () => {
    const img1 = imageRef("00000000-0000-4000-8000-000000000011", "a.png");
    const img2 = imageRef("00000000-0000-4000-8000-000000000012", "b.png");
    const stash = makeStash("s-pop", 10, { text: "from stash", resources: [img1, img2] });

    // 1. Capacity exceeded: neither apply nor delete runs, and no attachments are partially added.
    {
      const inFlight = new Set<string>();
      const composerAttachments: ResourceRef[] = Array.from({ length: 9 }, (_, i) =>
        fileRef(`00000000-0000-4000-8000-00000000010${i}`, `f${i}.txt`),
      );
      let applied = false;
      let deleted = false;
      const res = await executePopComposerStash(stash, {
        inFlight,
        currentAttachmentCount: () => composerAttachments.length,
        applyToActiveComposer: () => {
          applied = true;
          composerAttachments.push(...stash.resources);
          return true;
        },
        deleteStash: async () => {
          deleted = true;
        },
      });
      assert.deepEqual(res, { status: "capacity_exceeded" });
      assert.equal(applied, false);
      assert.equal(deleted, false);
      assert.equal(composerAttachments.length, 9);
    }

    // 2. Apply returns false (e.g. disposed/missing active editor) or throws: delete is NOT called.
    {
      const inFlight = new Set<string>();
      let deleteCalls = 0;
      const missingTarget = await executePopComposerStash(stash, {
        inFlight,
        currentAttachmentCount: () => 0,
        applyToActiveComposer: () => false,
        deleteStash: async () => {
          deleteCalls++;
        },
      });
      assert.deepEqual(missingTarget, { status: "apply_failed" });
      assert.equal(deleteCalls, 0);

      const boom = new Error("editor rejected content");
      const threw = await executePopComposerStash(stash, {
        inFlight,
        currentAttachmentCount: () => 0,
        applyToActiveComposer: () => {
          throw boom;
        },
        deleteStash: async () => {
          deleteCalls++;
        },
      });
      assert.equal(threw.status, "apply_failed");
      assert.equal(threw.status === "apply_failed" && threw.error, boom);
      assert.equal(deleteCalls, 0);
    }

    // 3. Apply succeeds -> delete runs strictly AFTER apply; concurrent duplicate click returns busy.
    {
      const inFlight = new Set<string>();
      const log: string[] = [];
      let releaseDelete!: () => void;
      const deleteBarrier = new Promise<void>((resolve) => {
        releaseDelete = resolve;
      });
      const first = executePopComposerStash(stash, {
        inFlight,
        currentAttachmentCount: () => 0,
        applyToActiveComposer: () => {
          log.push("apply");
          return true;
        },
        deleteStash: async (id) => {
          log.push(`delete:${id}`);
          await deleteBarrier;
        },
      });
      const duplicate = await executePopComposerStash(stash, {
        inFlight,
        currentAttachmentCount: () => 0,
        applyToActiveComposer: () => {
          log.push("duplicate-apply");
          return true;
        },
        deleteStash: async () => {
          log.push("duplicate-delete");
        },
      });
      assert.deepEqual(duplicate, { status: "busy" });
      releaseDelete();
      assert.deepEqual(await first, { status: "popped" });
      assert.deepEqual(log, ["apply", "delete:s-pop"]);
    }

    // 4. Delete times out / fails after apply: appended input stays intact (not rolled back or duplicated).
    {
      const inFlight = new Set<string>();
      const appended: string[] = ["existing"];
      const timeoutErr = new Error("request timed out");
      const res = await executePopComposerStash(stash, {
        inFlight,
        currentAttachmentCount: () => 0,
        applyToActiveComposer: (s) => {
          appended.push(s.text);
          return true;
        },
        deleteStash: async () => {
          throw timeoutErr;
        },
      });
      assert.equal(res.status, "applied_delete_failed");
      assert.equal(res.status === "applied_delete_failed" && res.error, timeoutErr);
      assert.deepEqual(appended, ["existing", "from stash"]);
      assert.equal(inFlight.size, 0);
    }
  });

  test("shouldWarnCrossWorkspaceFiles warns only when @file tags cross projects or distinct workspaces", () => {
    const plainDoc = {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "plain text" }] }],
    };
    const fileDoc = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "tag", attrs: { kind: "file", text: "@src/app.ts", label: "app.ts", detail: "src/app.ts" } },
          ],
        },
      ],
    };
    const lookup = {
      threads: new Map([
        ["t1", { workspaceId: "ws-main" }],
        ["t2", { workspaceId: "ws-main" }],
        ["t-wt", { workspaceId: "ws-worktree" }],
        ["s1", { workspaceId: "ws-scratch-1" }],
        ["s2", { workspaceId: "ws-scratch-2" }],
      ]),
      projects: new Map([["p1", { defaultWorkspaceId: "ws-main" }]]),
    };
    const fromT1 = {
      kind: "thread" as const,
      threadId: "t1",
      projectId: "p1",
      title: "T1",
      workspaceKey: "thread:t1:ws-main:p1",
    };

    // Plain text never warns, even across projects.
    assert.equal(
      shouldWarnCrossWorkspaceFiles(fromT1, { projectId: "p2", workspaceId: "ws-p2" }, plainDoc, lookup),
      false,
    );
    // Same workspace, different session (or Home default for same project) does NOT warn.
    assert.equal(
      shouldWarnCrossWorkspaceFiles(fromT1, { projectId: "p1", workspaceId: "ws-main" }, fileDoc, lookup),
      false,
    );
    assert.equal(
      shouldWarnCrossWorkspaceFiles(
        { kind: "home", threadId: null, projectId: "p1", title: "P1", workspaceKey: "home:d1:p1:" },
        { projectId: "p1", workspaceId: "ws-main" },
        fileDoc,
        lookup,
      ),
      false,
    );
    // Different project or project -> no-project warns.
    assert.equal(
      shouldWarnCrossWorkspaceFiles(fromT1, { projectId: "p2", workspaceId: "ws-p2" }, fileDoc, lookup),
      true,
    );
    assert.equal(
      shouldWarnCrossWorkspaceFiles(fromT1, { projectId: null, workspaceId: "ws-scratch-1" }, fileDoc, lookup),
      true,
    );
    // Same project, explicitly different workspace (worktree vs main checkout) warns.
    assert.equal(
      shouldWarnCrossWorkspaceFiles(fromT1, { projectId: "p1", workspaceId: "ws-worktree" }, fileDoc, lookup),
      true,
    );
    // Two distinct no-project scratch workspaces warn.
    assert.equal(
      shouldWarnCrossWorkspaceFiles(
        { kind: "thread", threadId: "s1", projectId: null, title: "S1", workspaceKey: "thread:s1:ws-scratch-1:" },
        { projectId: null, workspaceId: "ws-scratch-2" },
        fileDoc,
        lookup,
      ),
      true,
    );
    // Deleted source thread still resolves its workspaceId from workspaceKey accurately.
    assert.equal(
      shouldWarnCrossWorkspaceFiles(
        {
          kind: "thread",
          threadId: "deleted",
          projectId: "p1",
          title: "Old",
          workspaceKey: "thread:deleted:ws-main:p1",
        },
        { projectId: "p1", workspaceId: "ws-main" },
        fileDoc,
        lookup,
      ),
      false,
    );
    assert.equal(
      shouldWarnCrossWorkspaceFiles(
        { kind: "thread", threadId: "deleted", projectId: "p1", title: "Old", workspaceKey: "thread:deleted:ws-wt:p1" },
        { projectId: "p1", workspaceId: "ws-main" },
        fileDoc,
        lookup,
      ),
      true,
    );
  });
});
