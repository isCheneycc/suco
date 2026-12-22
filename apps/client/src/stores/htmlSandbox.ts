// Pure TS security contract, wrapper HTML builder, single-pass inline CSP hash extractor, and postMessage bridge
// validator for `HtmlSandboxSurface` (Intelligent UI L2 isolated preview over Host `PreviewServer`).
// Zero NSH / Node imports so QuickJS and `node:test` both execute the exact same validation logic.
import {
  PREVIEW_MESSAGE_MAX_BYTES,
  PreviewBridgeRequest,
  type PreviewGrant,
  type RpcParams,
} from "@suco/protocol/client";

/**
 * Non-routable RFC 2606 `.invalid` synthetic origin used as the `baseUrl` of the trusted outer host shell
 * inside `<WebView>`. Matches `PreviewServer`'s `frameOrigin` validation (`http(s)://[a-zA-Z0-9.-]+(?::\d+)?`)
 * and `apps/client/nsh.json` `capabilities.webview.hosts`, while staying cross-origin from the preview's
 * ephemeral `http://127.0.0.1:<port>` origin so the sandboxed iframe cannot touch the wrapper window.
 */
export const SANDBOX_FRAME_ORIGIN = "http://suco-preview.invalid";
export const SANDBOX_FRAME_BASE_URL = `${SANDBOX_FRAME_ORIGIN}/`;

/** Maximum automatic restarts after `ERR_NSH_WEBVIEW_TERMINATED` (consistent with `PdfViewer`). */
export const SANDBOX_MAX_CRASH_RETRIES = 2;
/** Load timeout for initial iframe document navigation before reporting a load error. */
export const SANDBOX_LOAD_TIMEOUT_MS = 30_000;
/** Protocol cap on `inlineScriptHashes` / `inlineStyleHashes` per `preview.createSession` call. */
export const SANDBOX_MAX_INLINE_HASHES = 32;
/** Skip scanning oversized HTML files for inline hashes to bound CPU/memory on the client. */
export const SANDBOX_MAX_HTML_SCAN_BYTES = 2 * 1024 * 1024;

const BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const ALLOWED_PREVIEW_ORIGIN_RE = /^http:\/\/127\.0\.0\.1:\d{1,5}$/;
const SAFE_SECRET_RE = /^[A-Za-z0-9_-]{16,128}$/;
const EXECUTABLE_SCRIPT_TYPES = new Set([
  "",
  "text/javascript",
  "application/javascript",
  "text/ecmascript",
  "application/ecmascript",
  "module",
  "importmap",
]);

/** Raw-text / RCDATA elements whose bodies must be skipped so embedded example tags are not hashed. */
const SKIP_RAW_ELEMENTS = ["textarea", "title", "noscript", "xmp", "iframe"] as const;

function bytesToBase64Url(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    out += BASE64URL_ALPHABET[a >> 2];
    out += BASE64URL_ALPHABET[((a & 3) << 4) | (b >> 4)];
    if (i + 1 < bytes.length) out += BASE64URL_ALPHABET[((b & 15) << 2) | (c >> 6)];
    if (i + 2 < bytes.length) out += BASE64URL_ALPHABET[c & 63];
  }
  return out;
}

/** Generates a 32-byte cryptographically random base64url secret (43 chars) using standard Web Crypto. */
export function generateSandboxSecret(): string {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

/** Escapes a JSON string for safe embedding inside an inline `<script>` tag. */
function escapeScriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

function escapeDoubleQuotedAttr(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function asciiLowerCode(code: number): number {
  return code >= 65 && code <= 90 ? code + 32 : code;
}

function isAsciiWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

function isAsciiTagBoundary(code: number | undefined): boolean {
  if (code === undefined) return false;
  return code === 62 || code === 47 || isAsciiWhitespace(code);
}

/** Pure ASCII case-insensitive prefix match without allocating or shifting Unicode code-unit indices (e.g. `İ`). */
function matchesAsciiTagName(source: string, offset: number, lowerTag: string): boolean {
  const end = offset + lowerTag.length;
  if (end > source.length) return false;
  for (let j = 0; j < lowerTag.length; j++) {
    if (asciiLowerCode(source.charCodeAt(offset + j)) !== lowerTag.charCodeAt(j)) return false;
  }
  return isAsciiTagBoundary(source.charCodeAt(end));
}

function asciiLowerString(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    out += code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : value[i]!;
  }
  return out;
}

function parseOpeningTagAttributes(attrSource: string): Map<string, string> {
  const attrs = new Map<string, string>();
  let i = 0;
  const len = attrSource.length;
  while (i < len) {
    while (i < len && (isAsciiWhitespace(attrSource.charCodeAt(i)) || attrSource.charCodeAt(i) === 47)) i++;
    if (i >= len || attrSource.charCodeAt(i) === 62) break;
    const nameStart = i;
    while (i < len) {
      const c = attrSource.charCodeAt(i);
      if (isAsciiWhitespace(c) || c === 61 || c === 47 || c === 62) break;
      i++;
    }
    const name = asciiLowerString(attrSource.slice(nameStart, i));
    while (i < len && isAsciiWhitespace(attrSource.charCodeAt(i))) i++;
    let value = "";
    if (i < len && attrSource.charCodeAt(i) === 61) {
      i++;
      while (i < len && isAsciiWhitespace(attrSource.charCodeAt(i))) i++;
      if (i < len && (attrSource.charCodeAt(i) === 34 || attrSource.charCodeAt(i) === 39)) {
        const quote = attrSource.charCodeAt(i);
        i++;
        const valStart = i;
        while (i < len && attrSource.charCodeAt(i) !== quote) i++;
        value = attrSource.slice(valStart, i);
        if (i < len) i++;
      } else {
        const valStart = i;
        while (i < len && !isAsciiWhitespace(attrSource.charCodeAt(i)) && attrSource.charCodeAt(i) !== 62) i++;
        value = attrSource.slice(valStart, i);
      }
    } else if (i === nameStart) {
      // Defensive forward progress guarantee if an unexpected non-whitespace delimiter appears.
      i++;
    }
    if (name) attrs.set(name, value);
  }
  return attrs;
}

function findTagEnd(html: string, start: number): number {
  let quote = 0;
  for (let i = start; i < html.length; i++) {
    const code = html.charCodeAt(i);
    if (quote !== 0) {
      if (code === quote) quote = 0;
      continue;
    }
    if (code === 34 || code === 39) {
      quote = code;
    } else if (code === 62) {
      return i;
    }
  }
  return -1;
}

/** Single-pass forward search for `</tagName...>` using pure ASCII comparison (no full-string `toLowerCase`). */
function findClosingRawTag(html: string, from: number, lowerTag: string): { start: number; end: number } | null {
  let pos = from;
  while (pos < html.length) {
    const lt = html.indexOf("<", pos);
    if (lt < 0) return null;
    if (html.charCodeAt(lt + 1) === 47 && matchesAsciiTagName(html, lt + 2, lowerTag)) {
      const closeGt = html.indexOf(">", lt + 2 + lowerTag.length);
      if (closeGt < 0) return null;
      return { start: lt, end: closeGt + 1 };
    }
    pos = lt + 1;
  }
  return null;
}

export interface ExtractedInlineBlocks {
  readonly scripts: string[];
  readonly styles: string[];
  readonly scriptsTruncated: boolean;
  readonly stylesTruncated: boolean;
}

/**
 * Single-pass O(N) ASCII case-insensitive scanner extracting unique inline `<script>` (executable, no `src`,
 * including `module` and `importmap`) and `<style>` bodies from an HTML document.
 * - Never calls `toLowerCase()` on the whole document (immune to O(N^2) rescanning and Turkish `İ` index drift).
 * - Skips HTML comments (`<!-- ... -->`) and raw/RCDATA text elements (`textarea`, `title`, `noscript`, `xmp`,
 *   `iframe`, `plaintext`).
 * - Normalizes `\r\n`/`\r` to `\n` per CSP hashing rules and deduplicates scripts and styles independently up to
 *   `SANDBOX_MAX_INLINE_HASHES` (32), flagging `scriptsTruncated` / `stylesTruncated` only when distinct entries
 *   exceed 32.
 */
export function extractInlineBlocks(html: string): ExtractedInlineBlocks {
  const scripts: string[] = [];
  const styles: string[] = [];
  const seenScripts = new Set<string>();
  const seenStyles = new Set<string>();
  let scriptsTruncated = false;
  let stylesTruncated = false;
  let i = 0;

  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt < 0) break;

    if (html.startsWith("<!--", lt)) {
      const commentEnd = html.indexOf("-->", lt + 4);
      if (commentEnd < 0) break;
      i = commentEnd + 3;
      continue;
    }

    // `<plaintext>` consumes the remainder of the document as raw text.
    if (matchesAsciiTagName(html, lt + 1, "plaintext")) break;

    // Skip non-executing raw/RCDATA text containers (`<textarea>`, `<title>`, `<noscript>`, `<xmp>`, `<iframe>`).
    let skippedRaw: string | null = null;
    for (const rawTag of SKIP_RAW_ELEMENTS) {
      if (matchesAsciiTagName(html, lt + 1, rawTag)) {
        skippedRaw = rawTag;
        break;
      }
    }
    if (skippedRaw !== null) {
      const openEnd = findTagEnd(html, lt + 1 + skippedRaw.length);
      if (openEnd < 0) break;
      const close = findClosingRawTag(html, openEnd + 1, skippedRaw);
      if (!close) break;
      i = close.end;
      continue;
    }

    let tag: "script" | "style" | null = null;
    if (matchesAsciiTagName(html, lt + 1, "script")) tag = "script";
    else if (matchesAsciiTagName(html, lt + 1, "style")) tag = "style";

    if (!tag) {
      i = lt + 1;
      continue;
    }

    const openEnd = findTagEnd(html, lt + 1 + tag.length);
    if (openEnd < 0) break;
    const rawAttrs = html.slice(lt + 1 + tag.length, openEnd);
    const selfClosing = rawAttrs.trimEnd().endsWith("/");
    if (selfClosing) {
      i = openEnd + 1;
      continue;
    }

    const close = findClosingRawTag(html, openEnd + 1, tag);
    if (!close) break;

    const body = html.slice(openEnd + 1, close.start).replace(/\r\n?/g, "\n");
    if (body.length > 0) {
      if (tag === "style") {
        if (!seenStyles.has(body)) {
          if (styles.length < SANDBOX_MAX_INLINE_HASHES) {
            seenStyles.add(body);
            styles.push(body);
          } else {
            stylesTruncated = true;
          }
        }
      } else {
        const attrs = parseOpeningTagAttributes(rawAttrs);
        const typeParam = asciiLowerString((attrs.get("type") ?? "").split(";", 1)[0]!.trim());
        if (!attrs.has("src") && EXECUTABLE_SCRIPT_TYPES.has(typeParam)) {
          if (!seenScripts.has(body)) {
            if (scripts.length < SANDBOX_MAX_INLINE_HASHES) {
              seenScripts.add(body);
              scripts.push(body);
            } else {
              scriptsTruncated = true;
            }
          }
        }
      }
    }

    i = close.end;
  }

  return { scripts, styles, scriptsTruncated, stylesTruncated };
}

/** Computes lowercase 64-hex SHA-256 of UTF-8 `text` (matches `preview.createSession` inline hash format). */
export async function sha256Hex(text: string): Promise<string> {
  const encoded = new TextEncoder().encode(text);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", encoded);
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

export type SandboxInlineHashStatus = "ok" | "truncated" | "oversized";

export interface InlineCspHashResult {
  readonly inlineScriptHashes: string[];
  readonly inlineStyleHashes: string[];
  readonly scriptsTruncated: boolean;
  readonly stylesTruncated: boolean;
  readonly status: SandboxInlineHashStatus;
}

/** Computes deduplicated SHA-256 inline CSP hashes for entry HTML `<script>` and `<style>` blocks (max 32 each). */
export async function extractInlineHashes(html: string): Promise<InlineCspHashResult> {
  const { scripts, styles, scriptsTruncated, stylesTruncated } = extractInlineBlocks(html);
  const [inlineScriptHashes, inlineStyleHashes] = await Promise.all([
    Promise.all(scripts.map(sha256Hex)),
    Promise.all(styles.map(sha256Hex)),
  ]);
  return {
    inlineScriptHashes,
    inlineStyleHashes,
    scriptsTruncated,
    stylesTruncated,
    status: scriptsTruncated || stylesTruncated ? "truncated" : "ok",
  };
}

export interface SandboxWrapperParams {
  readonly entryUrl: string;
  readonly previewOrigin: string;
  readonly previewSessionId: string;
  readonly nonce: string;
  readonly allowedActions: readonly string[];
  readonly hostProof: string;
  readonly cspNonce: string;
  readonly frameOrigin?: string;
}

/**
 * Builds the minimal trusted host wrapper HTML that embeds the Host `PreviewServer` entry URL inside a
 * sandboxed `<iframe>`. Keeps `channelId` completely out of the WebView: only `previewSessionId` and `nonce`
 * are passed to the iframe on `load` (targeted exclusively to `previewOrigin`), and wrapper↔native messages
 * are authenticated with a separate `hostProof` never exposed to the iframe.
 */
export function buildSandboxWrapperHtml(params: SandboxWrapperParams): string {
  const frameOrigin = params.frameOrigin ?? SANDBOX_FRAME_ORIGIN;
  if (!ALLOWED_PREVIEW_ORIGIN_RE.test(params.previewOrigin)) {
    throw new Error("invalid preview origin");
  }
  const expectedPrefix = `${params.previewOrigin}/p/${params.previewSessionId}/`;
  if (!params.entryUrl.startsWith(expectedPrefix)) {
    throw new Error("preview entryUrl does not match preview origin and session");
  }
  if (!SAFE_SECRET_RE.test(params.cspNonce) || !SAFE_SECRET_RE.test(params.hostProof)) {
    throw new Error("invalid sandbox wrapper secret");
  }

  const configJson = escapeScriptJson({
    previewOrigin: params.previewOrigin,
    previewSessionId: params.previewSessionId,
    nonce: params.nonce,
    allowedActions: [...params.allowedActions],
    hostProof: params.hostProof,
    frameOrigin,
    maxBytes: PREVIEW_MESSAGE_MAX_BYTES,
  });

  const csp = [
    "default-src 'none'",
    `frame-src ${params.previewOrigin}`,
    `script-src 'nonce-${params.cspNonce}'`,
    `style-src 'nonce-${params.cspNonce}'`,
    "base-uri 'none'",
    "form-action 'none'",
    "object-src 'none'",
    "connect-src 'none'",
  ].join("; ");

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${escapeDoubleQuotedAttr(csp)}">
<style nonce="${params.cspNonce}">
html, body, iframe {
  margin: 0;
  padding: 0;
  width: 100%;
  height: 100%;
  border: 0;
  display: block;
  overflow: hidden;
  background: transparent;
}
</style>
</head>
<body>
<iframe id="suco-preview-frame" src="${escapeDoubleQuotedAttr(params.entryUrl)}" sandbox="allow-scripts allow-same-origin" referrerpolicy="no-referrer"></iframe>
<script nonce="${params.cspNonce}">
(function () {
  var CFG = ${configJson};
  var iframe = document.getElementById("suco-preview-frame");
  function postNative(payload) {
    if (window.nsh && typeof window.nsh.postMessage === "function") {
      window.nsh.postMessage(JSON.stringify(payload));
    }
  }
  if (iframe) {
    iframe.addEventListener("load", function () {
      postNative({ type: "frame_loaded", hostProof: CFG.hostProof });
      try {
        if (iframe.contentWindow) {
          iframe.contentWindow.postMessage(
            {
              type: "suco:preview:init",
              previewSessionId: CFG.previewSessionId,
              nonce: CFG.nonce,
              allowedActions: CFG.allowedActions,
              hostOrigin: CFG.frameOrigin,
            },
            CFG.previewOrigin
          );
        }
      } catch (_err) {}
    });
  }
  window.addEventListener("message", function (event) {
    if (iframe && event.source === iframe.contentWindow) {
      if (event.origin !== CFG.previewOrigin) return;
      if (!event.data || typeof event.data !== "object" || Array.isArray(event.data)) return;
      var serialized;
      try {
        serialized = JSON.stringify(event.data);
      } catch (_err) {
        return;
      }
      if (!serialized || serialized.length > CFG.maxBytes) {
        var reqId = typeof event.data.requestId === "string" ? event.data.requestId : null;
        if (reqId && iframe.contentWindow) {
          iframe.contentWindow.postMessage(
            { type: "suco:preview:response", requestId: reqId, ok: false, error: "message_too_large" },
            CFG.previewOrigin
          );
        }
        return;
      }
      postNative({
        type: "bridge_request",
        hostProof: CFG.hostProof,
        origin: event.origin,
        request: event.data,
      });
      return;
    }
    if (typeof event.data !== "string") return;
    var msg;
    try {
      msg = JSON.parse(event.data);
    } catch (_err) {
      return;
    }
    if (!msg || typeof msg !== "object" || msg.hostProof !== CFG.hostProof) return;
    if (msg.type === "bridge_response" && iframe && iframe.contentWindow) {
      var reply = {
        type: "suco:preview:response",
        requestId: msg.requestId,
        ok: Boolean(msg.ok),
      };
      if (msg.ok) reply.response = msg.response;
      else reply.error = msg.error;
      iframe.contentWindow.postMessage(reply, CFG.previewOrigin);
    }
  });
  postNative({ type: "shell_ready", hostProof: CFG.hostProof });
})();
</script>
</body>
</html>`;
}

export type BridgeRejectReason =
  | "invalid_origin"
  | "invalid_payload"
  | "invalid_session"
  | "invalid_nonce"
  | "action_not_allowed"
  | "message_too_large";

export type SandboxHostMessage =
  | { readonly type: "shell_ready" }
  | { readonly type: "frame_loaded" }
  | { readonly type: "bridge_request"; readonly envelope: RpcParams<"preview.bridgeAction"> }
  | { readonly type: "bridge_rejected"; readonly requestId: string | null; readonly reason: BridgeRejectReason };

function extractRequestId(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const id = (value as Record<string, unknown>).requestId;
  return typeof id === "string" && id.length > 0 && id.length <= 200 ? id : null;
}

const MAX_RAW_WRAPPER_BYTES = PREVIEW_MESSAGE_MAX_BYTES + 2048;

/**
 * Validates raw `onMessage` data arriving from the trusted wrapper WebView:
 * 1. Verifies byte size bounds and wrapper-only `hostProof` (rejects forged subframe messages silently).
 * 2. For `bridge_request`, validates exact `origin`, `PreviewBridgeRequest` schema, `previewSessionId`,
 *    `nonce`, and `allowedActions` whitelist, then attaches native-only `channelId` to produce a Host-ready
 *    `preview.bridgeAction` envelope.
 */
export function parseSandboxHostMessage(
  rawData: string,
  expected: { readonly grant: PreviewGrant; readonly hostProof: string },
): SandboxHostMessage | null {
  if (rawData.length > MAX_RAW_WRAPPER_BYTES) return null;
  const encoder = new TextEncoder();
  if (encoder.encode(rawData).length > MAX_RAW_WRAPPER_BYTES) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawData);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;

  const record = parsed as Record<string, unknown>;
  if (typeof record.hostProof !== "string" || record.hostProof !== expected.hostProof) return null;

  if (record.type === "shell_ready") return { type: "shell_ready" };
  if (record.type === "frame_loaded") return { type: "frame_loaded" };
  if (record.type !== "bridge_request") return null;

  const requestId = extractRequestId(record.request);
  if (typeof record.origin !== "string" || record.origin !== expected.grant.session.origin) {
    return { type: "bridge_rejected", requestId, reason: "invalid_origin" };
  }

  let serializedRequest: string;
  try {
    serializedRequest = JSON.stringify(record.request);
  } catch {
    return { type: "bridge_rejected", requestId, reason: "invalid_payload" };
  }
  if (!serializedRequest || encoder.encode(serializedRequest).length > PREVIEW_MESSAGE_MAX_BYTES) {
    return { type: "bridge_rejected", requestId, reason: "message_too_large" };
  }

  const req = PreviewBridgeRequest.safeParse(record.request);
  if (!req.success) {
    return { type: "bridge_rejected", requestId, reason: "invalid_payload" };
  }
  if (req.data.previewSessionId !== expected.grant.session.id) {
    return { type: "bridge_rejected", requestId: req.data.requestId, reason: "invalid_session" };
  }
  if (req.data.nonce !== expected.grant.nonce) {
    return { type: "bridge_rejected", requestId: req.data.requestId, reason: "invalid_nonce" };
  }
  if (!expected.grant.session.allowedActions.includes(req.data.action)) {
    return { type: "bridge_rejected", requestId: req.data.requestId, reason: "action_not_allowed" };
  }

  return {
    type: "bridge_request",
    envelope: {
      origin: expected.grant.session.origin,
      channelId: expected.grant.channelId,
      request: req.data,
    },
  };
}

/** Formats a native-to-wrapper reply carrying `hostProof` (never leaks `channelId`). */
export function formatSandboxBridgeReply(
  hostProof: string,
  requestId: string,
  outcome: { readonly ok: true; readonly response: unknown } | { readonly ok: false; readonly error: string },
): string {
  return JSON.stringify(
    outcome.ok
      ? { type: "bridge_response", hostProof, requestId, ok: true, response: outcome.response }
      : { type: "bridge_response", hostProof, requestId, ok: false, error: outcome.error },
  );
}

/**
 * Computes milliseconds until proactive session renewal (1s before expiry, or remaining when <5s remain).
 * Returns `null` if the grant has already expired.
 */
export function nextSandboxRenewalDelayMs(expiresAt: number, now: number): number | null {
  if (!Number.isFinite(expiresAt) || !Number.isFinite(now)) return null;
  const remaining = expiresAt - now;
  if (remaining <= 0) return null;
  return remaining < 5_000 ? remaining : remaining - 1_000;
}

export function canRetrySandboxCrash(crashCount: number): boolean {
  return crashCount < SANDBOX_MAX_CRASH_RETRIES;
}

export type WebViewErrorAction = "restart" | "unavailable" | "toast_blocked" | "fail";

/** Classifies a `<WebView onError>` event into its recovery action. */
export function classifySandboxWebViewError(code: string | undefined, loaded: boolean): WebViewErrorAction {
  if (code === "ERR_NSH_WEBVIEW_TERMINATED") return "restart";
  if (code === "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM") return "unavailable";
  if (code === "ERR_ACCESS_DENIED" && loaded) return "toast_blocked";
  return "fail";
}
