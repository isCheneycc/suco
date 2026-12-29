import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { formatAssetUri, type Command, type ModelSelection } from "@suco/protocol";
import { finishClear } from "../api/rpc.ts";
import { resolveWorkspaceFile } from "../files/resolveFile.ts";
import { ProviderRegistry } from "../harnesses/registry.ts";
import { startHost } from "../host.ts";
import { deletionDigest, deletionTargets } from "../orchestration/decider.ts";
import { Orchestrator } from "../orchestration/orchestrator.ts";
import {
  ARTIFACT_MAX_FILES,
  INLINE_ARTIFACT_MAX_BYTES,
  MAX_DIR_SCAN_ENTRIES,
  MAX_SINGLE_DIR_ENTRIES,
} from "../resources/artifactImport.ts";
import { ResourceIntegrityError } from "../resources/files.ts";
import { recordPendingResourceRemovals } from "../resources/sweep.ts";
import { recordAssets, summaryWithAssetUris } from "../sessions/recordAssets.ts";
import { openDatabase } from "../storage/db.ts";
import { makeTempDir } from "../temp.ts";
import { SucoTools, ToolError } from "./tools.ts";

const MODEL: ModelSelection = { provider: "claude", model: "test", effort: null, speed: null, ultracode: false };
// Valid 1x1 PNG bytes.
const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

function createFixture(t: test.TestContext, options: { draftsInsideWorkspace?: boolean } = {}) {
  const root = makeTempDir("suco-artifact-tools-");
  const workspaceDir = join(root, "workspace");
  const scratchRoot = join(root, "scratch");
  const resourcesRoot = join(root, "resources");
  const draftsRoot = options.draftsInsideWorkspace ? join(workspaceDir, ".suco-dev", "drafts") : join(root, "drafts");
  mkdirSync(workspaceDir, { recursive: true });
  const db = openDatabase(":memory:", scratchRoot);
  const orchestrator = new Orchestrator(db, { scratchRoot, resourcesRoot, draftsRoot });
  const providers = new ProviderRegistry([], { log: () => {} });
  const tools = new SucoTools({ orchestrator, providers, log: () => {} });
  t.after(() => {
    orchestrator.resources.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  const dispatch = (command: Command) => orchestrator.dispatch({ commandId: `cmd-${randomUUID()}`, command });
  dispatch({ type: "project.create", projectId: "proj-1", name: "Demo", path: workspaceDir });
  dispatch({
    type: "thread.create",
    threadId: "t1",
    projectId: "proj-1",
    title: "Main",
    model: MODEL,
    permissionMode: "auto",
  });
  dispatch({
    type: "thread.create",
    threadId: "t2",
    projectId: "proj-1",
    title: "Other",
    model: MODEL,
    permissionMode: "auto",
  });

  return { root, workspaceDir, scratchRoot, resourcesRoot, draftsRoot, db, orchestrator, tools, dispatch };
}

describe("Suco MCP artifact tools & session drafts", () => {
  test("publish_artifact supports inline content, SVG MIME normalization, multi-file bundles, and idempotency before disk I/O (S2)", async (t) => {
    const f = createFixture(t);

    // Inline HTML
    const html = (await f.tools.call("t1", "publish_artifact", {
      title: "Model Motion Preview",
      entryPath: "preview.html",
      content: "<!doctype html><h1>Motion</h1>",
      clientRequestId: "req-html-1",
    })) as { artifactId: string; revisionId: string; kind: string; uri: string; entryPath: string; mime: string };
    assert.equal(html.kind, "html");
    assert.equal(html.entryPath, "preview.html");
    assert.equal(html.mime, "text/html");
    assert.equal(html.uri, `suco://artifact/${html.artifactId}/${html.revisionId}`);

    // Idempotent retry returns the exact same revision and leaves no staging residue.
    const retry = (await f.tools.call("t1", "publish_artifact", {
      title: "Model Motion Preview",
      entryPath: "preview.html",
      content: "<!doctype html><h1>Motion</h1>",
      clientRequestId: "req-html-1",
    })) as { artifactId: string; revisionId: string };
    assert.equal(retry.artifactId, html.artifactId);
    assert.equal(retry.revisionId, html.revisionId);
    assert.equal(f.orchestrator.resources.list("t1").length, 1);
    assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM artifact_uploads").get()?.n, 0);
    const stagingDir = join(f.resourcesRoot, "staging");
    assert.equal(existsSync(stagingDir) ? readdirSync(stagingDir).length : 0, 0);

    // Different payload reusing the same clientRequestId is rejected.
    await assert.rejects(
      f.tools.call("t1", "publish_artifact", {
        title: "Model Motion Preview",
        entryPath: "preview.html",
        content: "<!doctype html><h1>Changed</h1>",
        clientRequestId: "req-html-1",
      }),
      (e: unknown) => e instanceof ToolError && /command_conflict/.test(e.message),
    );

    // S2: File-sourced publish_artifact with clientRequestId replays from receipt even after source file is deleted or mutated.
    const draftDir = f.orchestrator.drafts.ensureDir("t1");
    const transientPath = join(draftDir, "transient.html");
    writeFileSync(transientPath, "<h1>first</h1>");
    const fromFile = (await f.tools.call("t1", "publish_artifact", {
      path: transientPath,
      clientRequestId: "req-file-1",
    })) as { artifactId: string; revisionId: string };
    rmSync(transientPath);
    const replayedAfterDelete = (await f.tools.call("t1", "publish_artifact", {
      path: transientPath,
      clientRequestId: "req-file-1",
    })) as { artifactId: string; revisionId: string };
    assert.equal(replayedAfterDelete.artifactId, fromFile.artifactId);
    assert.equal(replayedAfterDelete.revisionId, fromFile.revisionId);

    // Inline SVG stores as application/xml (not image/svg+xml) so assets.resolve + content never fail raster checks.
    const svg = (await f.tools.call("t1", "publish_artifact", {
      title: "diagram.svg",
      content: '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
    })) as { kind: string; mime: string; uri: string };
    assert.equal(svg.kind, "file");
    assert.equal(svg.mime, "application/xml");
    const resolvedSvg = f.orchestrator.resources.assets.resolve(svg.uri, { threadId: "t1" });
    assert.equal(resolvedSvg.kind, "resolved");

    // Inline multi-file HTML bundle auto-picks index.html.
    const bundle = (await f.tools.call("t1", "publish_artifact", {
      title: "Interactive Prototype",
      files: [
        { path: "styles.css", content: "body{margin:0}" },
        { path: "index.html", content: "<link rel=stylesheet href=styles.css><h1>App</h1>" },
      ],
    })) as { kind: string; entryPath: string; files: { path: string; uri: string }[] };
    assert.equal(bundle.kind, "html");
    assert.equal(bundle.entryPath, "index.html");
    assert.equal(bundle.files.length, 2);
  });

  test("M1: workspace containing .suco-dev/drafts cannot leak another thread's drafts via path, dir, assets, or files.resolve", async (t) => {
    // Dynamically created draftsRoot inside workspace (does not exist yet when WorkspaceFileAccess is constructed).
    const f = createFixture(t, { draftsInsideWorkspace: true });
    assert.equal(existsSync(f.draftsRoot), false);

    const dirA = f.orchestrator.drafts.ensureDir("t1");
    const dirB = f.orchestrator.drafts.ensureDir("t2");
    writeFileSync(join(dirA, "mine.html"), "<h1>A</h1>");
    const secretHtml = join(dirB, "private.html");
    const secretPng = join(dirB, "private.png");
    writeFileSync(secretHtml, "<h1>Secret B</h1>");
    writeFileSync(secretPng, PNG);

    const relBHtml = secretHtml.slice(f.workspaceDir.length + 1);
    const relBPng = secretPng.slice(f.workspaceDir.length + 1);
    const relAHtml = join(dirA, "mine.html").slice(f.workspaceDir.length + 1);

    // 1. Thread A cannot publish Thread B's draft via relative workspace path, absolute path, or parent dir recursion.
    await assert.rejects(f.tools.call("t1", "publish_artifact", { path: relBHtml }), ToolError);
    await assert.rejects(f.tools.call("t1", "publish_artifact", { path: secretHtml }), ToolError);
    await assert.rejects(f.tools.call("t1", "publish_artifact", { dir: ".suco-dev" }), ToolError);
    await assert.rejects(f.tools.call("t1", "publish_artifact", { dir: ".suco-dev/drafts" }), ToolError);

    // 2. Thread A can still publish its OWN draft via its dedicated draft path, but NOT via ordinary WorkspaceFileAccess.
    const ownPub = (await f.tools.call("t1", "publish_artifact", { path: join(dirA, "mine.html") })) as {
      entryPath: string;
    };
    assert.equal(ownPub.entryPath, "mine.html");

    const bound = f.orchestrator.resources.workspaceFiles.bind(
      f.orchestrator.readModel.requireWorkspace(f.orchestrator.readModel.thread("t1")!.workspaceId),
    );
    assert.equal(bound.resolveRegular(relBHtml), null);
    assert.equal(bound.resolveRegular(relAHtml), null);

    // 3. assets.resolve (including recordAssets image pinning) refuses relative Markdown links into .suco-dev/drafts.
    f.dispatch({ type: "thread.sendMessage", threadId: "t1", messageId: "m1", text: "hi" });
    const turn = f.orchestrator.readModel.activeTurn("t1")!;
    const rec = recordAssets(f.orchestrator.resources.assets, "t1", turn.id, `![leak](${relBPng}) [leak](${relBHtml})`);
    assert.equal(rec.resources, undefined);

    // 4. files.resolve blocks draftsRoot on direct paths and rejects bare filenames.
    for (const rawPath of [relBHtml, secretHtml, "private.html"]) {
      const res = resolveWorkspaceFile({
        bound,
        rawPath,
        allowOutsideWorkspace: true,
        resourcesRoot: f.resourcesRoot,
        protectedRoots: [f.draftsRoot],
      });
      assert.deepEqual(res, { status: "missing" });
    }
  });

  test("publish_artifact imports files/dirs safely and enforces scan, file count, symlink, hardlink, and size bounds (S4)", async (t) => {
    const f = createFixture(t);
    const draftDir = f.orchestrator.drafts.ensureDir("t1");
    const otherDraftDir = f.orchestrator.drafts.ensureDir("t2");

    // Binary PNG in draft dir
    const pngPath = join(draftDir, "chart.png");
    writeFileSync(pngPath, PNG);
    const publishedPng = (await f.tools.call("t1", "publish_artifact", { path: pngPath })) as {
      kind: string;
      mime: string;
      entryPath: string;
    };
    assert.equal(publishedPng.kind, "image");
    assert.equal(publishedPng.mime, "image/png");
    assert.equal(publishedPng.entryPath, "chart.png");

    // Multi-file bundle in draft dir (skips .DS_Store)
    const demoDir = join(draftDir, "demo");
    mkdirSync(demoDir, { recursive: true });
    writeFileSync(join(demoDir, "index.html"), "<h1>Draft Bundle</h1>");
    writeFileSync(join(demoDir, "app.js"), "console.log('hi')");
    writeFileSync(join(demoDir, ".DS_Store"), "ignore");
    const fromDraftDir = (await f.tools.call("t1", "publish_artifact", { dir: "demo" })) as {
      kind: string;
      entryPath: string;
      files: { path: string }[];
    };
    assert.equal(fromDraftDir.kind, "html");
    assert.equal(fromDraftDir.entryPath, "index.html");
    assert.deepEqual(
      fromDraftDir.files.map((x) => x.path),
      ["app.js", "index.html"],
    );

    // Workspace subdirectory import works, but workspace root itself is refused.
    const wsSub = join(f.workspaceDir, "preview-out");
    mkdirSync(wsSub, { recursive: true });
    writeFileSync(join(wsSub, "index.html"), "<h1>Workspace Bundle</h1>");
    const fromWsSub = (await f.tools.call("t1", "publish_artifact", { dir: "preview-out" })) as {
      kind: string;
      entryPath: string;
    };
    assert.equal(fromWsSub.kind, "html");
    assert.equal(fromWsSub.entryPath, "index.html");

    await assert.rejects(
      f.tools.call("t1", "publish_artifact", { dir: f.workspaceDir }),
      (e: unknown) => e instanceof ToolError && /entire workspace root/.test(e.message),
    );

    // Relative path ambiguity when the same file exists in BOTH draft dir and workspace.
    writeFileSync(join(draftDir, "dup.html"), "<p>draft</p>");
    writeFileSync(join(f.workspaceDir, "dup.html"), "<p>workspace</p>");
    await assert.rejects(
      f.tools.call("t1", "publish_artifact", { path: "dup.html" }),
      (e: unknown) => e instanceof ToolError && /both the session draft folder and the workspace/.test(e.message),
    );

    // Outside file, other thread's draft, symlink, hardlink, oversized inline content, fake image.
    const outside = join(f.root, "outside.txt");
    writeFileSync(outside, "secret");
    await assert.rejects(
      f.tools.call("t1", "publish_artifact", { path: outside }),
      (e: unknown) => e instanceof ToolError && /not found inside/.test(e.message),
    );
    const otherFile = join(otherDraftDir, "other.html");
    writeFileSync(otherFile, "<p>other</p>");
    await assert.rejects(
      f.tools.call("t1", "publish_artifact", { path: otherFile }),
      (e: unknown) => e instanceof ToolError && /outside this conversation's draft folder/.test(e.message),
    );
    const sym = join(draftDir, "sym.txt");
    symlinkSync(outside, sym);
    await assert.rejects(
      f.tools.call("t1", "publish_artifact", { path: sym }),
      (e: unknown) => e instanceof ToolError && /symlinks/.test(e.message),
    );
    const hard = join(draftDir, "hard.txt");
    linkSync(outside, hard);
    await assert.rejects(
      f.tools.call("t1", "publish_artifact", { path: hard }),
      (e: unknown) => e instanceof ToolError && /regular, non-hardlinked/.test(e.message),
    );
    await assert.rejects(
      f.tools.call("t1", "publish_artifact", { content: "x".repeat(INLINE_ARTIFACT_MAX_BYTES + 1) }),
      (e: unknown) => e instanceof ToolError && /write large files/.test(e.message),
    );
    await assert.rejects(
      f.tools.call("t1", "publish_artifact", { kind: "image", content: "not a png" }),
      (e: unknown) => e instanceof ToolError && /PNG, JPEG, GIF, or WebP/.test(e.message),
    );

    // S4: Wide single directory (> MAX_SINGLE_DIR_ENTRIES = 1024) rejected before sorting.
    const wideDir = join(draftDir, "wide");
    mkdirSync(wideDir, { recursive: true });
    for (let i = 0; i <= MAX_SINGLE_DIR_ENTRIES; i++) {
      mkdirSync(join(wideDir, `d${String(i).padStart(4, "0")}`));
    }
    await assert.rejects(
      f.tools.call("t1", "publish_artifact", { dir: wideDir }),
      (e: unknown) => e instanceof ToolError && /maximum entries per folder/.test(e.message),
    );

    // S4: Total tree scan cap (> MAX_DIR_SCAN_ENTRIES = 2048 empty dirs across nested buckets).
    const hugeTree = join(draftDir, "huge-tree");
    mkdirSync(hugeTree, { recursive: true });
    for (let b = 0; b < 5; b++) {
      const bucket = join(hugeTree, `b${b}`);
      mkdirSync(bucket, { recursive: true });
      for (let i = 0; i < 420; i++) mkdirSync(join(bucket, `e${i}`));
    }
    writeFileSync(join(hugeTree, "index.html"), "<h1>1 file</h1>");
    assert.ok(5 * 420 > MAX_DIR_SCAN_ENTRIES);
    await assert.rejects(
      f.tools.call("t1", "publish_artifact", { dir: hugeTree }),
      (e: unknown) => e instanceof ToolError && /maximum scanned entries/.test(e.message),
    );

    // S4: File count cap (> ARTIFACT_MAX_FILES = 256).
    const tooManyFiles = join(draftDir, "too-many");
    mkdirSync(tooManyFiles, { recursive: true });
    for (let i = 0; i <= ARTIFACT_MAX_FILES; i++) {
      writeFileSync(join(tooManyFiles, `f${i}.txt`), "x");
    }
    await assert.rejects(
      f.tools.call("t1", "publish_artifact", { dir: tooManyFiles, entryPath: "f0.txt" }),
      (e: unknown) => e instanceof ToolError && /maximum file count/.test(e.message),
    );
  });

  test("S1 + M3 + S2 + S5: pin-scoped fork isolation, unique extractToDraft, revise replay after delete, and paginated listing", async (t) => {
    const f = createFixture(t);
    const thread = f.orchestrator.readModel.thread("t1")!;
    const instructions = f.tools.instructions(thread);
    assert.ok(instructions.includes(f.orchestrator.drafts.dirFor("t1")));
    assert.ok(instructions.includes("publish_artifact"));
    assert.ok(instructions.includes("revise_artifact"));

    f.dispatch({ type: "thread.sendMessage", threadId: "t1", messageId: "m1", text: "Make a prototype" });
    const turn = f.orchestrator.readModel.activeTurn("t1")!;

    const v1 = (await f.tools.call("t1", "publish_artifact", {
      title: "Prototype",
      files: [
        { path: "index.html", content: "<h1>v1</h1>" },
        { path: "app.js", content: "window.v=1;" },
      ],
    })) as { artifactId: string; revisionId: string; uri: string };

    // Record V1 on turn 1, complete turn, and create an independent fork inheriting ONLY V1.
    f.dispatch({
      type: "item.record",
      threadId: "t1",
      turnId: turn.id,
      itemId: "a1",
      content: {
        kind: "assistant_message",
        text: `See [Prototype](${v1.uri})`,
        ...recordAssets(f.orchestrator.resources.assets, "t1", turn.id, `See [Prototype](${v1.uri})`),
      },
    });
    f.dispatch({ type: "turn.markStarted", threadId: "t1", turnId: turn.id, nativeTurnId: "nt-1", conversation: null });
    f.dispatch({
      type: "turn.markCompleted",
      threadId: "t1",
      turnId: turn.id,
      status: "completed",
      error: null,
      usage: null,
    });
    f.dispatch({
      type: "thread.fork",
      threadId: "t1-fork",
      sourceThreadId: "t1",
      throughTurnId: turn.id,
      title: "Fork",
      asChild: false,
      conversations: [],
    });

    // Extract V1 twice in t1: M3 creates unique folders so edits in extract1 are never overwritten.
    const extract1 = (await f.tools.call("t1", "read_artifact", {
      artifactId: v1.artifactId,
      extractToDraft: true,
    })) as { extractedDir: string; extractedEntryPath: string };
    writeFileSync(join(extract1.extractedDir, "index.html"), "<h1>v2 secret after fork</h1>");
    const extract2 = (await f.tools.call("t1", "read_artifact", {
      artifactId: v1.artifactId,
      extractToDraft: true,
    })) as { extractedDir: string };
    assert.notEqual(extract2.extractedDir, extract1.extractedDir);
    assert.equal(readFileSync(join(extract1.extractedDir, "index.html"), "utf8"), "<h1>v2 secret after fork</h1>");

    // Start turn 2 in t1 and publish V2 from extract1, then delete extract1 and replay revise_artifact (S2).
    f.dispatch({ type: "thread.sendMessage", threadId: "t1", messageId: "m2", text: "revise" });
    const v2 = (await f.tools.call("t1", "revise_artifact", {
      artifactId: v1.artifactId,
      dir: extract1.extractedDir,
      clientRequestId: "rev-2",
    })) as { artifactId: string; revisionId: string; parentRevisionId: string; uri: string };
    assert.equal(v2.parentRevisionId, v1.revisionId);
    rmSync(extract1.extractedDir, { recursive: true, force: true });

    // Advance to V3, then replay rev-2 with deleted source dir: must return V2 cleanly without disk I/O or CAS failure!
    const v3 = (await f.tools.call("t1", "revise_artifact", {
      artifactId: v1.artifactId,
      content: "<h1>v3</h1>",
    })) as { revisionId: string; uri: string };
    const v2Replay = (await f.tools.call("t1", "revise_artifact", {
      artifactId: v1.artifactId,
      dir: extract1.extractedDir,
      clientRequestId: "rev-2",
    })) as { revisionId: string };
    assert.equal(v2Replay.revisionId, v2.revisionId);

    // Stale expectedHeadRevisionId fails with revision_conflict.
    await assert.rejects(
      f.tools.call("t1", "revise_artifact", {
        artifactId: v1.artifactId,
        expectedHeadRevisionId: v1.revisionId,
        content: "<h1>stale</h1>",
      }),
      (e: unknown) => e instanceof ToolError && /revision_conflict/.test(e.message),
    );

    // S1: Independent fork sees ONLY its pinned V1 in list, default read, and extractToDraft — never V2/V3!
    const forkList = (await f.tools.call("t1-fork", "read_artifact", {})) as {
      artifacts: { artifactId: string; headRevisionId: string; uri: string; canRevise: boolean }[];
    };
    assert.equal(forkList.artifacts.length, 1);
    assert.equal(forkList.artifacts[0]!.headRevisionId, v1.revisionId);
    assert.equal(forkList.artifacts[0]!.uri, v1.uri);
    assert.equal(forkList.artifacts[0]!.canRevise, false);

    const forkRead = (await f.tools.call("t1-fork", "read_artifact", {
      artifactId: v1.artifactId,
      extractToDraft: true,
    })) as { revisionId: string; headRevisionId: string; content: string; extractedDir: string; canRevise: boolean };
    assert.equal(forkRead.revisionId, v1.revisionId);
    assert.equal(forkRead.headRevisionId, v1.revisionId);
    assert.equal(forkRead.content, "<h1>v1</h1>");
    assert.equal(forkRead.canRevise, false);
    assert.equal(readFileSync(join(forkRead.extractedDir, "index.html"), "utf8"), "<h1>v1</h1>");

    // Independent fork is refused access to post-fork revisions V2 and V3.
    await assert.rejects(
      f.tools.call("t1-fork", "read_artifact", { artifactId: v1.artifactId, revisionId: v2.revisionId }),
      (e: unknown) => e instanceof ToolError && /not accessible/.test(e.message),
    );
    await assert.rejects(
      f.tools.call("t1-fork", "read_artifact", { artifactId: v1.artifactId, revisionId: v3.revisionId }),
      (e: unknown) => e instanceof ToolError && /not accessible/.test(e.message),
    );

    // turn_assets reflects the latest revision (V3) published in turn 2.
    const assets = (await f.tools.call("t1", "turn_assets", {})) as { deliverables: { uri: string }[] };
    assert.ok(assets.deliverables.some((d) => d.uri === v3.uri));

    // S5: Paginated listing returns stable pages with accurate hasMore and rejects limit/offset with artifactId.
    for (let i = 1; i <= 4; i++) {
      await f.tools.call("t1", "publish_artifact", { title: `Extra-${i}`, content: `body-${i}` });
    }
    const p1 = (await f.tools.call("t1", "read_artifact", { limit: 2, offset: 0 })) as {
      artifacts: { artifactId: string }[];
      hasMore: boolean;
    };
    const p2 = (await f.tools.call("t1", "read_artifact", { limit: 2, offset: 2 })) as {
      artifacts: { artifactId: string }[];
      hasMore: boolean;
    };
    const p3 = (await f.tools.call("t1", "read_artifact", { limit: 2, offset: 4 })) as {
      artifacts: { artifactId: string }[];
      hasMore: boolean;
    };
    assert.equal(p1.artifacts.length, 2);
    assert.equal(p1.hasMore, true);
    assert.equal(p2.artifacts.length, 2);
    assert.equal(p2.hasMore, true);
    assert.equal(p3.artifacts.length, 1);
    assert.equal(p3.hasMore, false);
    const uniqueIds = new Set([...p1.artifacts, ...p2.artifacts, ...p3.artifacts].map((a) => a.artifactId));
    assert.equal(uniqueIds.size, 5);
    await assert.rejects(
      f.tools.call("t1", "read_artifact", { artifactId: v1.artifactId, limit: 2 }),
      (e: unknown) => e instanceof ToolError && /only valid when listing/.test(e.message),
    );

    // Unrelated thread t2 cannot read or revise; archived thread refuses publish/revise/extract.
    await assert.rejects(
      f.tools.call("t2", "read_artifact", { artifactId: v1.artifactId }),
      (e: unknown) => e instanceof ToolError && /not accessible/.test(e.message),
    );
    f.dispatch({ type: "thread.archive", threadId: "t1", includeChildren: false });
    await assert.rejects(
      f.tools.call("t1", "publish_artifact", { content: "x" }),
      (e: unknown) => e instanceof ToolError && /archived/.test(e.message),
    );
    await assert.rejects(
      f.tools.call("t1", "read_artifact", { artifactId: v1.artifactId, extractToDraft: true }),
      (e: unknown) => e instanceof ToolError && /archived/.test(e.message),
    );
  });

  test("S3: discardArtifactUploads checks actor ownership and records recoverable pending_resource_removals", (t) => {
    const f = createFixture(t);
    const uploadA = f.orchestrator.resources.stageArtifact(Buffer.from("actor-a"), "agent:t1");
    const uploadB = f.orchestrator.resources.stageArtifact(Buffer.from("actor-b"), "agent:t2");
    const pathA = join(f.resourcesRoot, "staging", uploadA.uploadId);
    const pathB = join(f.resourcesRoot, "staging", uploadB.uploadId);

    // Wrong actor cannot delete uploadB's DB row or staging file.
    f.orchestrator.resources.discardArtifactUploads([uploadB], "agent:t1");
    assert.equal(existsSync(pathB), true);
    assert.ok(f.db.prepare("SELECT 1 FROM artifact_uploads WHERE id=?").get(uploadB.uploadId));

    // Correct actor deletes both DB row and staging file.
    f.orchestrator.resources.discardArtifactUploads([uploadA], "agent:t1");
    assert.equal(existsSync(pathA), false);
    assert.equal(f.db.prepare("SELECT 1 FROM artifact_uploads WHERE id=?").get(uploadA.uploadId), undefined);

    // Simulate SIGKILL after DB transaction committed (row deleted + pending removal recorded) before disk unlink:
    // resources.sweep() recovers and deletes the stranded staging file.
    f.db.prepare("DELETE FROM artifact_uploads WHERE id=?").run(uploadB.uploadId);
    recordPendingResourceRemovals(f.db, { staging: [uploadB.uploadId] });
    assert.equal(existsSync(pathB), true);
    const swept = f.orchestrator.resources.sweep();
    assert.equal(existsSync(pathB), false);
    assert.ok(swept.removed.includes(`staging/${uploadB.uploadId}`));
  });

  test("recordAssets auto-ingests links to this thread's draft files and refuses cross-thread/outside paths", async (t) => {
    const f = createFixture(t);
    f.dispatch({ type: "thread.sendMessage", threadId: "t1", messageId: "m1", text: "draft" });
    const turn = f.orchestrator.readModel.activeTurn("t1")!;

    const draftDir1 = f.orchestrator.drafts.ensureDir("t1");
    const draftDir2 = f.orchestrator.drafts.ensureDir("t2");
    const htmlPath = join(draftDir1, "fallback.html");
    const otherPath = join(draftDir2, "other.html");
    const outsidePath = join(f.root, "stray.html");
    writeFileSync(htmlPath, "<!doctype html><p>auto</p>");
    writeFileSync(otherPath, "<p>other</p>");
    writeFileSync(outsidePath, "<p>outside</p>");

    assert.deepEqual(f.orchestrator.resources.assets.resolve(htmlPath, { threadId: "t1", turnId: turn.id }), {
      kind: "error",
      reason: "outside_scope",
    });

    const text = `Mine: [fallback.html](${htmlPath})\nOther: [other.html](${otherPath})\nOutside: [stray.html](${outsidePath})`;
    const recorded = recordAssets(f.orchestrator.resources.assets, "t1", turn.id, text);
    assert.equal(recorded.resources?.length, 1);
    const ref = recorded.resources![0]!;
    assert.equal(ref.kind, "artifact_revision");
    assert.equal(ref.artifactKind, "html");
    assert.deepEqual(recorded.assetTargets, [htmlPath]);

    const recordedAgain = recordAssets(f.orchestrator.resources.assets, "t1", turn.id, text);
    assert.equal(recordedAgain.resources?.[0]?.kind, "artifact_revision");
    if (recordedAgain.resources?.[0]?.kind === "artifact_revision") {
      assert.equal(recordedAgain.resources[0].artifactId, ref.artifactId);
    }
    assert.equal(f.orchestrator.resources.list("t1").length, 1);

    const summary = summaryWithAssetUris({ text, ...recorded });
    assert.ok(summary.includes(formatAssetUri(ref)));
    assert.ok(!summary.includes(htmlPath));
  });

  test("Host lifecycle: thread deletion, fork + delegation-summary pin retention, recoverable clearNonLive (M5), and startup guards (M2, S6)", async (t) => {
    const root = makeTempDir("suco-host-drafts-lifecycle-");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const dbPath = join(root, "state.sqlite");
    const host = await startHost({ databasePath: dbPath, secret: "secret", log: () => {} });
    let closed = false;
    t.after(async () => {
      if (!closed) await host.close();
    });

    // This fixture drives the turn lifecycle itself. A real session worker would race those commands
    // and fail the turn for the unregistered test provider before the artifact could be recorded.
    await host.sessions.stop();
    const dispatch = (command: Command) => host.orchestrator.dispatch({ commandId: `cmd-${randomUUID()}`, command });
    dispatch({
      type: "thread.create",
      threadId: "owner",
      projectId: null,
      title: "Owner",
      model: MODEL,
      permissionMode: "auto",
    });
    dispatch({
      type: "thread.create",
      threadId: "archived-thread",
      projectId: null,
      title: "Archived",
      model: MODEL,
      permissionMode: "auto",
    });
    dispatch({ type: "thread.archive", threadId: "archived-thread", includeChildren: false });

    const tools = new SucoTools({ orchestrator: host.orchestrator, providers: host.providers, log: () => {} });
    const ownerDraftDir = host.orchestrator.drafts.ensureDir("owner");
    writeFileSync(join(ownerDraftDir, "temp.html"), "<p>temp</p>");
    const archivedDraftDir = host.orchestrator.drafts.ensureDir("archived-thread");
    writeFileSync(join(archivedDraftDir, "keep.html"), "<p>archived</p>");

    dispatch({ type: "thread.sendMessage", threadId: "owner", messageId: "m1", text: "go" });
    const turn = host.orchestrator.readModel.activeTurn("owner")!;
    const orphanArt = (await tools.call("owner", "publish_artifact", {
      title: "OnlyOwner",
      content: "<h1>orphan</h1>",
    })) as { artifactId: string; revisionId: string };
    const sharedArt = (await tools.call("owner", "publish_artifact", {
      title: "SharedWithFork",
      content: "<h1>shared</h1>",
    })) as { artifactId: string; revisionId: string; uri: string };

    dispatch({
      type: "item.record",
      threadId: "owner",
      turnId: turn.id,
      itemId: "a1",
      content: {
        kind: "assistant_message",
        text: `[Shared](${sharedArt.uri})`,
        ...recordAssets(host.resources.assets, "owner", turn.id, `[Shared](${sharedArt.uri})`),
      },
    });
    dispatch({
      type: "turn.markStarted",
      threadId: "owner",
      turnId: turn.id,
      nativeTurnId: "nt-owner",
      conversation: null,
    });
    dispatch({
      type: "turn.markCompleted",
      threadId: "owner",
      turnId: turn.id,
      status: "completed",
      error: null,
      usage: null,
    });
    dispatch({
      type: "thread.fork",
      threadId: "forked",
      sourceThreadId: "owner",
      throughTurnId: turn.id,
      title: "Forked",
      asChild: false,
      conversations: [],
    });

    // Also test parent delegation task summary pin: create parent + delegated child, child publishes artifact,
    // task completes pinning deliverable on parent's tasks.resources, then delete child and verify parent keeps it!
    dispatch({
      type: "thread.create",
      threadId: "parent",
      projectId: null,
      title: "Parent",
      model: MODEL,
      permissionMode: "auto",
    });
    dispatch({
      type: "task.delegate",
      taskId: "task-del-1",
      threadId: "parent",
      childThreadId: "child-del-1",
      title: "Make artifact",
      task: "produce preview",
      summary: null,
      contextMode: "task_only",
      target: MODEL,
      permissionMode: "auto",
      projectId: null,
      writeScope: null,
      needsApproval: false,
    });
    const childDraftDir = host.orchestrator.drafts.ensureDir("child-del-1");
    writeFileSync(join(childDraftDir, "scratch.html"), "<p>child</p>");
    const childTurn = host.orchestrator.readModel.activeTurn("child-del-1")!;
    const childArt = (await tools.call("child-del-1", "publish_artifact", {
      title: "DelegatedDeliverable",
      content: "<h1>from child</h1>",
    })) as { artifactId: string; revisionId: string; uri: string };
    const childRecorded = recordAssets(host.resources.assets, "child-del-1", childTurn.id, `[Out](${childArt.uri})`);
    dispatch({
      type: "item.record",
      threadId: "child-del-1",
      turnId: childTurn.id,
      itemId: "child-a1",
      content: { kind: "assistant_message", text: `[Out](${childArt.uri})`, ...childRecorded },
    });
    dispatch({
      type: "turn.markStarted",
      threadId: "child-del-1",
      turnId: childTurn.id,
      nativeTurnId: "nt-child",
      conversation: null,
    });
    dispatch({
      type: "turn.markCompleted",
      threadId: "child-del-1",
      turnId: childTurn.id,
      status: "completed",
      error: null,
      usage: null,
    });

    const completedTask = host.orchestrator.readModel.task("task-del-1");
    assert.equal(completedTask?.status, "completed");
    assert.ok(
      completedTask.resources?.some(
        (ref) => ref.kind === "artifact_revision" && ref.artifactId === childArt.artifactId,
      ),
    );

    // Delete owner thread AND child-del-1 thread.
    const deleteThread = (threadId: string) => {
      const targets = deletionTargets(host.orchestrator.readModel, { type: "thread.delete", threadId });
      dispatch({
        type: "thread.delete",
        threadId,
        confirmed: { digest: deletionDigest(targets), restartInterrupting: 0 },
      });
    };
    deleteThread("owner");
    deleteThread("child-del-1");

    // 1. Draft dirs of deleted threads are removed synchronously; archived draft dir stays.
    assert.equal(existsSync(ownerDraftDir), false);
    assert.equal(existsSync(childDraftDir), false);
    assert.equal(existsSync(archivedDraftDir), true);

    // 2. Coalesced sweep cleans orphanArt, preserves sharedArt (fork pin) AND childArt (parent task summary pin).
    const waitDeleted = async (artifactId: string) => {
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        if (!host.db.prepare("SELECT 1 FROM artifacts WHERE id=?").get(artifactId)) return;
        await new Promise((r) => setTimeout(r, 25));
      }
    };
    await waitDeleted(orphanArt.artifactId);
    assert.equal(host.db.prepare("SELECT 1 FROM artifacts WHERE id=?").get(orphanArt.artifactId), undefined);
    assert.equal(existsSync(join(root, "resources", "artifacts", orphanArt.artifactId, orphanArt.revisionId)), false);
    assert.ok(host.db.prepare("SELECT 1 FROM artifacts WHERE id=?").get(sharedArt.artifactId));
    assert.ok(host.db.prepare("SELECT 1 FROM artifacts WHERE id=?").get(childArt.artifactId));

    // Forked thread can STILL read sharedArt even though owner thread was deleted (S1)!
    const afterOwnerDeleteForkRead = (await tools.call("forked", "read_artifact", {
      artifactId: sharedArt.artifactId,
    })) as { content: string };
    assert.equal(afterOwnerDeleteForkRead.content, "<h1>shared</h1>");

    // Parent thread can STILL read childArt via its task pin even though child-del-1 was deleted!
    const parentRead = (await tools.call("parent", "read_artifact", { artifactId: childArt.artifactId })) as {
      content: string;
    };
    assert.equal(parentRead.content, "<h1>from child</h1>");

    // Finish the automatic notification turn on the parent before deleting that thread.
    const wake = host.orchestrator.readModel.activeTurn("parent");
    assert.ok(wake);
    dispatch({
      type: "turn.markCompleted",
      threadId: "parent",
      turnId: wake.id,
      status: "completed",
      error: null,
      usage: null,
    });

    // Deleting parent releases the last pin on childArt -> coalesced sweep removes childArt from DB & disk!
    deleteThread("parent");
    await waitDeleted(childArt.artifactId);
    assert.equal(host.db.prepare("SELECT 1 FROM artifacts WHERE id=?").get(childArt.artifactId), undefined);
    assert.equal(existsSync(join(root, "resources", "artifacts", childArt.artifactId, childArt.revisionId)), false);

    // 3. Startup orphan draft sweep removes stray valid draft keys while keeping archived thread drafts.
    const envId = host.environmentId;
    const strayDraft = join(root, "drafts", envId, "deadbeef".repeat(4));
    mkdirSync(strayDraft, { recursive: true });
    writeFileSync(join(strayDraft, "old.html"), "old");
    await host.close();
    closed = true;

    const reopened = await startHost({ databasePath: dbPath, secret: "secret", log: () => {} });
    closed = false;
    t.after(async () => {
      if (!closed) await reopened.close();
    });
    assert.equal(existsSync(strayDraft), false);
    assert.equal(existsSync(archivedDraftDir), true);

    // 4. M5: data.clear commits, cleanup is delayed, user creates new live + new archived threads with drafts,
    //    then finishClear runs: old drafts go away while BOTH new threads' drafts are preserved!
    reopened.orchestrator.dispatchAll(
      [
        {
          commandId: `clear-${randomUUID()}`,
          command: {
            type: "data.clear",
            environmentId: reopened.environmentId,
            expectedScope: reopened.orchestrator.clearScope(),
          },
        },
      ],
      () => {
        reopened.orchestrator.events.setMeta("clear_resource_removals", randomUUID());
      },
    );
    // Before finishClear runs, create new threads after clear committed.
    reopened.orchestrator.dispatch({
      commandId: `cmd-${randomUUID()}`,
      command: {
        type: "thread.create",
        threadId: "post-clear-live",
        projectId: null,
        title: "Post Clear Live",
        model: MODEL,
        permissionMode: "auto",
      },
    });
    reopened.orchestrator.dispatch({
      commandId: `cmd-${randomUUID()}`,
      command: {
        type: "thread.create",
        threadId: "post-clear-archived",
        projectId: null,
        title: "Post Clear Archived",
        model: MODEL,
        permissionMode: "auto",
      },
    });
    reopened.orchestrator.dispatch({
      commandId: `cmd-${randomUUID()}`,
      command: { type: "thread.archive", threadId: "post-clear-archived", includeChildren: false },
    });
    const postLiveDraft = reopened.orchestrator.drafts.ensureDir("post-clear-live");
    const postArchivedDraft = reopened.orchestrator.drafts.ensureDir("post-clear-archived");
    writeFileSync(join(postLiveDraft, "keep.html"), "live");
    writeFileSync(join(postArchivedDraft, "keep.html"), "archived");

    await finishClear(reopened.orchestrator, reopened.resources);
    assert.equal(existsSync(archivedDraftDir), false, "pre-clear thread draft was removed");
    assert.equal(existsSync(postLiveDraft), true, "post-clear live thread draft was preserved");
    assert.equal(existsSync(postArchivedDraft), true, "post-clear archived thread draft was preserved");

    // 5. Foreign environment directory in drafts/ aborts startup.
    await reopened.close();
    closed = true;
    mkdirSync(join(root, "drafts", "99999999-9999-4999-8999-999999999999"), { recursive: true });
    await assert.rejects(
      startHost({ databasePath: dbPath, secret: "secret", log: () => {} }),
      /environment conflict in drafts/,
    );

    // 6. M2: draftsRoot overlapping resourcesRoot/blobs aborts BEFORE opening DB or deleting existing blobs.
    const overlapRoot = makeTempDir("suco-host-drafts-overlap-");
    t.after(() => rmSync(overlapRoot, { recursive: true, force: true }));
    const overlapDb = join(overlapRoot, "state.sqlite");
    const overlapResources = join(overlapRoot, "resources");
    const blobFile = join(overlapResources, "blobs", envId, "f".repeat(64));
    mkdirSync(join(overlapResources, "blobs", envId), { recursive: true });
    writeFileSync(blobFile, "precious-blob");
    await assert.rejects(
      startHost({
        databasePath: overlapDb,
        resourcesRoot: overlapResources,
        draftsRoot: join(overlapResources, "blobs"),
        secret: "secret",
        log: () => {},
      }),
      ResourceIntegrityError,
    );
    assert.equal(existsSync(overlapDb), false, "overlapping roots reject before creating DB");
    assert.equal(readFileSync(blobFile, "utf8"), "precious-blob");

    // 7. S6: Missing DB with pre-populated CUSTOM draftsRoot aborts BEFORE creating DB and leaves drafts untouched.
    const customRoot = makeTempDir("suco-host-drafts-custom-");
    t.after(() => rmSync(customRoot, { recursive: true, force: true }));
    const customDb = join(customRoot, "state.sqlite");
    const customDrafts = join(customRoot, "external-drafts");
    const existingDraftFile = join(customDrafts, envId, "abc", "x.html");
    mkdirSync(join(customDrafts, envId, "abc"), { recursive: true });
    writeFileSync(existingDraftFile, "keep-me");
    await assert.rejects(
      startHost({ databasePath: customDb, draftsRoot: customDrafts, secret: "secret", log: () => {} }),
      /existing draft data remains/,
    );
    assert.equal(existsSync(customDb), false, "missing DB guard aborts before creating DB");
    assert.equal(readFileSync(existingDraftFile, "utf8"), "keep-me");
  });

  test("read_artifact list omits tool captures while explicit read returns role=capture and revise_artifact rejects captures", async (t) => {
    const f = createFixture(t);
    f.dispatch({ type: "thread.sendMessage", threadId: "t1", messageId: "m-cap", text: "capture check" });
    const turn = f.orchestrator.readModel.activeTurn("t1")!;
    const published = (await f.tools.call("t1", "publish_artifact", {
      title: "Report",
      entryPath: "report.md",
      content: "# Report",
    })) as { artifactId: string; uri: string };
    const capture = f.orchestrator.resources.saveImageSync({ threadId: "t1", turnId: turn.id }, "image-1", PNG)!;
    const deliverableToolImage = f.orchestrator.resources.saveImageSync(
      { threadId: "t1", turnId: turn.id },
      "art-1",
      PNG,
      "deliverable",
    )!;

    const listed = (await f.tools.call("t1", "read_artifact", {})) as {
      artifacts: { artifactId: string; role: string; canRevise: boolean }[];
    };
    assert.deepEqual(
      listed.artifacts
        .map((a) => ({ id: a.artifactId, role: a.role, canRevise: a.canRevise }))
        .toSorted((a, b) => a.id.localeCompare(b.id)),
      [
        { id: published.artifactId, role: "deliverable", canRevise: true },
        { id: deliverableToolImage.artifactId, role: "deliverable", canRevise: true },
      ].toSorted((a, b) => a.id.localeCompare(b.id)),
    );

    const detail = (await f.tools.call("t1", "read_artifact", { artifactId: capture.artifactId })) as {
      role: string;
      canRevise: boolean;
      isImage: boolean;
    };
    assert.equal(detail.role, "capture");
    assert.equal(detail.canRevise, false);
    assert.equal(detail.isImage, true);

    await assert.rejects(
      f.tools.call("t1", "revise_artifact", { artifactId: capture.artifactId, content: "nope" }),
      /tool capture and cannot be revised/,
    );
  });
});
