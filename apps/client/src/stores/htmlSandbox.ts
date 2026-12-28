// Pure TS wrapper HTML builder and lifecycle message validation for `HtmlSandboxSurface`
// (zero-bridge offline HTML artifact preview over Host `PreviewServer`).
// Zero NSH / Node / Zod runtime imports so QuickJS and `node:test` execute the exact same pure logic.
import type { PreviewGrant } from "@suco/protocol/client";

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
/** Tight UTF-8 byte ceiling for wrapper lifecycle messages (`shell_ready` / `frame_loaded` + `hostProof`). */
export const SANDBOX_MAX_HOST_MESSAGE_BYTES = 4096;

const BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const ALLOWED_PREVIEW_ORIGIN_RE = /^http:\/\/127\.0\.0\.1:\d{1,5}$/;
const SAFE_SECRET_RE = /^[A-Za-z0-9_-]{16,128}$/;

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

export interface SandboxWrapperParams {
  readonly entryUrl: string;
  readonly previewOrigin: string;
  readonly previewSessionId: string;
  readonly hostProof: string;
  readonly cspNonce: string;
}

/**
 * Builds the minimal trusted host wrapper HTML that embeds the Host `PreviewServer` entry URL inside a
 * sandboxed `<iframe>`. Embeds zero bridge credentials (`nonce`, `channelId`), sends no `suco:preview:init`,
 * and registers no iframe `message` listener; only `hostProof`-authenticated `shell_ready` and `frame_loaded`
 * lifecycle notifications cross back to the native surface.
 */
export function buildSandboxWrapperHtml(params: SandboxWrapperParams): string {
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

  const configJson = escapeScriptJson({ hostProof: params.hostProof });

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
    });
  }
  postNative({ type: "shell_ready", hostProof: CFG.hostProof });
})();
</script>
</body>
</html>`;
}

export type SandboxHostMessage = { readonly type: "shell_ready" } | { readonly type: "frame_loaded" };

/**
 * Validates raw `onMessage` data arriving from the trusted offline wrapper WebView:
 * 1. Enforces UTF-8 byte size ceiling (`SANDBOX_MAX_HOST_MESSAGE_BYTES`).
 * 2. Requires a live, zero-permission offline grant (`allowedActions.length === 0`, `revokedAt === null`).
 * 3. Authenticates wrapper-only `hostProof` and accepts only `shell_ready` / `frame_loaded` lifecycle events.
 */
export function parseSandboxHostMessage(
  rawData: string,
  expected: { readonly grant: Pick<PreviewGrant, "session">; readonly hostProof: string },
): SandboxHostMessage | null {
  if (expected.grant.session.allowedActions.length > 0 || expected.grant.session.revokedAt !== null) return null;
  if (rawData.length > SANDBOX_MAX_HOST_MESSAGE_BYTES) return null;
  if (new TextEncoder().encode(rawData).length > SANDBOX_MAX_HOST_MESSAGE_BYTES) return null;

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
  return null;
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
