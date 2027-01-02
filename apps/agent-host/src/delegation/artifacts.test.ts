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
import {
  Artifact,
  formatAssetUri,
  parseAssetLocator,
  type ArtifactRef,
  type Command,
  type ModelSelection,
} from "@suco/protocol";
import { finishClear } from "../api/rpc.ts";
import { resolveWorkspaceFile } from "../files/resolveFile.ts";
import { ProviderRegistry } from "../harnesses/registry.ts";
import { startHost } from "../host.ts";
import { deletionDigest, deletionTargets } from "../orchestration/decider.ts";
import { sideVersion } from "../orchestration/sideDecider.ts";
import { Orchestrator } from "../orchestration/orchestrator.ts";
import {
  ARTIFACT_MAX_FILES,
  INLINE_ARTIFACT_MAX_BYTES,
  MAX_DIR_SCAN_ENTRIES,
  MAX_SINGLE_DIR_ENTRIES,
  prepareArtifactPayload,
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

  const startTurn = (threadId: string, text = "go") => {
    dispatch({ type: "thread.sendMessage", threadId, messageId: `m-${randomUUID()}`, text });
    const turn = orchestrator.readModel.activeTurn(threadId)!;
    dispatch({
      type: "turn.markStarted",
      threadId,
      turnId: turn.id,
      nativeTurnId: `nt-${randomUUID()}`,
      conversation: null,
    });
    return turn;
  };
  const completeTurn = (threadId: string, turnId: string) => {
    dispatch({
      type: "turn.markCompleted",
      threadId,
      turnId,
      status: "completed",
      error: null,
      usage: null,
    });
  };
  const resolveRef = (handle: string, threadId = "t1"): ArtifactRef => {
    const resolved = orchestrator.resources.assets.resolve(handle, { threadId });
    assert.equal(resolved.kind, "resolved");
    assert.equal(resolved.ref.kind, "artifact_revision");
    return resolved.ref;
  };

  return {
    root,
    workspaceDir,
    scratchRoot,
    resourcesRoot,
    draftsRoot,
    db,
    orchestrator,
    tools,
    dispatch,
    startTurn,
    completeTurn,
    resolveRef,
  };
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

describe("Suco MCP artifact tools & session drafts", () => {
  test("publish_artifact supports inline content, SVG MIME normalization, multi-file bundles, and idempotency before disk I/O (S2)", async (t) => {
    const f = createFixture(t);
    f.startTurn("t1", "create previews");

    // Inline HTML
    const html = (await f.tools.call("t1", "publish_artifact", {
      title: "Model Motion Preview",
      entryPath: "preview.html",
      content: "<!doctype html><h1>Motion</h1>",
      clientRequestId: "req-html-1",
    })) as { ref: string; delivered: boolean; kind: string; entryPath: string; mime: string };
    assert.equal(html.kind, "html");
    assert.equal(html.entryPath, "preview.html");
    assert.equal(html.mime, "text/html");
    assert.equal(html.delivered, true);
    assert.match(html.ref, /^suco:\/\/ref\/\d+-\d$/);
    assert.doesNotMatch(JSON.stringify(html), UUID_RE);

    // Idempotent retry returns the exact same handle and leaves no staging residue.
    const retry = (await f.tools.call("t1", "publish_artifact", {
      title: "Model Motion Preview",
      entryPath: "preview.html",
      content: "<!doctype html><h1>Motion</h1>",
      clientRequestId: "req-html-1",
    })) as { ref: string; delivered: boolean };
    assert.equal(retry.ref, html.ref);
    assert.equal(retry.delivered, true);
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
    })) as { ref: string };
    rmSync(transientPath);
    const replayedAfterDelete = (await f.tools.call("t1", "publish_artifact", {
      path: transientPath,
      clientRequestId: "req-file-1",
    })) as { ref: string };
    assert.equal(replayedAfterDelete.ref, fromFile.ref);

    // Inline SVG stores as application/xml (not image/svg+xml) so assets.resolve + content never fail raster checks.
    const svg = (await f.tools.call("t1", "publish_artifact", {
      title: "diagram.svg",
      content: '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
    })) as { kind: string; mime: string; ref: string };
    assert.equal(svg.kind, "file");
    assert.equal(svg.mime, "application/xml");
    const resolvedSvg = f.orchestrator.resources.assets.resolve(svg.ref, { threadId: "t1" });
    assert.equal(resolvedSvg.kind, "resolved");

    // Inline multi-file HTML bundle auto-picks index.html.
    const bundle = (await f.tools.call("t1", "publish_artifact", {
      title: "Interactive Prototype",
      files: [
        { path: "styles.css", content: "body{margin:0}" },
        { path: "index.html", content: "<link rel=stylesheet href=styles.css><h1>App</h1>" },
      ],
    })) as { ref: string; kind: string; entryPath: string; files: { path: string; ref: string }[] };
    assert.equal(bundle.kind, "html");
    assert.equal(bundle.entryPath, "index.html");
    assert.equal(bundle.files.length, 2);
    assert.ok(bundle.files.every((entry) => entry.ref.startsWith(`${bundle.ref}/`)));
    assert.doesNotMatch(JSON.stringify(bundle), UUID_RE);
  });

  test("M1: workspace containing .suco-dev/drafts cannot leak another thread's drafts via path, dir, assets, or files.resolve", async (t) => {
    // Dynamically created draftsRoot inside workspace (does not exist yet when WorkspaceFileAccess is constructed).
    const f = createFixture(t, { draftsInsideWorkspace: true });
    assert.equal(existsSync(f.draftsRoot), false);
    const turn = f.startTurn("t1", "hi");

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
    f.startTurn("t1", "import files");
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

  test("S1 + M3 + S2 + S5: pin-scoped fork isolation, unique extractToDraft, revise CAS & replay after delete, and paginated listing", async (t) => {
    const f = createFixture(t);
    const thread = f.orchestrator.readModel.thread("t1")!;
    const instructions = f.tools.instructions(thread);
    assert.ok(instructions.includes(f.orchestrator.drafts.dirFor("t1")));
    assert.ok(instructions.includes("publish_artifact"));
    assert.ok(instructions.includes("revise_artifact"));

    const turn = f.startTurn("t1", "Make a prototype");

    const v1 = (await f.tools.call("t1", "publish_artifact", {
      title: "Prototype",
      files: [
        { path: "index.html", content: "<h1>v1</h1>" },
        { path: "app.js", content: "window.v=1;" },
      ],
    })) as { ref: string; delivered: boolean };
    const v1Ref = f.resolveRef(v1.ref);

    // Complete turn 1 (without pasting the handle in assistant prose: artifact_delivery already pins V1 on the turn!),
    // and create an independent fork inheriting ONLY V1.
    f.completeTurn("t1", turn.id);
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
      ref: v1.ref,
      extractToDraft: true,
    })) as { extractedDir: string; extractedEntryPath: string; ref: string; headRef: string };
    const { extractedDir: _ed, extractedEntryPath: _eep, ...extractMeta } = extract1;
    assert.doesNotMatch(JSON.stringify(extractMeta), UUID_RE);
    assert.match(extract1.extractedDir, /artifact-ref-\d+/);
    assert.equal(extract1.extractedDir.includes(v1Ref.artifactId), false);
    assert.equal(extract1.extractedDir.includes(v1Ref.revisionId), false);
    writeFileSync(join(extract1.extractedDir, "index.html"), "<h1>v2 secret after fork</h1>");
    const extract2 = (await f.tools.call("t1", "read_artifact", {
      ref: v1.ref,
      extractToDraft: true,
    })) as { extractedDir: string };
    assert.notEqual(extract2.extractedDir, extract1.extractedDir);
    assert.equal(readFileSync(join(extract1.extractedDir, "index.html"), "utf8"), "<h1>v2 secret after fork</h1>");

    // Start turn 2 in t1 and publish V2 via base CAS handle from extract1, then delete extract1 and replay revise_artifact (S2).
    f.startTurn("t1", "revise");
    const v2 = (await f.tools.call("t1", "revise_artifact", {
      base: v1.ref,
      dir: extract1.extractedDir,
      clientRequestId: "rev-2",
    })) as { ref: string; previousRef: string; delivered: boolean };
    assert.equal(v2.previousRef, v1.ref);
    assert.equal(v2.delivered, true);
    assert.doesNotMatch(JSON.stringify(v2), UUID_RE);
    rmSync(extract1.extractedDir, { recursive: true, force: true });

    // Advance to V3, then replay rev-2 with deleted source dir: must return V2 cleanly without disk I/O or CAS failure!
    const v3 = (await f.tools.call("t1", "revise_artifact", {
      base: v2.ref,
      content: "<h1>v3</h1>",
    })) as { ref: string; previousRef: string };
    assert.equal(v3.previousRef, v2.ref);
    const v2Replay = (await f.tools.call("t1", "revise_artifact", {
      base: v1.ref,
      dir: extract1.extractedDir,
      clientRequestId: "rev-2",
    })) as { ref: string };
    assert.equal(v2Replay.ref, v2.ref);

    // Stale base handle fails with revision_conflict (without leaking raw UUIDs).
    await assert.rejects(
      f.tools.call("t1", "revise_artifact", {
        base: v1.ref,
        content: "<h1>stale</h1>",
      }),
      (e: unknown) =>
        e instanceof ToolError &&
        /revision_conflict/.test(e.message) &&
        e.message.includes(v3.ref) &&
        !UUID_RE.test(e.message),
    );
    // Legacy artifactId without expectedHeadRevisionId is rejected (no silent overwrite).
    await assert.rejects(
      f.tools.call("t1", "revise_artifact", {
        artifactId: v1Ref.artifactId,
        content: "<h1>no cas</h1>",
      }),
      (e: unknown) => e instanceof ToolError && /expectedHeadRevisionId is required/.test(e.message),
    );

    // S1: Independent fork sees ONLY its pinned V1 in list, default read, and extractToDraft — never V2/V3!
    const forkList = (await f.tools.call("t1-fork", "read_artifact", {})) as {
      artifacts: { ref: string; headRef: string; canRevise: boolean }[];
    };
    assert.equal(forkList.artifacts.length, 1);
    assert.equal(forkList.artifacts[0]!.ref, v1.ref);
    assert.equal(forkList.artifacts[0]!.headRef, v1.ref);
    assert.equal(forkList.artifacts[0]!.canRevise, false);
    assert.doesNotMatch(JSON.stringify(forkList.artifacts), UUID_RE);

    const forkRead = (await f.tools.call("t1-fork", "read_artifact", {
      ref: v1.ref,
      extractToDraft: true,
    })) as { ref: string; headRef: string; content: string; extractedDir: string; canRevise: boolean };
    assert.equal(forkRead.ref, v1.ref);
    assert.equal(forkRead.headRef, v1.ref);
    assert.equal(forkRead.content, "<h1>v1</h1>");
    assert.equal(forkRead.canRevise, false);
    assert.equal(readFileSync(join(forkRead.extractedDir, "index.html"), "utf8"), "<h1>v1</h1>");

    // Independent fork is refused access to post-fork revisions V2 and V3.
    await assert.rejects(
      f.tools.call("t1-fork", "read_artifact", { ref: v2.ref }),
      (e: unknown) => e instanceof ToolError && /not accessible/.test(e.message),
    );
    await assert.rejects(
      f.tools.call("t1-fork", "read_artifact", { ref: v3.ref }),
      (e: unknown) => e instanceof ToolError && /not accessible/.test(e.message),
    );

    // turn_assets reflects the latest revision (V3) published in turn 2 using short handle.
    const assets = (await f.tools.call("t1", "turn_assets", {})) as { deliverables: { ref?: string; uri: string }[] };
    assert.ok(assets.deliverables.some((d) => d.uri === v3.ref && d.ref === v3.ref));
    assert.doesNotMatch(JSON.stringify(assets), UUID_RE);

    // S5: Paginated listing returns stable pages with accurate hasMore and rejects limit/offset with ref.
    for (let i = 1; i <= 4; i++) {
      await f.tools.call("t1", "publish_artifact", { title: `Extra-${i}`, content: `body-${i}` });
    }
    const p1 = (await f.tools.call("t1", "read_artifact", { limit: 2, offset: 0 })) as {
      artifacts: { ref: string }[];
      hasMore: boolean;
    };
    const p2 = (await f.tools.call("t1", "read_artifact", { limit: 2, offset: 2 })) as {
      artifacts: { ref: string }[];
      hasMore: boolean;
    };
    const p3 = (await f.tools.call("t1", "read_artifact", { limit: 2, offset: 4 })) as {
      artifacts: { ref: string }[];
      hasMore: boolean;
    };
    assert.equal(p1.artifacts.length, 2);
    assert.equal(p1.hasMore, true);
    assert.equal(p2.artifacts.length, 2);
    assert.equal(p2.hasMore, true);
    assert.equal(p3.artifacts.length, 1);
    assert.equal(p3.hasMore, false);
    const uniqueRefs = new Set([...p1.artifacts, ...p2.artifacts, ...p3.artifacts].map((a) => a.ref));
    assert.equal(uniqueRefs.size, 5);
    await assert.rejects(
      f.tools.call("t1", "read_artifact", { ref: v1.ref, limit: 2 }),
      (e: unknown) => e instanceof ToolError && /only valid when listing/.test(e.message),
    );

    // Unrelated thread t2 cannot read or revise; archived thread refuses publish/revise/extract.
    await assert.rejects(
      f.tools.call("t2", "read_artifact", { ref: v1.ref }),
      (e: unknown) => e instanceof ToolError && /not accessible/.test(e.message),
    );
    f.dispatch({ type: "thread.archive", threadId: "t1", includeChildren: false });
    await assert.rejects(
      f.tools.call("t1", "publish_artifact", { content: "x" }),
      (e: unknown) => e instanceof ToolError && /archived/.test(e.message),
    );
    await assert.rejects(
      f.tools.call("t1", "read_artifact", { ref: v1.ref, extractToDraft: true }),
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

    const resolveHostRef = (handle: string, threadId: string): ArtifactRef => {
      const resolved = host.resources.assets.resolve(handle, { threadId });
      assert.equal(resolved.kind, "resolved");
      assert.equal(resolved.ref.kind, "artifact_revision");
      return resolved.ref;
    };

    dispatch({ type: "thread.sendMessage", threadId: "owner", messageId: "m1", text: "go" });
    const turn = host.orchestrator.readModel.activeTurn("owner")!;
    dispatch({
      type: "turn.markStarted",
      threadId: "owner",
      turnId: turn.id,
      nativeTurnId: "nt-owner",
      conversation: null,
    });
    const sharedRes = (await tools.call("owner", "publish_artifact", {
      title: "SharedWithFork",
      content: "<h1>shared</h1>",
    })) as { ref: string };
    const sharedArt = resolveHostRef(sharedRes.ref, "owner");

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

    // Publish orphanArt on a second turn AFTER the fork so only `owner` holds it.
    dispatch({ type: "thread.sendMessage", threadId: "owner", messageId: "m2", text: "post-fork" });
    const turn2 = host.orchestrator.readModel.activeTurn("owner")!;
    dispatch({
      type: "turn.markStarted",
      threadId: "owner",
      turnId: turn2.id,
      nativeTurnId: "nt-owner-2",
      conversation: null,
    });
    const orphanRes = (await tools.call("owner", "publish_artifact", {
      title: "OnlyOwner",
      content: "<h1>orphan</h1>",
    })) as { ref: string };
    const orphanArt = resolveHostRef(orphanRes.ref, "owner");
    dispatch({
      type: "turn.markCompleted",
      threadId: "owner",
      turnId: turn2.id,
      status: "completed",
      error: null,
      usage: null,
    });

    // Also test parent delegation task summary pin: create parent + delegated child, child publishes artifact
    // (auto-delivered via artifact_delivery without even citing it in assistant prose!), task completes pinning
    // deliverable on parent's tasks.resources, then delete child and verify parent keeps it!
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
    dispatch({
      type: "turn.markStarted",
      threadId: "child-del-1",
      turnId: childTurn.id,
      nativeTurnId: "nt-child",
      conversation: null,
    });
    const childRes = (await tools.call("child-del-1", "publish_artifact", {
      title: "DelegatedDeliverable",
      content: "<h1>from child</h1>",
    })) as { ref: string };
    const childArt = resolveHostRef(childRes.ref, "child-del-1");
    dispatch({
      type: "item.record",
      threadId: "child-del-1",
      turnId: childTurn.id,
      itemId: "child-a1",
      content: { kind: "assistant_message", text: "Published the preview." },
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
    // GC'd orphan handle returns invalid_reference (never reused or dangling).
    assert.equal(parseAssetLocator(orphanRes.ref).kind, "suco_ref");
    assert.deepEqual(host.resources.assets.resolve(orphanRes.ref, { threadId: "forked" }), {
      kind: "error",
      reason: "invalid_reference",
    });

    // Forked thread can STILL read sharedArt via short handle even though owner thread was deleted (S1)!
    const afterOwnerDeleteForkRead = (await tools.call("forked", "read_artifact", {
      ref: sharedRes.ref,
    })) as { content: string };
    assert.equal(afterOwnerDeleteForkRead.content, "<h1>shared</h1>");

    // Parent thread can STILL read childArt via its task pin even though child-del-1 was deleted!
    const parentRead = (await tools.call("parent", "read_artifact", { ref: childRes.ref })) as {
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
    const turn = f.startTurn("t1", "capture check");
    const published = (await f.tools.call("t1", "publish_artifact", {
      title: "Report",
      entryPath: "report.md",
      content: "# Report",
    })) as { ref: string };
    const capture = f.orchestrator.resources.saveImageSync({ threadId: "t1", turnId: turn.id }, "image-1", PNG)!;
    const deliverableToolImage = f.orchestrator.resources.saveImageSync(
      { threadId: "t1", turnId: turn.id },
      "art-1",
      PNG,
      "deliverable",
    )!;
    const captureHandle = f.orchestrator.resources.formatShortRef(capture)!;
    const deliverableToolHandle = f.orchestrator.resources.formatShortRef(deliverableToolImage)!;

    const listed = (await f.tools.call("t1", "read_artifact", {})) as {
      artifacts: { ref: string; role: string; canRevise: boolean }[];
    };
    assert.deepEqual(
      listed.artifacts
        .map((a) => ({ ref: a.ref, role: a.role, canRevise: a.canRevise }))
        .toSorted((a, b) => a.ref.localeCompare(b.ref)),
      [
        { ref: published.ref, role: "deliverable", canRevise: true },
        { ref: deliverableToolHandle, role: "deliverable", canRevise: true },
      ].toSorted((a, b) => a.ref.localeCompare(b.ref)),
    );

    const detail = (await f.tools.call("t1", "read_artifact", { ref: captureHandle })) as {
      role: string;
      canRevise: boolean;
      isImage: boolean;
    };
    assert.equal(detail.role, "capture");
    assert.equal(detail.canRevise, false);
    assert.equal(detail.isImage, true);

    await assert.rejects(
      f.tools.call("t1", "revise_artifact", { base: captureHandle, content: "nope" }),
      /tool captures cannot be revised/,
    );
  });

  test("P1: deliver intent enforces running non-interrupted turn, attaches Turn.deliveries within history budget, copies on running side promotion, and rolls back", async (t) => {
    const f = createFixture(t);

    // 1. No active turn -> turn_stale
    await assert.rejects(
      f.tools.call("t1", "publish_artifact", { title: "NoTurn", content: "x" }),
      (e: unknown) => e instanceof ToolError && /turn_stale/.test(e.message),
    );

    // 2. Pending (not yet running) turn -> turn_stale
    f.dispatch({ type: "thread.sendMessage", threadId: "t1", messageId: "m-pending", text: "pending" });
    const pendingTurn = f.orchestrator.readModel.activeTurn("t1")!;
    assert.equal(pendingTurn.status, "pending");
    await assert.rejects(
      f.tools.call("t1", "publish_artifact", { title: "PendingTurn", content: "x" }),
      (e: unknown) => e instanceof ToolError && /turn_stale/.test(e.message),
    );

    // 3. Running turn -> atomic artifact.published + artifact_delivery item + Turn.deliveries
    f.dispatch({
      type: "turn.markStarted",
      threadId: "t1",
      turnId: pendingTurn.id,
      nativeTurnId: "nt-p1",
      conversation: null,
    });
    const pub = (await f.tools.call("t1", "publish_artifact", {
      title: "LiveReport",
      entryPath: "report.html",
      content: "<h1>Live</h1>",
    })) as { ref: string; delivered: boolean };
    assert.equal(pub.delivered, true);
    const pubRef = f.resolveRef(pub.ref, "t1");

    const history = f.orchestrator.readModel.history("t1", null, 50);
    const deliveryItem = history.items.find((i) => i.kind === "artifact_delivery");
    assert.ok(deliveryItem && deliveryItem.kind === "artifact_delivery");
    assert.equal(deliveryItem.turnId, pendingTurn.id);
    assert.equal(deliveryItem.resources[0]?.artifactId, pubRef.artifactId);
    const turnInHistory = history.turns.find((tr) => tr.id === pendingTurn.id);
    assert.equal(turnInHistory?.deliveries?.total, 1);
    assert.equal(turnInHistory?.deliveries?.items[0]?.artifactId, pubRef.artifactId);
    assert.equal(turnInHistory?.deliveries?.items[0]?.revisionCount, 1);
    assert.ok(f.orchestrator.resources.outputs("t1").some((row) => row.ref.artifactId === pubRef.artifactId));

    // Verify fitHistoryRange maxBytes counts Turn.deliveries serialized bytes (S5):
    // pick a budget strictly between "without deliveries" and "with deliveries" so removing Turn.deliveries
    // byte accounting would cause this assertion to fail.
    assert.ok(turnInHistory?.deliveries);
    const envelopeBytes = Buffer.byteLength(
      JSON.stringify({ threadId: "t1", turns: [], items: [], requests: [], hasMore: false, hasNewer: false }),
    );
    const itemRows = f.db
      .prepare("SELECT octet_length(content) AS bytes FROM items WHERE thread_id = 't1' ORDER BY ordinal")
      .all() as { bytes: number }[];
    assert.equal(itemRows.length, 2);
    const baseTurnRow = f.db
      .prepare(
        `SELECT octet_length(model)
          + coalesce(octet_length(handoff), 0)
          + coalesce(octet_length(checklist), 0)
          + coalesce(octet_length(guest), 0)
          + coalesce(octet_length(usage), 0)
          + coalesce(octet_length(error), 0)
          + coalesce(octet_length(native_turn_id), 0) AS bytes
         FROM turns WHERE id = ?`,
      )
      .get(pendingTurn.id) as { bytes: number };
    const deliveryBytes = Buffer.byteLength(JSON.stringify(turnInHistory.deliveries)) + 16;
    const withoutDeliveriesBytes =
      envelopeBytes + baseTurnRow.bytes + 1 + itemRows[0]!.bytes + 1 + itemRows[1]!.bytes + 1;
    const withDeliveriesBytes = withoutDeliveriesBytes + deliveryBytes;
    const thresholdBudget = withoutDeliveriesBytes + Math.floor(deliveryBytes / 2);
    assert.ok(thresholdBudget > withoutDeliveriesBytes && thresholdBudget < withDeliveriesBytes);

    const boundedPage = f.orchestrator.readModel.history("t1", null, 50, { maxBytes: thresholdBudget });
    assert.equal(boundedPage.items.length, 1);
    assert.equal(boundedPage.hasMore, true);
    const fittingPage = f.orchestrator.readModel.history("t1", null, 50, { maxBytes: withDeliveriesBytes });
    assert.equal(fittingPage.items.length, 2);
    assert.equal(fittingPage.hasMore, false);

    // 4. Open a side chat while pendingTurn is running (holding artifact_delivery) and promote it:
    //    copyRunningTurn must copy the artifact_delivery item and preserve Turn.deliveries on the promoted thread!
    const t1Items = f.orchestrator.readModel.history("t1", null, 20).items;
    const maxOrd = Math.max(...t1Items.map((i) => i.ordinal));
    f.dispatch({
      type: "side.open",
      threadId: "t1-side",
      ownerThreadId: "t1",
      anchor: {
        mainProvider: MODEL.provider,
        mainNativeId: null,
        throughTurnId: null,
        claudeMessageUuid: null,
        codexLastTurnId: null,
        throughOrdinal: maxOrd,
        mainTurnRunning: true,
        mainRunningPrompt: "pending",
        runningTurnId: pendingTurn.id,
        mainRunningPartial: null,
        contextAfter: 0,
      },
    });
    f.dispatch({
      type: "side.promote",
      sideThreadId: "t1-side",
      threadId: "t1-promoted",
      title: "Promoted",
      expectedVersion: sideVersion(f.orchestrator.readModel, f.orchestrator.readModel.thread("t1-side")!),
      conversations: [],
    });
    const promotedHistory = f.orchestrator.readModel.history("t1-promoted", null, 20);
    assert.ok(
      promotedHistory.items.some(
        (i) => i.kind === "artifact_delivery" && i.resources[0]?.artifactId === pubRef.artifactId,
      ),
    );
    assert.ok(promotedHistory.turns.some((tr) => tr.deliveries?.items[0]?.artifactId === pubRef.artifactId));

    // 5. Interrupted running turn -> turn_stale on both publish_artifact and revise_artifact
    f.dispatch({ type: "turn.interrupt", threadId: "t1", turnId: pendingTurn.id });
    await assert.rejects(
      f.tools.call("t1", "publish_artifact", { title: "Interrupted", content: "x" }),
      (e: unknown) => e instanceof ToolError && /turn_stale/.test(e.message),
    );
    await assert.rejects(
      f.tools.call("t1", "revise_artifact", { base: pub.ref, content: "<h1>Interrupted</h1>" }),
      (e: unknown) => e instanceof ToolError && /turn_stale/.test(e.message),
    );
    f.completeTurn("t1", pendingTurn.id);

    // 6. Rollback deletes artifact_delivery item and clears Turn.deliveries & outputs
    f.dispatch({
      type: "thread.rollBack",
      threadId: "t1",
      fromTurnId: pendingTurn.id,
      scope: null,
      conversations: [],
    });
    const afterRollback = f.orchestrator.readModel.history("t1", null, 50);
    assert.equal(
      afterRollback.items.some((i) => i.kind === "artifact_delivery"),
      false,
    );
    assert.equal(afterRollback.turns.length, 0);
    assert.deepEqual(f.orchestrator.resources.outputs("t1"), []);
  });

  test("P1: 16-deliverable Shift-Left guard blocks 17th distinct deliverable while allowing revisions, and native overflow exposes totalDeliverables & deliverablesTruncated", async (t) => {
    const f = createFixture(t);
    // Task 1: publish 16 distinct deliverables via publish_artifact, revise #1 (allowed), then 17th rejects.
    f.dispatch({
      type: "task.delegate",
      taskId: "task-cap-1",
      threadId: "t1",
      childThreadId: "child-cap-1",
      title: "Cap test",
      task: "produce 16",
      summary: null,
      contextMode: "task_only",
      target: MODEL,
      permissionMode: "auto",
      projectId: null,
      writeScope: null,
      needsApproval: false,
    });
    const childTurn1 = f.orchestrator.readModel.activeTurn("child-cap-1")!;
    f.dispatch({
      type: "turn.markStarted",
      threadId: "child-cap-1",
      turnId: childTurn1.id,
      nativeTurnId: "nt-cap-1",
      conversation: null,
    });
    let firstRef = "";
    for (let i = 0; i < 16; i++) {
      const res = (await f.tools.call("child-cap-1", "publish_artifact", {
        title: `Art-${i}`,
        content: `body-${i}`,
      })) as { ref: string };
      if (i === 0) firstRef = res.ref;
    }
    // Revising an already-delivered artifact does NOT consume a new slot.
    const revised = (await f.tools.call("child-cap-1", "revise_artifact", {
      base: firstRef,
      content: "body-0-v2",
    })) as { ref: string; previousRef: string };
    assert.equal(revised.previousRef, firstRef);
    // 17th distinct artifact is rejected Shift-Left with deliverables_limit_exceeded.
    await assert.rejects(
      f.tools.call("child-cap-1", "publish_artifact", { title: "Art-16", content: "overflow" }),
      (e: unknown) => e instanceof ToolError && /deliverables_limit_exceeded/.test(e.message),
    );
    f.completeTurn("child-cap-1", childTurn1.id);
    const status1 = (await f.tools.call("t1", "task_status", { taskId: "task-cap-1" })) as {
      deliverables: { uri: string }[];
      deliverablesTruncated?: boolean;
    };
    assert.equal(status1.deliverables.length, 16);
    assert.equal(status1.deliverablesTruncated, undefined);
    assert.ok(status1.deliverables.some((d) => d.uri === revised.ref));

    // Task 2: native deliverable tool overflow (>16) sets totalDeliverables & deliverablesTruncated on Task & task_status.
    f.dispatch({
      type: "task.delegate",
      taskId: "task-cap-2",
      threadId: "t1",
      childThreadId: "child-cap-2",
      title: "Overflow test",
      task: "generate 18 images",
      summary: null,
      contextMode: "task_only",
      target: MODEL,
      permissionMode: "auto",
      projectId: null,
      writeScope: null,
      needsApproval: false,
    });
    const childTurn2 = f.orchestrator.readModel.activeTurn("child-cap-2")!;
    f.dispatch({
      type: "turn.markStarted",
      threadId: "child-cap-2",
      turnId: childTurn2.id,
      nativeTurnId: "nt-cap-2",
      conversation: null,
    });
    for (let i = 0; i < 18; i++) {
      const img = f.orchestrator.resources.saveImageSync(
        { threadId: "child-cap-2", turnId: childTurn2.id },
        `gen-${i}`,
        PNG,
        "deliverable",
      )!;
      f.dispatch({
        type: "item.record",
        threadId: "child-cap-2",
        turnId: childTurn2.id,
        itemId: `tool-gen-${i}`,
        content: {
          kind: "tool_call",
          tool: { kind: "other", name: "image_generation", category: "image", input: {} },
          status: "completed",
          output: null,
          resources: [img],
        },
      });
    }
    f.completeTurn("child-cap-2", childTurn2.id);
    const task2 = f.orchestrator.readModel.task("task-cap-2")!;
    assert.equal(task2.resources?.length, 16);
    assert.equal(task2.totalDeliverables, 18);
    assert.equal(task2.deliverablesTruncated, true);
    const status2 = (await f.tools.call("t1", "task_status", { taskId: "task-cap-2" })) as {
      deliverables: { uri: string }[];
      totalDeliverables?: number;
      deliverablesTruncated?: boolean;
    };
    assert.equal(status2.deliverables.length, 16);
    assert.equal(status2.totalDeliverables, 18);
    assert.equal(status2.deliverablesTruncated, true);
  });

  test("S3: tool schemas use valid Damm example suco://ref/42-7, clarify revise_artifact.base, and support >1024-char encoded Chinese member handles", async (t) => {
    const f = createFixture(t);
    const listedTools = f.tools.list("t1");
    const serialized = JSON.stringify(listedTools);
    assert.equal(serialized.includes("suco://ref/42-5"), false);
    assert.equal(serialized.includes("suco://ref/42-7"), true);
    assert.equal(parseAssetLocator("suco://ref/42-7").kind, "suco_ref");
    const reviseTool = listedTools.find((tool) => tool.name === "revise_artifact");
    assert.ok(reviseTool);
    const baseDesc = String(
      (reviseTool.inputSchema as { properties?: { base?: { description?: string } } }).properties?.base?.description ??
        "",
    );
    assert.match(baseDesc, /publish_artifact/);
    assert.match(baseDesc, /revise_artifact/);
    assert.match(baseDesc, /headRef/);

    f.startTurn("t1", "publish unicode bundle");
    const longChinesePath = `${"中文目录".repeat(16)}/${"测试文档".repeat(16)}.txt`;
    const pub = (await f.tools.call("t1", "publish_artifact", {
      title: "UnicodeBundle",
      entryPath: "index.html",
      files: [
        { path: "index.html", content: "<h1>Index</h1>" },
        { path: longChinesePath, content: "你好世界" },
      ],
    })) as { ref: string; files: { path: string; ref: string }[] };
    const memberEntry = pub.files.find((entry) => entry.path === longChinesePath);
    assert.ok(memberEntry);
    assert.ok(memberEntry.ref.length > 1024, `expected encoded ref length > 1024, got ${memberEntry.ref.length}`);
    assert.ok(memberEntry.ref.length <= 8192);

    const readBack = (await f.tools.call("t1", "read_artifact", { ref: memberEntry.ref })) as {
      filePath: string;
      content: string;
      ref: string;
    };
    assert.equal(readBack.filePath, longChinesePath);
    assert.equal(readBack.content, "你好世界");
    assert.equal(readBack.ref, memberEntry.ref);
    const resolved = f.orchestrator.resources.assets.resolve(memberEntry.ref, { threadId: "t1" });
    assert.equal(resolved.kind, "resolved");
  });

  test("S4: clientRequestId replay reports honest delivered status across same turn, later turn, idle state, and rollback", async (t) => {
    const f = createFixture(t);
    const turn1 = f.startTurn("t1", "turn 1");

    const pubArgs = {
      title: "Report",
      entryPath: "report.html",
      content: "<h1>v1</h1>",
      clientRequestId: "pub-s4",
    };
    const pub1 = (await f.tools.call("t1", "publish_artifact", pubArgs)) as {
      ref: string;
      delivered: boolean;
      replayed?: boolean;
    };
    assert.equal(pub1.delivered, true);
    assert.equal(pub1.replayed, undefined);

    // Same running turn replay: artifact_delivery is in this turn -> delivered: true, replayed: true.
    const pubReplaySame = (await f.tools.call("t1", "publish_artifact", pubArgs)) as {
      ref: string;
      delivered: boolean;
      replayed?: boolean;
    };
    assert.equal(pubReplaySame.ref, pub1.ref);
    assert.equal(pubReplaySame.delivered, true);
    assert.equal(pubReplaySame.replayed, true);

    const revArgs = {
      base: pub1.ref,
      content: "<h1>v2</h1>",
      clientRequestId: "rev-s4",
    };
    const rev1 = (await f.tools.call("t1", "revise_artifact", revArgs)) as {
      ref: string;
      previousRef: string;
      delivered: boolean;
      replayed?: boolean;
    };
    assert.equal(rev1.delivered, true);
    assert.equal(rev1.replayed, undefined);

    const revReplaySame = (await f.tools.call("t1", "revise_artifact", revArgs)) as {
      ref: string;
      delivered: boolean;
      replayed?: boolean;
    };
    assert.equal(revReplaySame.ref, rev1.ref);
    assert.equal(revReplaySame.delivered, true);
    assert.equal(revReplaySame.replayed, true);

    // After turn 1 completes (idle): replay must report delivered: false, replayed: true.
    f.completeTurn("t1", turn1.id);
    const pubReplayIdle = (await f.tools.call("t1", "publish_artifact", pubArgs)) as {
      ref: string;
      delivered: boolean;
      replayed?: boolean;
    };
    assert.equal(pubReplayIdle.ref, pub1.ref);
    assert.equal(pubReplayIdle.delivered, false);
    assert.equal(pubReplayIdle.replayed, true);

    const revReplayIdle = (await f.tools.call("t1", "revise_artifact", revArgs)) as {
      ref: string;
      delivered: boolean;
      replayed?: boolean;
    };
    assert.equal(revReplayIdle.ref, rev1.ref);
    assert.equal(revReplayIdle.delivered, false);
    assert.equal(revReplayIdle.replayed, true);

    // In a later running turn (turn 2): replay must still report delivered: false, replayed: true.
    const turn2 = f.startTurn("t1", "turn 2");
    const pubReplayNext = (await f.tools.call("t1", "publish_artifact", pubArgs)) as {
      ref: string;
      delivered: boolean;
      replayed?: boolean;
    };
    assert.equal(pubReplayNext.ref, pub1.ref);
    assert.equal(pubReplayNext.delivered, false);
    assert.equal(pubReplayNext.replayed, true);

    const revReplayNext = (await f.tools.call("t1", "revise_artifact", revArgs)) as {
      ref: string;
      delivered: boolean;
      replayed?: boolean;
    };
    assert.equal(revReplayNext.ref, rev1.ref);
    assert.equal(revReplayNext.delivered, false);
    assert.equal(revReplayNext.replayed, true);
    f.completeTurn("t1", turn2.id);

    // After rollback removes turn 1's artifact_delivery items: replay (idle & during a new turn) reports delivered: false, replayed: true.
    f.dispatch({
      type: "thread.rollBack",
      threadId: "t1",
      fromTurnId: turn1.id,
      scope: null,
      conversations: [],
    });
    const pubReplayRolledBack = (await f.tools.call("t1", "publish_artifact", pubArgs)) as {
      ref: string;
      delivered: boolean;
      replayed?: boolean;
    };
    assert.equal(pubReplayRolledBack.ref, pub1.ref);
    assert.equal(pubReplayRolledBack.delivered, false);
    assert.equal(pubReplayRolledBack.replayed, true);

    f.startTurn("t1", "turn after rollback");
    const revReplayRolledBack = (await f.tools.call("t1", "revise_artifact", revArgs)) as {
      ref: string;
      delivered: boolean;
      replayed?: boolean;
    };
    assert.equal(revReplayRolledBack.ref, rev1.ref);
    assert.equal(revReplayRolledBack.delivered, false);
    assert.equal(revReplayRolledBack.replayed, true);
  });

  test("publish_artifact preserves 255-code-point emoji titles, truncates overlong titles safely, and read_artifact never splits surrogate pairs", async (t) => {
    const f = createFixture(t);
    f.startTurn("t1", "emoji artifact boundaries");

    // 254 ASCII + 1 astral emoji = 255 Unicode code points (256 UTF-16 code units): kept intact & valid under Artifact schema.
    const exact255 = `${"a".repeat(254)}🚀`;
    const exactPub = (await f.tools.call("t1", "publish_artifact", {
      title: exact255,
      entryPath: "exact.txt",
      content: `${"文".repeat(5)}🚀tail`,
    })) as { ref: string };
    const exactRef = f.resolveRef(exactPub.ref);
    const exactArtifact = Artifact.parse(f.orchestrator.resources.list("t1").find((a) => a.id === exactRef.artifactId));
    assert.equal(exactArtifact.title, exact255);

    // Over-255-code-point titles with astral emoji at/around the boundary truncate cleanly in `prepareArtifactPayload`.
    const thread = f.orchestrator.readModel.thread("t1")!;
    const overCases = [
      { input: `${"b".repeat(254)}🚀多余`, expected: `${"b".repeat(254)}🚀` },
      { input: `${"c".repeat(255)}🚀多余`, expected: "c".repeat(255) },
      { input: "🚀".repeat(260), expected: "🚀".repeat(255) },
    ];
    for (const { input, expected } of overCases) {
      const prepared = prepareArtifactPayload(f.orchestrator, thread, { title: input, content: "ok" });
      assert.equal(prepared.title, expected);
      assert.equal(Artifact.shape.title.parse(prepared.title), expected);
    }

    // read_artifact maxChars hitting the middle of a surrogate pair truncates safely.
    const read = (await f.tools.call("t1", "read_artifact", {
      ref: exactPub.ref,
      maxChars: 6,
    })) as { content: string; truncated: boolean };
    assert.equal(read.truncated, true);
    assert.equal(read.content, "文".repeat(5));
  });
});
