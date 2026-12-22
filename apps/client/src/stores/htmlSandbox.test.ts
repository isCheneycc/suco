import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, test } from "node:test";
import type { PreviewGrant } from "@suco/protocol/client";
import {
  buildSandboxWrapperHtml,
  canRetrySandboxCrash,
  classifySandboxWebViewError,
  extractInlineBlocks,
  extractInlineHashes,
  formatSandboxBridgeReply,
  generateSandboxSecret,
  nextSandboxRenewalDelayMs,
  parseSandboxHostMessage,
  SANDBOX_FRAME_ORIGIN,
  SANDBOX_MAX_CRASH_RETRIES,
  SANDBOX_MAX_INLINE_HASHES,
  sha256Hex,
} from "./htmlSandbox.ts";

const VALID_NONCE = "A".repeat(43);
const VALID_CHANNEL = "B".repeat(43);
const VALID_HOST_PROOF = "C".repeat(43);
const VALID_CSP_NONCE = "D".repeat(43);
const SESSION_ID = "11111111-1111-4111-8111-111111111111";

function makeGrant(overrides: Partial<PreviewGrant> = {}): PreviewGrant {
  return {
    session: {
      id: SESSION_ID,
      environmentId: "env-1",
      hostInstanceId: "host-1",
      sessionId: "sess-1",
      actorId: "actor-1",
      artifactId: "22222222-2222-4222-8222-222222222222",
      revisionId: "33333333-3333-4333-8333-333333333333",
      origin: "http://127.0.0.1:41234",
      allowedActions: ["read_manifest"],
      expiresAt: 100_000,
      revokedAt: null,
      createdAt: 10_000,
    },
    entryUrl: `http://127.0.0.1:41234/p/${SESSION_ID}/preview.html`,
    nonce: VALID_NONCE,
    channelId: VALID_CHANNEL,
    ...overrides,
  };
}

describe("htmlSandbox inline CSP extraction and hashing", () => {
  test("extracts inline executable scripts (including module and importmap) and styles while skipping comments and non-JS scripts", async () => {
    const html = [
      "<!doctype html>",
      "<!-- <script>commentedOut()</script><style>.ignored{}</style> -->",
      "<style>body{color:red}\r\nh1{margin:0}</style>",
      "<style>body{color:red}\nh1{margin:0}</style>", // duplicate after CRLF normalization
      '<script src="bundle.js">ignoredFallback()</script>',
      '<script type="application/json">{"data":1}</script>',
      '<script type="importmap">{"imports":{"app":"./app.js"}}</script>',
      '<script data-expr="a>b">console.log(1)</script>',
      '<SCRIPT TYPE="module">export const x = 2;</SCRIPT>',
    ].join("\n");

    const blocks = extractInlineBlocks(html);
    assert.deepEqual(blocks.styles, ["body{color:red}\nh1{margin:0}"]);
    assert.deepEqual(blocks.scripts, ['{"imports":{"app":"./app.js"}}', "console.log(1)", "export const x = 2;"]);
    assert.equal(blocks.scriptsTruncated, false);
    assert.equal(blocks.stylesTruncated, false);

    const hashes = await extractInlineHashes(html);
    const expectedStyleHash = createHash("sha256").update("body{color:red}\nh1{margin:0}").digest("hex");
    const expectedImportMap = createHash("sha256").update('{"imports":{"app":"./app.js"}}').digest("hex");
    const expectedScript0 = createHash("sha256").update("console.log(1)").digest("hex");
    const expectedScript1 = createHash("sha256").update("export const x = 2;").digest("hex");

    assert.equal(hashes.status, "ok");
    assert.deepEqual(hashes.inlineStyleHashes, [expectedStyleHash]);
    assert.deepEqual(hashes.inlineScriptHashes, [expectedImportMap, expectedScript0, expectedScript1]);
    assert.equal(await sha256Hex("hello"), createHash("sha256").update("hello").digest("hex"));
  });

  test("M4: preserves exact UTF-16 offsets across Turkish dotted İ without toLowerCase length drift", async () => {
    const html = "<p>İstanbul</p><p>İİİİ</p><script>render()</script><STYLE>.tr{color:red}</STYLE>";
    const blocks = extractInlineBlocks(html);
    assert.deepEqual(blocks.scripts, ["render()"]);
    assert.deepEqual(blocks.styles, [".tr{color:red}"]);

    const hashes = await extractInlineHashes(html);
    assert.equal(hashes.status, "ok");
    assert.deepEqual(hashes.inlineScriptHashes, [createHash("sha256").update("render()").digest("hex")]);
    assert.deepEqual(hashes.inlineStyleHashes, [createHash("sha256").update(".tr{color:red}").digest("hex")]);
  });

  test("M4: skips raw/RCDATA text containers like textarea, title, noscript, iframe, and plaintext", () => {
    const html = [
      "<title><script>inTitle()</script></title>",
      "<textarea><script>example</textarea>",
      "<noscript><style>.nojs{}</style><script>nojs()</script></noscript>",
      "<iframe><script>fallback()</script></iframe>",
      "<script>render()</script>",
      "<plaintext><script>afterPlaintext()</script>",
    ].join("");

    const blocks = extractInlineBlocks(html);
    assert.deepEqual(blocks.scripts, ["render()"]);
    assert.deepEqual(blocks.styles, []);
  });

  test("S2: deduplicates scripts and styles independently, allowing exact 32 and flagging truncation only above 32", async () => {
    const exact32Scripts = Array.from({ length: 32 }, (_, i) => `<script>s=${i}</script>`).join("");
    const dupScripts = "<script>s=0</script><script>s=31</script>";
    const exact32Styles = Array.from({ length: 32 }, (_, i) => `<style>.c${i}{}</style>`).join("");
    const dupStyles = "<style>.c0{}</style><style>.c31{}</style>";

    const exact = await extractInlineHashes(exact32Scripts + dupScripts + exact32Styles + dupStyles);
    assert.equal(exact.inlineScriptHashes.length, SANDBOX_MAX_INLINE_HASHES);
    assert.equal(exact.inlineStyleHashes.length, SANDBOX_MAX_INLINE_HASHES);
    assert.equal(exact.scriptsTruncated, false);
    assert.equal(exact.stylesTruncated, false);
    assert.equal(exact.status, "ok");

    const overflowStyles = await extractInlineHashes(exact32Scripts + exact32Styles + "<style>.extra{}</style>");
    assert.equal(overflowStyles.inlineScriptHashes.length, SANDBOX_MAX_INLINE_HASHES);
    assert.equal(overflowStyles.inlineStyleHashes.length, SANDBOX_MAX_INLINE_HASHES);
    assert.equal(overflowStyles.scriptsTruncated, false);
    assert.equal(overflowStyles.stylesTruncated, true);
    assert.equal(overflowStyles.status, "truncated");

    const overflowScripts = await extractInlineHashes(exact32Scripts + "<script>extra=1</script>" + exact32Styles);
    assert.equal(overflowScripts.scriptsTruncated, true);
    assert.equal(overflowScripts.stylesTruncated, false);
    assert.equal(overflowScripts.status, "truncated");
  });

  test("M4: scales linearly on documents with thousands of style blocks (no O(N^2) toLowerCase rescanning)", () => {
    const padding = "<div>" + "a".repeat(200) + "</div>";
    const manyStyles = Array.from({ length: 1_500 }, (_, i) => `${padding}<style>.c${i}{color:red}</style>`).join("");
    const startedAt = performance.now();
    const blocks = extractInlineBlocks(manyStyles);
    const elapsedMs = performance.now() - startedAt;

    assert.equal(blocks.styles.length, SANDBOX_MAX_INLINE_HASHES);
    assert.equal(blocks.stylesTruncated, true);
    assert.equal(blocks.scripts.length, 0);
    // Single-pass scan over ~350 KiB should take a few milliseconds; 500ms catches any accidental quadratic regression.
    assert.ok(elapsedMs < 500, `expected linear scan (<500ms), took ${elapsedMs.toFixed(1)}ms`);
  });

  test("M4: malformed attribute without '=' containing quoted '>' terminates without looping", () => {
    const html = '<script data-x "a>b">render()</script>';
    const blocks = extractInlineBlocks(html);
    assert.deepEqual(blocks.scripts, ["render()"]);
    assert.deepEqual(blocks.styles, []);
  });
});

describe("htmlSandbox wrapper HTML builder", () => {
  test("embeds preview iframe with strict CSP and never leaks channelId", () => {
    const grant = makeGrant();
    const html = buildSandboxWrapperHtml({
      entryUrl: grant.entryUrl,
      previewOrigin: grant.session.origin,
      previewSessionId: grant.session.id,
      nonce: grant.nonce,
      allowedActions: grant.session.allowedActions,
      hostProof: VALID_HOST_PROOF,
      cspNonce: VALID_CSP_NONCE,
    });

    assert.ok(html.includes(`frame-src ${grant.session.origin}`));
    assert.ok(html.includes(`script-src 'nonce-${VALID_CSP_NONCE}'`));
    assert.ok(html.includes(`style-src 'nonce-${VALID_CSP_NONCE}'`));
    assert.ok(html.includes('sandbox="allow-scripts allow-same-origin"'));
    assert.ok(html.includes('referrerpolicy="no-referrer"'));
    assert.ok(html.includes(SANDBOX_FRAME_ORIGIN));
    assert.ok(!html.includes(grant.channelId));
  });

  test("rejects non-loopback origins, mismatched entry URLs, and malformed secrets", () => {
    const grant = makeGrant();
    assert.throws(() =>
      buildSandboxWrapperHtml({
        entryUrl: "https://evil.example/p/x/index.html",
        previewOrigin: "https://evil.example",
        previewSessionId: grant.session.id,
        nonce: grant.nonce,
        allowedActions: ["read_manifest"],
        hostProof: VALID_HOST_PROOF,
        cspNonce: VALID_CSP_NONCE,
      }),
    );
    assert.throws(() =>
      buildSandboxWrapperHtml({
        entryUrl: "http://127.0.0.1:41234/p/other-session/index.html",
        previewOrigin: grant.session.origin,
        previewSessionId: grant.session.id,
        nonce: grant.nonce,
        allowedActions: ["read_manifest"],
        hostProof: VALID_HOST_PROOF,
        cspNonce: VALID_CSP_NONCE,
      }),
    );
    assert.throws(() =>
      buildSandboxWrapperHtml({
        entryUrl: grant.entryUrl,
        previewOrigin: grant.session.origin,
        previewSessionId: grant.session.id,
        nonce: grant.nonce,
        allowedActions: ["read_manifest"],
        hostProof: "short",
        cspNonce: VALID_CSP_NONCE,
      }),
    );
  });

  test("generateSandboxSecret produces 43-char URL-safe random secrets", () => {
    const a = generateSandboxSecret();
    const b = generateSandboxSecret();
    assert.match(a, /^[A-Za-z0-9_-]{43}$/);
    assert.match(b, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(a, b);
  });
});

describe("htmlSandbox postMessage bridge validation", () => {
  test("authenticates hostProof, origin, sessionId, nonce, schema, and action whitelist before attaching channelId", () => {
    const grant = makeGrant();
    const expected = { grant, hostProof: VALID_HOST_PROOF };
    const validRequest = {
      action: "read_manifest",
      previewSessionId: SESSION_ID,
      nonce: VALID_NONCE,
      requestId: "req-1",
    };

    // Valid handshake & lifecycle messages.
    assert.deepEqual(
      parseSandboxHostMessage(JSON.stringify({ type: "shell_ready", hostProof: VALID_HOST_PROOF }), expected),
      { type: "shell_ready" },
    );
    assert.deepEqual(
      parseSandboxHostMessage(JSON.stringify({ type: "frame_loaded", hostProof: VALID_HOST_PROOF }), expected),
      { type: "frame_loaded" },
    );

    // Valid bridge request attaches native-only channelId.
    const accepted = parseSandboxHostMessage(
      JSON.stringify({
        type: "bridge_request",
        hostProof: VALID_HOST_PROOF,
        origin: grant.session.origin,
        request: validRequest,
      }),
      expected,
    );
    assert.deepEqual(accepted, {
      type: "bridge_request",
      envelope: {
        origin: grant.session.origin,
        channelId: VALID_CHANNEL,
        request: validRequest,
      },
    });

    // Forged / wrong hostProof is dropped completely.
    assert.equal(
      parseSandboxHostMessage(
        JSON.stringify({
          type: "bridge_request",
          hostProof: "wrong-proof",
          origin: grant.session.origin,
          request: validRequest,
        }),
        expected,
      ),
      null,
    );

    // Invalid JSON or oversized raw payload is dropped completely.
    assert.equal(parseSandboxHostMessage("not-json", expected), null);
    assert.equal(parseSandboxHostMessage("x".repeat(70_000), expected), null);

    // Origin mismatch is rejected.
    assert.deepEqual(
      parseSandboxHostMessage(
        JSON.stringify({
          type: "bridge_request",
          hostProof: VALID_HOST_PROOF,
          origin: "http://127.0.0.1:9999",
          request: validRequest,
        }),
        expected,
      ),
      { type: "bridge_rejected", requestId: "req-1", reason: "invalid_origin" },
    );

    // Wrong session ID is rejected.
    assert.deepEqual(
      parseSandboxHostMessage(
        JSON.stringify({
          type: "bridge_request",
          hostProof: VALID_HOST_PROOF,
          origin: grant.session.origin,
          request: { ...validRequest, previewSessionId: "99999999-9999-4999-8999-999999999999" },
        }),
        expected,
      ),
      { type: "bridge_rejected", requestId: "req-1", reason: "invalid_session" },
    );

    // Wrong nonce is rejected.
    assert.deepEqual(
      parseSandboxHostMessage(
        JSON.stringify({
          type: "bridge_request",
          hostProof: VALID_HOST_PROOF,
          origin: grant.session.origin,
          request: { ...validRequest, nonce: "Z".repeat(43) },
        }),
        expected,
      ),
      { type: "bridge_rejected", requestId: "req-1", reason: "invalid_nonce" },
    );

    // Disallowed action (e.g. annotate when only read_manifest is granted) is rejected.
    assert.deepEqual(
      parseSandboxHostMessage(
        JSON.stringify({
          type: "bridge_request",
          hostProof: VALID_HOST_PROOF,
          origin: grant.session.origin,
          request: {
            action: "annotate",
            previewSessionId: SESSION_ID,
            nonce: VALID_NONCE,
            requestId: "req-2",
            filePath: "preview.html",
            anchor: { line: 1 },
            body: "hello",
          },
        }),
        expected,
      ),
      { type: "bridge_rejected", requestId: "req-2", reason: "action_not_allowed" },
    );

    // Extra unexpected fields fail strict schema validation.
    assert.deepEqual(
      parseSandboxHostMessage(
        JSON.stringify({
          type: "bridge_request",
          hostProof: VALID_HOST_PROOF,
          origin: grant.session.origin,
          request: { ...validRequest, extraField: "nope" },
        }),
        expected,
      ),
      { type: "bridge_rejected", requestId: "req-1", reason: "invalid_payload" },
    );

    // Bridge reply format never leaks channelId.
    const reply = formatSandboxBridgeReply(VALID_HOST_PROOF, "req-1", {
      ok: true,
      response: { action: "read_manifest" },
    });
    assert.ok(!reply.includes(VALID_CHANNEL));
    assert.deepEqual(JSON.parse(reply), {
      type: "bridge_response",
      hostProof: VALID_HOST_PROOF,
      requestId: "req-1",
      ok: true,
      response: { action: "read_manifest" },
    });
  });
});

describe("htmlSandbox renewal and error recovery policy", () => {
  test("computes proactive renewal delay and crash retry ceiling", () => {
    assert.equal(nextSandboxRenewalDelayMs(10_000, 10_000), null);
    assert.equal(nextSandboxRenewalDelayMs(9_000, 10_000), null);
    assert.equal(nextSandboxRenewalDelayMs(13_000, 10_000), 3_000);
    assert.equal(nextSandboxRenewalDelayMs(70_000, 10_000), 59_000);

    assert.equal(canRetrySandboxCrash(0), true);
    assert.equal(canRetrySandboxCrash(1), true);
    assert.equal(canRetrySandboxCrash(SANDBOX_MAX_CRASH_RETRIES), false);
  });

  test("classifies WebView error codes accurately based on loaded state", () => {
    assert.equal(classifySandboxWebViewError("ERR_NSH_WEBVIEW_TERMINATED", false), "restart");
    assert.equal(classifySandboxWebViewError("ERR_NSH_WEBVIEW_TERMINATED", true), "restart");
    assert.equal(classifySandboxWebViewError("ERR_FEATURE_UNAVAILABLE_ON_PLATFORM", false), "unavailable");
    assert.equal(classifySandboxWebViewError("ERR_ACCESS_DENIED", false), "fail");
    assert.equal(classifySandboxWebViewError("ERR_ACCESS_DENIED", true), "toast_blocked");
    assert.equal(classifySandboxWebViewError(undefined, true), "fail");
  });
});
