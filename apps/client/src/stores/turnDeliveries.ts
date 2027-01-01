// Pure per-turn delivery projection merging & deduplication helpers (zero NSH imports).
import {
  assetIdentityOf,
  type InlineAssetBinding,
  type Item,
  type ResourceRef,
  TURN_DELIVERIES_MAX,
  type Turn,
  type TurnDeliveries,
  type TurnDelivery,
} from "@suco/protocol/client";

type ArtifactDeliveryItem = Extract<Item, { kind: "artifact_delivery" }>;

const EMPTY_DELIVERIES: readonly TurnDelivery[] = [];
const EMPTY_RESOURCES: readonly ResourceRef[] = [];

const artifactPairKey = (artifactId: string, revisionId: string) => `${artifactId}\0${revisionId}`;

function compareDeliveryOrder(a: TurnDelivery, b: TurnDelivery): number {
  if (a.deliveryOrdinal !== b.deliveryOrdinal) return a.deliveryOrdinal - b.deliveryOrdinal;
  return a.artifactId < b.artifactId ? -1 : a.artifactId > b.artifactId ? 1 : 0;
}

function deliveryWatermark(d: TurnDeliveries): { maxOrdinal: number; count: number; revisions: number } {
  let maxOrdinal = 0;
  let revisions = 0;
  for (const item of d.items) {
    if (item.deliveryOrdinal > maxOrdinal) maxOrdinal = item.deliveryOrdinal;
    revisions += item.revisionCount;
  }
  return { maxOrdinal, count: d.items.length, revisions };
}

function compareWatermark(
  a: { maxOrdinal: number; count: number; revisions: number },
  b: { maxOrdinal: number; count: number; revisions: number },
): number {
  if (a.maxOrdinal !== b.maxOrdinal) return a.maxOrdinal - b.maxOrdinal;
  if (a.count !== b.count) return a.count - b.count;
  return a.revisions - b.revisions;
}

/**
 * Idempotently merges a live `artifact_delivery` item into a turn's bounded `TurnDeliveries` projection:
 * - Same `(artifactId, revisionId, deliveryOrdinal)` is strictly idempotent (returns `current` unchanged).
 * - Newer delivery of an existing `artifactId` folds in place to the latest revision, keeps `items` ordered by
 *   `deliveryOrdinal ASC`, and increments `revisionCount` when `revisionId` changes.
 * - New `artifactId` appends in `deliveryOrdinal ASC` order and caps `items` at `TURN_DELIVERIES_MAX`.
 * - Only increments `total` while untruncated (`total === items.length`); once truncated (`total > items.length`),
 *   unlisted deliveries wait for the Host's authoritative `turnDeliveries` snapshot so revisions of overflowed
 *   artifacts never inflate `total`.
 */
export function mergeTurnDelivery(current: TurnDeliveries | undefined, item: ArtifactDeliveryItem): TurnDeliveries {
  const ref = item.resources[0];
  const deliveredAt = item.updatedAt;
  const items = current?.items ?? [];
  const total = current?.total ?? items.length;

  const existingIdx = items.findIndex((entry) => entry.artifactId === ref.artifactId);
  if (existingIdx >= 0) {
    const existing = items[existingIdx]!;
    if (existing.revisionId === ref.revisionId && existing.deliveryOrdinal === item.ordinal) {
      return current!;
    }
    const isUpdate =
      item.ordinal > existing.deliveryOrdinal ||
      (ref.revisionId !== existing.revisionId && item.ordinal >= existing.deliveryOrdinal);
    if (!isUpdate) {
      return current!;
    }
    const updated: TurnDelivery = {
      artifactId: ref.artifactId,
      revisionId: ref.revisionId,
      ref,
      deliveryOrdinal: item.ordinal,
      deliveredAt: Math.max(existing.deliveredAt, deliveredAt),
      revisionCount: ref.revisionId !== existing.revisionId ? existing.revisionCount + 1 : existing.revisionCount,
    };
    const nextItems = items.slice();
    nextItems[existingIdx] = updated;
    nextItems.sort(compareDeliveryOrder);
    return { items: nextItems, total };
  }

  const created: TurnDelivery = {
    artifactId: ref.artifactId,
    revisionId: ref.revisionId,
    ref,
    deliveryOrdinal: item.ordinal,
    deliveredAt,
    revisionCount: 1,
  };
  const nextTotal = total > items.length ? total : total + 1;
  const nextItems = [...items, created].toSorted(compareDeliveryOrder).slice(0, TURN_DELIVERIES_MAX);
  if (
    current &&
    nextTotal === current.total &&
    nextItems.length === items.length &&
    nextItems.every((entry, idx) => entry === items[idx])
  ) {
    return current;
  }
  return { items: nextItems, total: nextTotal };
}

/**
 * Merges two `TurnDeliveries` projections for the same turn (e.g., when prepending an older history page
 * whose DB-projected `deliveries` may complement or match an already-loaded live turn). Preserves the more
 * complete entry per `artifactId`, adopts `total` from the snapshot with the higher watermark (highest
 * `deliveryOrdinal`, then more items, then higher revision sum; ties prefer `incoming`) so stale inflated
 * counts never stick, and keeps the exact `current` reference when `incoming` adds no new info.
 */
export function mergeTurnDeliveries(
  current: TurnDeliveries | undefined,
  incoming: TurnDeliveries | undefined,
): TurnDeliveries | undefined {
  if (!incoming) return current;
  if (!current) return incoming;

  const byArtifact = new Map<string, TurnDelivery>();
  for (const entry of current.items) byArtifact.set(entry.artifactId, entry);

  let changed = false;
  for (const candidate of incoming.items) {
    const existing = byArtifact.get(candidate.artifactId);
    if (!existing) {
      byArtifact.set(candidate.artifactId, candidate);
      changed = true;
      continue;
    }
    const preferCandidate =
      candidate.deliveryOrdinal > existing.deliveryOrdinal ||
      (candidate.deliveryOrdinal === existing.deliveryOrdinal && candidate.revisionCount > existing.revisionCount);
    const nextRevisionCount = Math.max(existing.revisionCount, candidate.revisionCount);
    const nextDeliveredAt = Math.max(existing.deliveredAt, candidate.deliveredAt);
    if (preferCandidate) {
      byArtifact.set(candidate.artifactId, {
        ...candidate,
        revisionCount: nextRevisionCount,
        deliveredAt: nextDeliveredAt,
      });
      changed = true;
    } else if (nextRevisionCount !== existing.revisionCount || nextDeliveredAt !== existing.deliveredAt) {
      byArtifact.set(candidate.artifactId, {
        ...existing,
        revisionCount: nextRevisionCount,
        deliveredAt: nextDeliveredAt,
      });
      changed = true;
    }
  }

  const authoritativeTotal =
    compareWatermark(deliveryWatermark(incoming), deliveryWatermark(current)) >= 0 ? incoming.total : current.total;
  const nextTotal = Math.max(authoritativeTotal, byArtifact.size);
  if (!changed && nextTotal === current.total) return current;

  const nextItems = changed
    ? [...byArtifact.values()].toSorted(compareDeliveryOrder).slice(0, TURN_DELIVERIES_MAX)
    : current.items;
  return { items: nextItems, total: nextTotal };
}

/**
 * Returns the turn deliveries that should be displayed in the turn-end automatic delivery bar:
 * `turn.deliveries.items` minus formal artifact entries already interactively presented in `finalReply`.
 *
 * Strict equivalence rule:
 * - On v57 assistant messages (`finalReply.presentedAssets !== undefined`), only `finalReply.resources[idx]`
 *   referenced by `presentedAssets` (interactive Markdown link/image destinations) can hide a delivery;
 *   bare prose references or link labels never suppress the delivery bar.
 * - On pre-v57 messages (`finalReply.presentedAssets === undefined`), falls back to scanning `finalReply.resources`.
 * - Only non-member `artifact_revision` refs (`!ref.memberPath`) matching exact `(artifactId, revisionId)` hide a
 *   delivery.
 * - Never compares by `imageIdentityOf` (two distinct artifacts with identical bytes are never collapsed).
 * - Member-path links, broken prose links, unauthorized links, code-block text, and commentary citations never hide
 *   formal turn deliverables.
 */
export function visibleTurnDeliveries(
  turn: Turn,
  finalReply?: {
    readonly resources?: readonly ResourceRef[];
    readonly presentedAssets?: readonly number[];
  } | null,
): readonly TurnDelivery[] {
  const items = turn.deliveries?.items;
  if (!items || items.length === 0) return EMPTY_DELIVERIES;
  const replyResources = finalReply?.resources;
  if (!replyResources || replyResources.length === 0) return items;

  const presented = new Set<string>();
  const presentedIndices = finalReply?.presentedAssets;
  if (presentedIndices !== undefined) {
    for (const idx of presentedIndices) {
      const ref = replyResources[idx];
      if (ref && ref.kind === "artifact_revision" && !ref.memberPath) {
        presented.add(artifactPairKey(ref.artifactId, ref.revisionId));
      }
    }
  } else {
    for (const ref of replyResources) {
      if (ref.kind === "artifact_revision" && !ref.memberPath) {
        presented.add(artifactPairKey(ref.artifactId, ref.revisionId));
      }
    }
  }
  if (presented.size === 0) return items;

  const visible = items.filter((d) => !presented.has(artifactPairKey(d.artifactId, d.revisionId)));
  return visible.length === items.length ? items : visible;
}

/**
 * Returns explicit shared attachments for an incoming message bubble, subtracting items already bound as
 * interactive Markdown links/images (`binding.interactive !== false`) via `inlineAssets` as equivalent non-member
 * entries (matching `assetIdentityOf(ref)` or non-member `artifact_revision` `(artifactId, revisionId)`).
 * Bare prose / link-label bindings (`interactive: false`) and member-path inline links never hide top-level
 * attachments, and `imageIdentityOf` is never used.
 */
export function visibleIncomingAttachments(
  resources: readonly ResourceRef[],
  inlineAssets?: readonly InlineAssetBinding[],
): readonly ResourceRef[] {
  if (resources.length === 0) return EMPTY_RESOURCES;
  if (!inlineAssets || inlineAssets.length === 0) return resources;

  const inlineNonArtifactIdentities = new Set<string>();
  const inlineArtifactPairs = new Set<string>();
  for (const binding of inlineAssets) {
    if (binding.interactive === false) continue;
    const { ref } = binding;
    if (ref.kind === "artifact_revision") {
      if (ref.memberPath) continue;
      inlineArtifactPairs.add(artifactPairKey(ref.artifactId, ref.revisionId));
    } else {
      inlineNonArtifactIdentities.add(assetIdentityOf(ref));
    }
  }
  if (inlineNonArtifactIdentities.size === 0 && inlineArtifactPairs.size === 0) return resources;

  const visible = resources.filter((ref) => {
    if (ref.kind === "artifact_revision") {
      return ref.memberPath !== undefined || !inlineArtifactPairs.has(artifactPairKey(ref.artifactId, ref.revisionId));
    }
    return !inlineNonArtifactIdentities.has(assetIdentityOf(ref));
  });
  return visible.length === resources.length ? resources : visible;
}
