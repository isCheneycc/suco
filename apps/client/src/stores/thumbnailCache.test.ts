import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ArtifactRef, UserInputRef, WorkspaceFileRef } from "@suco/protocol/client";
import {
  imageAssetKey,
  resolveThumbnailDescriptor,
  selectThumbnailTier,
  THUMBNAIL_SOURCE_MAX_BYTES,
  THUMBNAIL_TIER_MAX_PX,
} from "../features/session/imageThumbnail.ts";
import {
  createBoundedWorkQueue,
  createThumbnailCacheStore,
  resolveThumbnailAuthTransition,
  thumbnailCacheKey,
  type ThumbnailAuthIdentity,
  type ThumbnailUrlFactory,
} from "./thumbnailCache.ts";

const DIGEST_A = "a".repeat(64);
const DIGEST_B = "b".repeat(64);
const ENV_A = "env-a";
const IDENTITY_A: ThumbnailAuthIdentity = { environmentId: ENV_A, hostInstanceId: "host-1" };
const IDENTITY_A_RESTARTED: ThumbnailAuthIdentity = { environmentId: ENV_A, hostInstanceId: "host-2" };
const IDENTITY_B: ThumbnailAuthIdentity = { environmentId: "env-b", hostInstanceId: "host-1" };

const USER_IMAGE: UserInputRef = {
  environmentId: ENV_A,
  kind: "user_input",
  inputId: "11111111-1111-4111-8111-111111111111",
  blobDigest: DIGEST_A,
  mediaKind: "image",
  name: "shot.png",
  mime: "image/png",
  size: 120_000,
};

const ARTIFACT_BUNDLE: ArtifactRef = {
  environmentId: ENV_A,
  kind: "artifact_revision",
  artifactId: "22222222-2222-4222-8222-222222222222",
  revisionId: "33333333-3333-4333-8333-333333333333",
  manifestId: "44444444-4444-4444-8444-444444444444",
  entryPath: "index.html",
  title: "Report",
  artifactKind: "bundle",
  mime: "text/html",
  size: 9 * 1024 * 1024, // Bundle total > 8 MiB, but individual member image may be small.
};

const ARTIFACT_IMAGE: ArtifactRef = {
  ...ARTIFACT_BUNDLE,
  entryPath: "chart.png",
  artifactKind: "image",
  mime: "image/png",
  size: 200_000,
};

const PINNED_WORKSPACE_IMAGE: WorkspaceFileRef = {
  environmentId: ENV_A,
  kind: "workspace_file",
  workspaceId: "ws-1",
  repoPath: "docs/arch.png",
  name: "arch.png",
  digest: DIGEST_B,
  mime: "image/png",
  size: 80_000,
};

const UNPINNED_WORKSPACE_IMAGE: WorkspaceFileRef = {
  environmentId: ENV_A,
  kind: "workspace_file",
  workspaceId: "ws-1",
  repoPath: "docs/live.png",
  name: "live.png",
  mime: "image/png",
  size: 80_000,
};

function createFakeUrlFactory() {
  let seq = 0;
  const created: string[] = [];
  const revoked: string[] = [];
  const active = new Set<string>();
  const factory: ThumbnailUrlFactory = {
    create(_bytes, mime) {
      const url = `blob:thumb-${++seq}:${mime}`;
      created.push(url);
      active.add(url);
      return url;
    },
    revoke(url) {
      revoked.push(url);
      active.delete(url);
    },
  };
  return { factory, created, revoked, active };
}

function bytesOf(len: number): Uint8Array {
  return new Uint8Array(len);
}

function compactUserDescriptor(id: string) {
  return resolveThumbnailDescriptor({
    attachment: { ...USER_IMAGE, inputId: id },
    tier: "compact",
  })!;
}

describe("imageThumbnail policy", () => {
  test("distinguishes immutable attachments, artifact members, live/unpinned workspace files, drafts, and oversized sources", () => {
    const userDesc = resolveThumbnailDescriptor({ attachment: USER_IMAGE, tier: "compact" });
    assert.ok(userDesc);
    assert.equal(userDesc.version, DIGEST_A);
    assert.equal(userDesc.maxPixelSize, THUMBNAIL_TIER_MAX_PX.compact);
    assert.equal(userDesc.sourceBytes, 120_000);

    // Pinned workspace snapshot with digest is eligible.
    const pinnedDesc = resolveThumbnailDescriptor({ attachment: PINNED_WORKSPACE_IMAGE, tier: "inline" });
    assert.ok(pinnedDesc);
    assert.equal(pinnedDesc.version, DIGEST_B);
    assert.equal(pinnedDesc.maxPixelSize, THUMBNAIL_TIER_MAX_PX.inline);

    // Unpinned workspace file (no digest) and live workspace file must bypass thumbnail cache.
    assert.equal(resolveThumbnailDescriptor({ attachment: UNPINNED_WORKSPACE_IMAGE, tier: "inline" }), null);
    assert.equal(
      resolveThumbnailDescriptor({
        attachment: PINNED_WORKSPACE_IMAGE,
        live: { workspaceId: "ws-1", revision: DIGEST_B },
        tier: "inline",
      }),
      null,
    );

    // Draft with localUrl must bypass thumbnail cache.
    assert.equal(
      resolveThumbnailDescriptor({ attachment: USER_IMAGE, localUrl: "blob:draft-1", tier: "compact" }),
      null,
    );

    // Unsupported MIME and oversized single-file sources must bypass thumbnail cache.
    assert.equal(
      resolveThumbnailDescriptor({ attachment: { ...USER_IMAGE, mime: "application/pdf" }, tier: "compact" }),
      null,
    );
    assert.equal(
      resolveThumbnailDescriptor({
        attachment: { ...USER_IMAGE, size: THUMBNAIL_SOURCE_MAX_BYTES + 1 },
        tier: "inline",
      }),
      null,
    );

    // Artifact bundle member selected via filePath + resolved MIME override works even if bundle total > 8 MiB.
    const memberA = resolveThumbnailDescriptor({
      attachment: ARTIFACT_BUNDLE,
      filePath: "assets/a.png",
      mime: "image/png",
      tier: "inline",
    });
    const memberB = resolveThumbnailDescriptor({
      attachment: ARTIFACT_BUNDLE,
      filePath: "assets/b.png",
      mime: "image/png",
      tier: "inline",
    });
    assert.ok(memberA && memberB);
    assert.equal(memberA.sourceBytes, null);
    assert.equal(memberA.memberPath, "assets/a.png");
    assert.notEqual(memberA.assetKey, memberB.assetKey);

    // Equivalent entryPath via implicit entry vs explicit filePath share one canonical key.
    assert.equal(imageAssetKey(ARTIFACT_IMAGE), imageAssetKey(ARTIFACT_IMAGE, "chart.png"));
    assert.equal(imageAssetKey({ ...ARTIFACT_IMAGE, memberPath: "alt.png" }), imageAssetKey(ARTIFACT_IMAGE, "alt.png"));
  });

  test("selects compact vs inline size tier appropriately", () => {
    assert.equal(selectThumbnailTier({ height: 48, square: true }), "compact");
    assert.equal(selectThumbnailTier({ height: 60 }), "compact");
    assert.equal(selectThumbnailTier({ height: 84 }), "compact");
    assert.equal(selectThumbnailTier({ width: 200, height: 122 }), "compact");
    assert.equal(selectThumbnailTier({ full: true, height: 280 }), "inline");
    assert.equal(selectThumbnailTier({ width: 320, height: 195 }), "inline");
  });
});

describe("thumbnailCache store", () => {
  test("six recent sessions stay warm under repeated pressure, with a persistent 4 MiB cap for idle images", () => {
    const urls = createFakeUrlFactory();
    const store = createThumbnailCacheStore({ urlFactory: urls.factory });
    const size = { width: 400, height: 300 };
    const add = (i: number) => {
      const threadId = `thread-${i}`;
      const descriptor = compactUserDescriptor(`00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
      assert.ok(
        store.put({
          identity: IDENTITY_A,
          descriptor,
          threadId,
          bytes: bytesOf(512 * 1024),
          mime: "image/png",
          naturalSize: size,
          thumbSize: size,
          scaled: false,
          animated: false,
          expectedEpoch: store.epoch(),
        }),
      );
      return descriptor;
    };
    for (let i = 1; i <= 10; i++) add(i);
    store.trim("critical");
    assert.equal(store.estimatedBytes(), 4 * 1024 * 1024);
    const recent = [11, 12, 13, 14, 15, 16].map(add);
    assert.equal(store.estimatedBytes(), 4 * 1024 * 1024);
    store.trim("critical");
    for (const descriptor of recent) {
      const lease = store.acquire(IDENTITY_A, descriptor);
      assert.ok(lease && urls.active.has(lease.url));
      lease.release();
    }
    store.trim("normal");
    add(17);
    assert.equal(store.estimatedBytes(), 9 * 512 * 1024);
  });

  test("reuses cached Blob URL across remounts, preserves natural dimensions, and handles tier reuse", () => {
    const urls = createFakeUrlFactory();
    const store = createThumbnailCacheStore({ urlFactory: urls.factory });
    const compactDesc = resolveThumbnailDescriptor({ attachment: USER_IMAGE, tier: "compact" })!;
    const inlineDesc = resolveThumbnailDescriptor({ attachment: USER_IMAGE, tier: "inline" })!;

    // Store downscaled compact thumbnail: natural 2560x1440 -> thumb 560x315.
    assert.equal(
      store.put({
        identity: IDENTITY_A,
        descriptor: compactDesc,
        bytes: bytesOf(40_000),
        mime: "image/jpeg",
        naturalSize: { width: 2560, height: 1440 },
        thumbSize: { width: 560, height: 315 },
        scaled: true,
        animated: false,
        threadId: "t1",
        expectedEpoch: store.epoch(),
      }),
      true,
    );

    // Compact hits and reports ORIGINAL natural dimensions.
    const lease1 = store.acquire(IDENTITY_A, compactDesc, "t1");
    assert.ok(lease1);
    assert.deepEqual(lease1.naturalSize, { width: 2560, height: 1440 });
    assert.deepEqual(lease1.thumbSize, { width: 560, height: 315 });

    // Inline MUST NOT upscale a downscaled compact thumbnail.
    assert.equal(store.acquire(IDENTITY_A, inlineDesc, "t1"), null);

    // Store inline thumbnail (960x540).
    assert.equal(
      store.put({
        identity: IDENTITY_A,
        descriptor: inlineDesc,
        bytes: bytesOf(90_000),
        mime: "image/jpeg",
        naturalSize: { width: 2560, height: 1440 },
        thumbSize: { width: 960, height: 540 },
        scaled: true,
        animated: false,
        threadId: "t1",
        expectedEpoch: store.epoch(),
      }),
      true,
    );
    lease1.release();

    // Another image with only an inline entry satisfies compact requests without duplicating Blob memory.
    const pinnedInline = resolveThumbnailDescriptor({ attachment: PINNED_WORKSPACE_IMAGE, tier: "inline" })!;
    const pinnedCompact = resolveThumbnailDescriptor({ attachment: PINNED_WORKSPACE_IMAGE, tier: "compact" })!;
    assert.equal(
      store.put({
        identity: IDENTITY_A,
        descriptor: pinnedInline,
        bytes: bytesOf(30_000),
        mime: "image/png",
        naturalSize: { width: 1200, height: 800 },
        thumbSize: { width: 960, height: 640 },
        scaled: true,
        animated: false,
        threadId: "t2",
        expectedEpoch: store.epoch(),
      }),
      true,
    );
    const reusedByCompact = store.acquire(IDENTITY_A, pinnedCompact, "t2");
    assert.ok(reusedByCompact);
    assert.equal(reusedByCompact.tier, "inline");
    reusedByCompact.release();

    // An unscaled compact entry (original <= 560px) satisfies inline requests too.
    const smallRef: UserInputRef = { ...USER_IMAGE, inputId: "55555555-5555-4555-8555-555555555555", size: 12_000 };
    const smallCompact = resolveThumbnailDescriptor({ attachment: smallRef, tier: "compact" })!;
    const smallInline = resolveThumbnailDescriptor({ attachment: smallRef, tier: "inline" })!;
    assert.equal(
      store.put({
        identity: IDENTITY_A,
        descriptor: smallCompact,
        bytes: bytesOf(12_000),
        mime: "image/png",
        naturalSize: { width: 320, height: 240 },
        thumbSize: { width: 320, height: 240 },
        scaled: false,
        animated: false,
        threadId: "t2",
        expectedEpoch: store.epoch(),
      }),
      true,
    );
    const reusedByInline = store.acquire(IDENTITY_A, smallInline, "t2");
    assert.ok(reusedByInline);
    assert.equal(reusedByInline.scaled, false);
    reusedByInline.release();
  });

  test("protects in-use Blob URLs during LRU eviction and memory pressure trim, then revokes once idle", () => {
    const urls = createFakeUrlFactory();
    const store = createThumbnailCacheStore({
      urlFactory: urls.factory,
      maxEntries: 2,
      maxBytes: 200,
      maxItemBytes: 120,
    });

    const d1 = compactUserDescriptor("00000000-0000-4000-8000-000000000001");
    const d2 = compactUserDescriptor("00000000-0000-4000-8000-000000000002");
    const d3 = compactUserDescriptor("00000000-0000-4000-8000-000000000003");

    // Oversized item (> maxItemBytes) bypasses cache without creating a Blob URL.
    assert.equal(
      store.put({
        identity: IDENTITY_A,
        descriptor: d1,
        bytes: bytesOf(121),
        mime: "image/png",
        naturalSize: { width: 100, height: 100 },
        thumbSize: { width: 100, height: 100 },
        scaled: false,
        animated: false,
        expectedEpoch: store.epoch(),
      }),
      false,
    );
    assert.equal(urls.created.length, 0);

    // Put d1 (100B) and pin it with two active leases.
    assert.equal(
      store.put({
        identity: IDENTITY_A,
        descriptor: d1,
        bytes: bytesOf(100),
        mime: "image/png",
        naturalSize: { width: 100, height: 100 },
        thumbSize: { width: 100, height: 100 },
        scaled: false,
        animated: false,
        expectedEpoch: store.epoch(),
      }),
      true,
    );
    const lease1a = store.acquire(IDENTITY_A, d1)!;
    const lease1b = store.acquire(IDENTITY_A, d1)!;
    assert.equal(lease1a.url, lease1b.url);

    // Put d2 (80B) idle, then put d3 (80B): budget is 200B & 2 entries.
    // d1 is oldest BUT pinned (refs=2), so d2 (idle) is evicted instead of d1!
    assert.equal(
      store.put({
        identity: IDENTITY_A,
        descriptor: d2,
        bytes: bytesOf(80),
        mime: "image/png",
        naturalSize: { width: 100, height: 100 },
        thumbSize: { width: 100, height: 100 },
        scaled: false,
        animated: false,
        expectedEpoch: store.epoch(),
      }),
      true,
    );
    assert.equal(
      store.put({
        identity: IDENTITY_A,
        descriptor: d3,
        bytes: bytesOf(80),
        mime: "image/png",
        naturalSize: { width: 100, height: 100 },
        thumbSize: { width: 100, height: 100 },
        scaled: false,
        animated: false,
        expectedEpoch: store.epoch(),
      }),
      true,
    );
    assert.equal(store.has(IDENTITY_A, d1), true);
    assert.equal(store.has(IDENTITY_A, d2), false);
    assert.equal(store.has(IDENTITY_A, d3), true);
    assert.equal(urls.active.has(lease1a.url), true);
    assert.equal(urls.revoked.length, 1);

    // Critical pressure trim evicts idle d3 but NEVER revokes mounted d1!
    assert.equal(store.trim("critical"), 1);
    assert.equal(store.has(IDENTITY_A, d3), false);
    assert.equal(store.has(IDENTITY_A, d1), true);
    assert.equal(urls.active.has(lease1a.url), true);
    assert.equal(store.estimatedBytes(), 100);

    // Releasing first lease keeps d1 active; double-release is idempotent.
    lease1a.release();
    lease1a.release();
    assert.equal(urls.active.has(lease1a.url), true);

    // The last lease release enforces the reduced budget even without another pressure event.
    lease1b.release();
    assert.equal(store.trim("critical"), 0);
    assert.equal(urls.active.size, 0);
    assert.equal(store.estimatedBytes(), 0);
  });

  test("clear revokes even mounted URLs immediately and fences stale writes", () => {
    const urls = createFakeUrlFactory();
    let invalidations = 0;
    const store = createThumbnailCacheStore({
      urlFactory: urls.factory,
      onInvalidate: () => {
        invalidations += 1;
      },
    });
    const desc = resolveThumbnailDescriptor({ attachment: USER_IMAGE, tier: "compact" })!;
    const epochBefore = store.epoch();
    assert.equal(
      store.put({
        identity: IDENTITY_A,
        descriptor: desc,
        bytes: bytesOf(200),
        mime: "image/png",
        naturalSize: { width: 200, height: 200 },
        thumbSize: { width: 200, height: 200 },
        scaled: false,
        animated: false,
        expectedEpoch: epochBefore,
      }),
      true,
    );
    const lease = store.acquire(IDENTITY_A, desc)!;
    assert.equal(urls.active.size, 1);

    store.clear();
    assert.equal(invalidations, 1);
    assert.equal(urls.active.size, 0);
    assert.deepEqual(urls.revoked, [lease.url]);
    assert.equal(store.estimatedBytes(), 0);

    // Late release after clear is a safe no-op without double-revoking.
    lease.release();
    assert.equal(urls.revoked.length, 1);

    // Late warm from before clear is discarded without creating a Blob URL.
    assert.equal(
      store.put({
        identity: IDENTITY_A,
        descriptor: desc,
        bytes: bytesOf(200),
        mime: "image/png",
        naturalSize: { width: 200, height: 200 },
        thumbSize: { width: 200, height: 200 },
        scaled: false,
        animated: false,
        expectedEpoch: epochBefore,
      }),
      false,
    );
    assert.equal(urls.created.length, 1);
  });

  test("thread rollback and deletion invalidate scoped and unattributed artifact thumbnails and fence in-flight warms", () => {
    const urls = createFakeUrlFactory();
    const store = createThumbnailCacheStore({ urlFactory: urls.factory });
    const t1User = resolveThumbnailDescriptor({ attachment: USER_IMAGE, tier: "compact" })!;
    const t2Pinned = resolveThumbnailDescriptor({ attachment: PINNED_WORKSPACE_IMAGE, tier: "inline" })!;
    const unattributedArtifact = resolveThumbnailDescriptor({ attachment: ARTIFACT_IMAGE, tier: "inline" })!;

    const t1GenBefore = store.warmGeneration();
    store.put({
      identity: IDENTITY_A,
      descriptor: t1User,
      bytes: bytesOf(100),
      mime: "image/png",
      naturalSize: { width: 100, height: 100 },
      thumbSize: { width: 100, height: 100 },
      scaled: false,
      animated: false,
      threadId: "t1",
      expectedEpoch: store.epoch(),
      expectedWarmGeneration: t1GenBefore,
    });
    store.put({
      identity: IDENTITY_A,
      descriptor: t2Pinned,
      bytes: bytesOf(100),
      mime: "image/png",
      naturalSize: { width: 100, height: 100 },
      thumbSize: { width: 100, height: 100 },
      scaled: false,
      animated: false,
      threadId: "t2",
      expectedEpoch: store.epoch(),
    });
    store.put({
      identity: IDENTITY_A,
      descriptor: unattributedArtifact,
      bytes: bytesOf(100),
      mime: "image/png",
      naturalSize: { width: 100, height: 100 },
      thumbSize: { width: 100, height: 100 },
      scaled: false,
      animated: false,
      expectedEpoch: store.epoch(),
    });

    // Hold a live lease on t1User while rolling back t1: detached immediately, revoked on release.
    const activeLease = store.acquire(IDENTITY_A, t1User, "t1")!;
    const removed = store.invalidateThread("t1");
    assert.equal(removed, 2); // t1User + unattributedArtifact
    assert.equal(store.has(IDENTITY_A, t1User), false);
    assert.equal(store.has(IDENTITY_A, unattributedArtifact), false);
    assert.equal(store.has(IDENTITY_A, t2Pinned), true);
    assert.equal(urls.active.has(activeLease.url), true);
    assert.equal(store.stats().detachedLiveUrls, 1);

    // Late in-flight warm started before t1 rollback is fenced by warmGeneration.
    assert.equal(
      store.put({
        identity: IDENTITY_A,
        descriptor: t1User,
        bytes: bytesOf(100),
        mime: "image/png",
        naturalSize: { width: 100, height: 100 },
        thumbSize: { width: 100, height: 100 },
        scaled: false,
        animated: false,
        threadId: "t1",
        expectedEpoch: store.epoch(),
        expectedWarmGeneration: t1GenBefore,
      }),
      false,
    );

    activeLease.release();
    assert.equal(urls.active.has(activeLease.url), false);
    assert.equal(store.stats().detachedLiveUrls, 0);

    // Reconnect snapshot dropping t2 evicts t2Pinned.
    assert.equal(store.invalidateMissingThreads(new Set(["t3"])), 1);
    assert.equal(store.has(IDENTITY_A, t2Pinned), false);
    assert.equal(urls.active.size, 0);
  });

  test("markDecodeFailed and invalidateAsset detach entries without breaking live leases", () => {
    const urls = createFakeUrlFactory();
    const store = createThumbnailCacheStore({ urlFactory: urls.factory });
    const compactDesc = resolveThumbnailDescriptor({ attachment: USER_IMAGE, tier: "compact" })!;
    const inlineDesc = resolveThumbnailDescriptor({ attachment: USER_IMAGE, tier: "inline" })!;

    store.put({
      identity: IDENTITY_A,
      descriptor: compactDesc,
      bytes: bytesOf(100),
      mime: "image/png",
      naturalSize: { width: 1000, height: 800 },
      thumbSize: { width: 560, height: 448 },
      scaled: true,
      animated: false,
      expectedEpoch: store.epoch(),
    });
    store.put({
      identity: IDENTITY_A,
      descriptor: inlineDesc,
      bytes: bytesOf(120),
      mime: "image/png",
      naturalSize: { width: 1000, height: 800 },
      thumbSize: { width: 960, height: 768 },
      scaled: true,
      animated: false,
      expectedEpoch: store.epoch(),
    });

    const lease = store.acquire(IDENTITY_A, compactDesc)!;
    store.markDecodeFailed(lease.key, lease.url, lease.epoch);
    // The failed compact entry is detached; a new compact lookup falls back to the healthy inline entry, not the failed URL.
    const fallbackLease = store.acquire(IDENTITY_A, compactDesc)!;
    assert.notEqual(fallbackLease.url, lease.url);
    assert.equal(fallbackLease.tier, "inline");
    fallbackLease.release();
    assert.equal(urls.active.has(lease.url), true);
    lease.release();
    assert.equal(urls.active.has(lease.url), false);

    // invalidateAsset removes remaining tiers for the same asset.
    assert.equal(store.invalidateAsset(compactDesc.assetKey), 1);
    assert.equal(store.has(IDENTITY_A, inlineDesc), false);
    assert.equal(store.has(IDENTITY_A, compactDesc), false);
    assert.equal(urls.active.size, 0);
  });

  test("scopes cache keys across environment, host instance, version, memberPath, and tier", () => {
    const d1 = resolveThumbnailDescriptor({
      attachment: ARTIFACT_BUNDLE,
      filePath: "a.png",
      mime: "image/png",
      tier: "compact",
    })!;
    const d2 = resolveThumbnailDescriptor({
      attachment: ARTIFACT_BUNDLE,
      filePath: "b.png",
      mime: "image/png",
      tier: "compact",
    })!;
    const d1Rev2 = resolveThumbnailDescriptor({
      attachment: { ...ARTIFACT_BUNDLE, revisionId: "99999999-9999-4999-8999-999999999999" },
      filePath: "a.png",
      mime: "image/png",
      tier: "compact",
    })!;

    assert.notEqual(thumbnailCacheKey(IDENTITY_A, d1), thumbnailCacheKey(IDENTITY_A_RESTARTED, d1));
    assert.notEqual(thumbnailCacheKey(IDENTITY_A, d1), thumbnailCacheKey(IDENTITY_B, d1));
    assert.notEqual(thumbnailCacheKey(IDENTITY_A, d1), thumbnailCacheKey(IDENTITY_A, d2));
    assert.notEqual(thumbnailCacheKey(IDENTITY_A, d1), thumbnailCacheKey(IDENTITY_A, d1Rev2));
    assert.notEqual(thumbnailCacheKey(IDENTITY_A, d1), thumbnailCacheKey(IDENTITY_A, { ...d1, tier: "inline" }));
  });
});

describe("resolveThumbnailAuthTransition", () => {
  test("preserves cache on same identity and transient reconnects; clears on identity change, revocation, or incompatible", () => {
    const initial = resolveThumbnailAuthTransition(null, {
      phase: "ready",
      environmentId: ENV_A,
      hostInstanceId: "host-1",
      hasReadPermission: true,
    });
    assert.deepEqual(initial, {
      action: "keep",
      canUseCache: true,
      activeIdentity: IDENTITY_A,
    });

    // Transient reconnect pauses warming while keeping cached thumbnails visible.
    const reconnecting = resolveThumbnailAuthTransition(IDENTITY_A, {
      phase: "reconnecting",
      environmentId: null,
      hostInstanceId: null,
      hasReadPermission: false,
    });
    assert.deepEqual(reconnecting, {
      action: "keep",
      canUseCache: false,
      activeIdentity: IDENTITY_A,
    });

    // Reconnect back to same environment + hostInstanceId keeps cache.
    const resumed = resolveThumbnailAuthTransition(IDENTITY_A, {
      phase: "ready",
      environmentId: ENV_A,
      hostInstanceId: "host-1",
      hasReadPermission: true,
    });
    assert.equal(resumed.action, "keep");
    assert.equal(resumed.canUseCache, true);

    // Host restart (new hostInstanceId) clears cache.
    const restarted = resolveThumbnailAuthTransition(IDENTITY_A, {
      phase: "ready",
      environmentId: ENV_A,
      hostInstanceId: "host-2",
      hasReadPermission: true,
    });
    assert.deepEqual(restarted, {
      action: "clear",
      canUseCache: true,
      activeIdentity: IDENTITY_A_RESTARTED,
    });

    // Environment switch clears cache.
    const envChanged = resolveThumbnailAuthTransition(IDENTITY_A, {
      phase: "ready",
      environmentId: "env-b",
      hostInstanceId: "host-1",
      hasReadPermission: true,
    });
    assert.equal(envChanged.action, "clear");
    assert.deepEqual(envChanged.activeIdentity, IDENTITY_B);

    // Read permission revoked clears cache and disables reuse.
    const revoked = resolveThumbnailAuthTransition(IDENTITY_A, {
      phase: "ready",
      environmentId: ENV_A,
      hostInstanceId: "host-1",
      hasReadPermission: false,
    });
    assert.deepEqual(revoked, {
      action: "clear",
      canUseCache: false,
      activeIdentity: null,
    });

    // Incompatible clears cache.
    const incompatible = resolveThumbnailAuthTransition(IDENTITY_A, {
      phase: "incompatible",
      environmentId: null,
      hostInstanceId: null,
      hasReadPermission: false,
    });
    assert.deepEqual(incompatible, {
      action: "clear",
      canUseCache: false,
      activeIdentity: null,
    });
  });
});

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

describe("createBoundedWorkQueue", () => {
  test("caps concurrency, deduplicates keys, and drops oldest queued items when flooded", async () => {
    const queue = createBoundedWorkQueue({ maxConcurrent: 2, maxQueued: 2 });
    const started: string[] = [];
    const resolvers = new Map<string, () => void>();
    const startNotifiers = new Map<string, () => void>();
    const startedGates = new Map<string, Promise<void>>();
    const waitStarted = (id: string) => {
      let gate = startedGates.get(id);
      if (!gate) {
        gate = new Promise<void>((resolve) => {
          startNotifiers.set(id, resolve);
        });
        startedGates.set(id, gate);
      }
      return gate;
    };
    const makeTask = (id: string) => () => {
      started.push(id);
      waitStarted(id);
      startNotifiers.get(id)!();
      return new Promise<void>((resolve) => {
        resolvers.set(id, resolve);
      });
    };

    assert.equal(queue.enqueue("a", makeTask("a")), true);
    assert.equal(queue.enqueue("b", makeTask("b")), true);
    // Duplicate of running key is ignored.
    assert.equal(queue.enqueue("a", makeTask("a")), false);
    // Queue c, d, then e -> maxQueued=2 drops oldest queued ("c") and keeps "d", "e".
    assert.equal(queue.enqueue("c", makeTask("c")), true);
    assert.equal(queue.enqueue("d", makeTask("d")), true);
    assert.equal(queue.enqueue("e", makeTask("e")), true);

    await Promise.all([waitStarted("a"), waitStarted("b")]);
    assert.deepEqual(started, ["a", "b"]);
    assert.deepEqual(queue.stats(), { running: 2, queued: 2 });

    resolvers.get("a")!();
    resolvers.get("b")!();
    await Promise.all([waitStarted("e"), waitStarted("d")]);

    // Newest queued ("e") and ("d") ran; dropped ("c") never started.
    assert.deepEqual(started, ["a", "b", "e", "d"]);
    resolvers.get("e")!();
    resolvers.get("d")!();
    await flushMicrotasks();
    assert.deepEqual(queue.stats(), { running: 0, queued: 0 });
  });
});
