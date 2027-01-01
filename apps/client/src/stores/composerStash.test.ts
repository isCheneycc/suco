import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ComposerStash, ResourceRef } from "@suco/protocol";
import { executePopComposerStash, shouldWarnCrossWorkspaceFiles } from "./composerStash.ts";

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
