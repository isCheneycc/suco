import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { PreviewGrant } from "@suco/protocol/client";
import {
  buildSandboxWrapperHtml,
  canRetrySandboxCrash,
  classifySandboxWebViewError,
  generateSandboxSecret,
  nextSandboxRenewalDelayMs,
  parseSandboxHostMessage,
  SANDBOX_MAX_CRASH_RETRIES,
  SANDBOX_MAX_HOST_MESSAGE_BYTES,
} from "./htmlSandbox.ts";

const VALID_NONCE = "A".repeat(43);
const VALID_CHANNEL = "B".repeat(43);
const VALID_HOST_PROOF = "C".repeat(43);
const VALID_CSP_NONCE = "D".repeat(43);
const SESSION_ID = "11111111-1111-4111-8111-111111111111";

function makeGrant(sessionOverrides: Partial<PreviewGrant["session"]> = {}): PreviewGrant {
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
      allowedActions: [],
      expiresAt: 100_000,
      revokedAt: null,
      createdAt: 10_000,
      ...sessionOverrides,
    },
    entryUrl: `http://127.0.0.1:41234/p/${SESSION_ID}/preview.html`,
    nonce: VALID_NONCE,
    channelId: VALID_CHANNEL,
  };
}

describe("htmlSandbox wrapper HTML builder", () => {
  test("builds strict offline wrapper with zero bridge credentials, init, or message forwarding", () => {
    const grant = makeGrant();
    const html = buildSandboxWrapperHtml({
      entryUrl: grant.entryUrl,
      previewOrigin: grant.session.origin,
      previewSessionId: grant.session.id,
      hostProof: VALID_HOST_PROOF,
      cspNonce: VALID_CSP_NONCE,
    });

    assert.ok(html.includes(`frame-src ${grant.session.origin}`));
    assert.ok(html.includes(`script-src 'nonce-${VALID_CSP_NONCE}'`));
    assert.ok(html.includes(`style-src 'nonce-${VALID_CSP_NONCE}'`));
    assert.ok(html.includes("connect-src 'none'"));
    assert.ok(html.includes('sandbox="allow-scripts allow-same-origin"'));
    assert.ok(html.includes('referrerpolicy="no-referrer"'));
    assert.ok(html.includes('"frame_loaded"'));
    assert.ok(html.includes('"shell_ready"'));
    assert.ok(html.includes(VALID_HOST_PROOF));

    // Zero bridge material or message listener exists in the wrapper.
    assert.ok(!html.includes(grant.nonce));
    assert.ok(!html.includes(grant.channelId));
    assert.ok(!html.includes("suco:preview:init"));
    assert.ok(!html.includes("bridge_request"));
    assert.ok(!html.includes('addEventListener("message"'));
  });

  test("rejects non-loopback origins, mismatched entry URLs, and malformed secrets", () => {
    const grant = makeGrant();
    assert.throws(() =>
      buildSandboxWrapperHtml({
        entryUrl: "https://evil.example/p/x/index.html",
        previewOrigin: "https://evil.example",
        previewSessionId: grant.session.id,
        hostProof: VALID_HOST_PROOF,
        cspNonce: VALID_CSP_NONCE,
      }),
    );
    assert.throws(() =>
      buildSandboxWrapperHtml({
        entryUrl: "http://127.0.0.1:41234/p/other-session/index.html",
        previewOrigin: grant.session.origin,
        previewSessionId: grant.session.id,
        hostProof: VALID_HOST_PROOF,
        cspNonce: VALID_CSP_NONCE,
      }),
    );
    assert.throws(() =>
      buildSandboxWrapperHtml({
        entryUrl: grant.entryUrl,
        previewOrigin: grant.session.origin,
        previewSessionId: grant.session.id,
        hostProof: "short",
        cspNonce: VALID_CSP_NONCE,
      }),
    );
    assert.throws(() =>
      buildSandboxWrapperHtml({
        entryUrl: grant.entryUrl,
        previewOrigin: grant.session.origin,
        previewSessionId: grant.session.id,
        hostProof: VALID_HOST_PROOF,
        cspNonce: "bad nonce!",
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

describe("htmlSandbox lifecycle message validation", () => {
  test("accepts hostProof-authenticated shell_ready and frame_loaded and rejects forged, oversized, or non-lifecycle messages", () => {
    const offlineGrant = makeGrant();
    const expected = { grant: offlineGrant, hostProof: VALID_HOST_PROOF };

    assert.deepEqual(
      parseSandboxHostMessage(JSON.stringify({ type: "shell_ready", hostProof: VALID_HOST_PROOF }), expected),
      { type: "shell_ready" },
    );
    assert.deepEqual(
      parseSandboxHostMessage(JSON.stringify({ type: "frame_loaded", hostProof: VALID_HOST_PROOF }), expected),
      { type: "frame_loaded" },
    );

    // Wrong/missing hostProof, invalid JSON, arrays, oversized UTF-8 payloads, and unknown/bridge types are dropped.
    assert.equal(parseSandboxHostMessage(JSON.stringify({ type: "frame_loaded", hostProof: "wrong" }), expected), null);
    assert.equal(parseSandboxHostMessage(JSON.stringify({ type: "frame_loaded" }), expected), null);
    assert.equal(parseSandboxHostMessage("not-json", expected), null);
    assert.equal(parseSandboxHostMessage("[]", expected), null);
    assert.equal(
      parseSandboxHostMessage(
        JSON.stringify({
          type: "frame_loaded",
          hostProof: VALID_HOST_PROOF,
          pad: "x".repeat(SANDBOX_MAX_HOST_MESSAGE_BYTES),
        }),
        expected,
      ),
      null,
    );
    assert.equal(
      parseSandboxHostMessage(
        JSON.stringify({
          type: "frame_loaded",
          hostProof: VALID_HOST_PROOF,
          pad: "中".repeat(Math.ceil(SANDBOX_MAX_HOST_MESSAGE_BYTES / 3)),
        }),
        expected,
      ),
      null,
    );
    assert.equal(
      parseSandboxHostMessage(
        JSON.stringify({
          type: "bridge_request",
          hostProof: VALID_HOST_PROOF,
          origin: offlineGrant.session.origin,
          request: {
            action: "read_manifest",
            previewSessionId: SESSION_ID,
            nonce: VALID_NONCE,
            requestId: "req-offline",
          },
        }),
        expected,
      ),
      null,
    );
  });

  test("rejects messages when the session has non-empty allowedActions or is already revoked", () => {
    const validMsg = JSON.stringify({ type: "frame_loaded", hostProof: VALID_HOST_PROOF });

    assert.equal(
      parseSandboxHostMessage(validMsg, {
        grant: makeGrant({ allowedActions: ["read_manifest"] }),
        hostProof: VALID_HOST_PROOF,
      }),
      null,
    );
    assert.equal(
      parseSandboxHostMessage(validMsg, {
        grant: makeGrant({ revokedAt: 50_000 }),
        hostProof: VALID_HOST_PROOF,
      }),
      null,
    );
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
