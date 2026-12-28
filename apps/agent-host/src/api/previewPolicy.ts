// Pure content-policy module for Host-managed HTML artifact previews (`PreviewServer`).
// Keeps session capability classification, CSP construction, SVG image gating, and response header
// decisions side-effect-free so `PreviewServer` only handles lifecycle, auth, storage, and streaming.
import { invalid } from "../resources/model.ts";

/**
 * Preview sessions operate in one of two mutually exclusive policy modes:
 * - `"offline"`: zero host business bridge actions (`allowedActions` is empty); allows rich offline
 *   interactive HTML (inline scripts/events/styles, data:/blob: images, same-bundle fetch & HTML pages)
 *   while maintaining strict origin, network, eval, form, popup, frame, and top-navigation isolation.
 * - `"bridged"`: explicit host business bridge capabilities (`allowedActions` is non-empty); enforces
 *   strict no-inline, no-connect, same-origin-only CSP.
 */
export type PreviewPolicyMode = "offline" | "bridged";

export interface PreviewSessionPolicy {
  readonly mode: PreviewPolicyMode;
  readonly frameOrigin: string | undefined;
  readonly framed: boolean;
  /** Default strict CSP for non-HTML static subresources and error responses. */
  readonly defaultCsp: string;
  /** Document CSP applied consistently to all authorized HTML pages in the bundle (entry and subpages). */
  readonly htmlCsp: string;
}

export interface PreviewResourceInput {
  readonly session: PreviewSessionPolicy;
  readonly path: string;
  readonly mime: string;
  readonly secFetchDest: string | undefined;
  readonly secFetchMode: string | undefined;
  readonly secFetchSite?: string | undefined;
}

export type PreviewResourceDecision =
  | { readonly allow: false; readonly status: 403; readonly message: string }
  | {
      readonly allow: true;
      readonly contentType: string;
      readonly csp: string;
      readonly allowRange: boolean;
    };

const NON_EXECUTING_BASE_CSP = [
  "sandbox",
  "default-src 'none'",
  "script-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "object-src 'none'",
  "frame-ancestors 'none'",
] as const;

/** Strict non-executing CSP for non-HTML subresources and fallback responses. */
export const STATIC_RESOURCE_CSP = NON_EXECUTING_BASE_CSP.join("; ");

/**
 * Non-executing CSP for same-bundle SVG assets served strictly for image usage (`Sec-Fetch-Dest: image`).
 * Permits internal SVG `<style>` / `style="..."` and embedded `data:` rasters while keeping `sandbox`
 * (opaque origin, no scripts) and blocking all scripts, network loads, frames, and top-level embedding.
 */
export const SVG_IMAGE_CSP = [...NON_EXECUTING_BASE_CSP, "style-src 'unsafe-inline'", "img-src data:"].join("; ");

const COMMON_DOCUMENT_CSP = [
  "sandbox allow-scripts allow-same-origin",
  "default-src 'none'",
  "form-action 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "child-src 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
] as const;

const MODE_DOCUMENT_CSP: Record<PreviewPolicyMode, readonly string[]> = {
  offline: [
    "connect-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
  ],
  bridged: ["connect-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self'", "font-src 'self'"],
};

const STATIC_MIME_TYPES = new Set([
  "text/css",
  "text/javascript",
  "application/javascript",
  "application/json",
  "text/plain",
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "font/woff",
  "font/woff2",
]);

const NO_RANGE_MIME_TYPES = new Set(["text/html", "text/css", "text/javascript", "application/javascript"]);

export function normalizeMediaType(mime: string): string {
  return mime.split(";", 1)[0]!.trim().toLowerCase();
}

/** Extracts a single normalized header value, rejecting duplicate header arrays. */
export function singleHeader(value: string | string[] | undefined): string | undefined {
  return typeof value === "string" ? value.trim().toLowerCase() : undefined;
}

/**
 * Hard structural mutual exclusion between offline inline preview and bridge capabilities:
 * only a zero-action session may enter `"offline"` mode; any granted bridge action forces `"bridged"`.
 */
export function resolvePreviewPolicyMode(allowedActions: readonly string[]): PreviewPolicyMode {
  return allowedActions.length === 0 ? "offline" : "bridged";
}

export function validateFrameOrigin(frameOrigin: string | undefined): string | undefined {
  if (frameOrigin === undefined) return undefined;
  const url = URL.parse(frameOrigin);
  if (
    !url ||
    url.origin !== frameOrigin ||
    !["https:", "http:"].includes(url.protocol) ||
    !/^https?:\/\/[a-zA-Z0-9.-]+(?::\d+)?$/.test(frameOrigin)
  ) {
    invalid("invalid frame origin");
  }
  return frameOrigin;
}

function buildDocumentCsp(mode: PreviewPolicyMode, frameOrigin: string | undefined): string {
  return [...COMMON_DOCUMENT_CSP, `frame-ancestors ${frameOrigin ?? "'none'"}`, ...MODE_DOCUMENT_CSP[mode]].join("; ");
}

export function createPreviewSessionPolicy(
  allowedActions: readonly string[],
  frameOrigin?: string,
): PreviewSessionPolicy {
  const validatedOrigin = validateFrameOrigin(frameOrigin);
  const mode = resolvePreviewPolicyMode(allowedActions);
  return {
    mode,
    frameOrigin: validatedOrigin,
    framed: validatedOrigin !== undefined,
    defaultCsp: STATIC_RESOURCE_CSP,
    htmlCsp: buildDocumentCsp(mode, validatedOrigin),
  };
}

function isNonNavigationRead(dest: string | undefined, mode: string | undefined): boolean {
  return (dest === undefined || dest === "empty") && (mode === "cors" || mode === "same-origin");
}

function isImageSubresourceRequest(
  dest: string | undefined,
  mode: string | undefined,
  site: string | undefined,
): boolean {
  return (
    dest === "image" &&
    (mode === "no-cors" || mode === "cors" || mode === "same-origin") &&
    (site === undefined || site === "same-origin")
  );
}

function isSvgAsset(path: string, mime: string): boolean {
  if (mime === "image/svg+xml") return true;
  return (mime === "application/xml" || mime === "text/xml") && path.toLowerCase().endsWith(".svg");
}

/**
 * Evaluates a single authorized manifest resource request against the session's policy and fetch metadata.
 * - `text/html` (entry and same-bundle HTML pages): requires trusted iframe navigation or non-navigation fetch read;
 *   returns the session's consistent `htmlCsp` with range disabled.
 * - SVG (`image/svg+xml`, or `.svg` stored as `application/xml` / `text/xml` by `artifactImport`):
 *   served as `image/svg+xml` ONLY for same-origin image requests (`Sec-Fetch-Dest: image`) with non-executing
 *   `SVG_IMAGE_CSP` and range disabled; non-navigation `fetch()` reads receive raw `application/octet-stream` bytes;
 *   all navigational or metadata-less requests are rejected (`403`), leaving XML decoding to the browser's image loader.
 * - All other files: served with allowlisted static MIME or `application/octet-stream` and `STATIC_RESOURCE_CSP`.
 */
export function evaluatePreviewResource(input: PreviewResourceInput): PreviewResourceDecision {
  const mime = normalizeMediaType(input.mime);

  if (mime === "text/html") {
    const trustedFrameNav =
      input.session.framed && input.secFetchDest === "iframe" && input.secFetchMode === "navigate";
    if (!trustedFrameNav && !isNonNavigationRead(input.secFetchDest, input.secFetchMode)) {
      return { allow: false, status: 403, message: "preview requires a trusted frame" };
    }
    return {
      allow: true,
      contentType: "text/html",
      csp: input.session.htmlCsp,
      allowRange: false,
    };
  }

  if (isSvgAsset(input.path, mime)) {
    if (isImageSubresourceRequest(input.secFetchDest, input.secFetchMode, input.secFetchSite)) {
      return {
        allow: true,
        contentType: "image/svg+xml",
        csp: SVG_IMAGE_CSP,
        allowRange: false,
      };
    }
    if (isNonNavigationRead(input.secFetchDest, input.secFetchMode)) {
      return {
        allow: true,
        contentType: "application/octet-stream",
        csp: STATIC_RESOURCE_CSP,
        allowRange: false,
      };
    }
    return { allow: false, status: 403, message: "svg preview is restricted to image usage" };
  }

  return {
    allow: true,
    contentType: STATIC_MIME_TYPES.has(mime) ? mime : "application/octet-stream",
    csp: STATIC_RESOURCE_CSP,
    allowRange: !NO_RANGE_MIME_TYPES.has(mime),
  };
}
