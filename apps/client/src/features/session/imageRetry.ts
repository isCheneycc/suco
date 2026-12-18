import type { ContentTarget } from "@suco/protocol";

export interface ImageRequest {
  asset: string;
  endpoint: { port: number };
  attempt: number;
  live: ContentTarget["live"];
  filePath: string | undefined;
}

export type GrantedImage = ImageRequest & { valid: () => boolean; expiresAt: number };

function sameLive(a: ImageRequest["live"], b: ImageRequest["live"]) {
  if (!a || !b) return a === b;
  if (a.revision !== b.revision) return false;
  return "workspaceId" in a
    ? "workspaceId" in b && a.workspaceId === b.workspaceId
    : "threadId" in b && a.threadId === b.threadId;
}

/** Each welcome publishes a fresh endpoint object, even when the Host keeps its port. */
export function canKeepImage(previous: GrantedImage, next: ImageRequest, failure: string | null, now: number) {
  return (
    failure === null &&
    previous.valid() &&
    previous.expiresAt > now &&
    previous.endpoint === next.endpoint &&
    previous.asset === next.asset &&
    previous.attempt === next.attempt &&
    previous.filePath === next.filePath &&
    sameLive(previous.live, next.live)
  );
}

/** Drop just this load's error. An object URL belongs to a local draft, not to the Host ticket cache. */
export function clearImageFailure(failures: ReadonlyMap<string, string>, url: string | null) {
  if (url === null || !failures.has(url)) return failures;
  const next = new Map(failures);
  next.delete(url);
  return next;
}
