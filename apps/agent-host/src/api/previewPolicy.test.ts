import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  STATIC_RESOURCE_CSP,
  SVG_IMAGE_CSP,
  createPreviewSessionPolicy,
  evaluatePreviewResource,
  normalizeMediaType,
  resolvePreviewPolicyMode,
  singleHeader,
  validateFrameOrigin,
} from "./previewPolicy.ts";

describe("previewPolicy session mode and frameOrigin validation", () => {
  test("enforces hard mutual exclusion between offline and bridged modes", () => {
    assert.equal(resolvePreviewPolicyMode([]), "offline");
    assert.equal(resolvePreviewPolicyMode(["read_manifest"]), "bridged");
    assert.equal(resolvePreviewPolicyMode(["annotate"]), "bridged");
    assert.equal(resolvePreviewPolicyMode(["revise_draft"]), "bridged");

    const offline = createPreviewSessionPolicy([], "http://suco-preview.invalid");
    assert.equal(offline.mode, "offline");
    assert.equal(offline.framed, true);
    assert.equal(offline.defaultCsp, STATIC_RESOURCE_CSP);
    assert.ok(offline.htmlCsp.includes("sandbox allow-scripts allow-same-origin"));
    assert.ok(offline.htmlCsp.includes("script-src 'self' 'unsafe-inline'"));
    assert.ok(offline.htmlCsp.includes("style-src 'self' 'unsafe-inline'"));
    assert.ok(offline.htmlCsp.includes("img-src 'self' data: blob:"));
    assert.ok(offline.htmlCsp.includes("font-src 'self'"));
    assert.ok(offline.htmlCsp.includes("connect-src 'self'"));
    assert.ok(offline.htmlCsp.includes("frame-ancestors http://suco-preview.invalid"));
    for (const forbidden of [
      "unsafe-eval",
      "wasm-unsafe-eval",
      "allow-forms",
      "allow-popups",
      "allow-top-navigation",
    ]) {
      assert.ok(!offline.htmlCsp.includes(forbidden), `offline CSP must not include ${forbidden}`);
    }
    for (const strict of [
      "default-src 'none'",
      "form-action 'none'",
      "object-src 'none'",
      "base-uri 'none'",
      "child-src 'none'",
      "frame-src 'none'",
      "worker-src 'none'",
    ]) {
      assert.ok(offline.htmlCsp.includes(strict), `offline CSP must include ${strict}`);
    }

    const bridged = createPreviewSessionPolicy(["read_manifest"], "http://suco-preview.invalid");
    assert.equal(bridged.mode, "bridged");
    assert.equal(bridged.framed, true);
    assert.ok(bridged.htmlCsp.includes("connect-src 'none'"));
    assert.ok(bridged.htmlCsp.includes("script-src 'self'"));
    assert.ok(bridged.htmlCsp.includes("style-src 'self'"));
    assert.ok(bridged.htmlCsp.includes("img-src 'self'"));
    assert.ok(bridged.htmlCsp.includes("font-src 'self'"));
    assert.ok(!bridged.htmlCsp.includes("unsafe-inline"));
    assert.ok(!bridged.htmlCsp.includes("data:"));
    assert.ok(!bridged.htmlCsp.includes("blob:"));
  });

  test("validates frameOrigin strictly and defaults unframed sessions to frame-ancestors 'none'", () => {
    const unframed = createPreviewSessionPolicy([]);
    assert.equal(unframed.framed, false);
    assert.ok(unframed.htmlCsp.includes("frame-ancestors 'none'"));

    assert.equal(validateFrameOrigin(undefined), undefined);
    assert.equal(validateFrameOrigin("http://suco-preview.invalid"), "http://suco-preview.invalid");
    assert.equal(validateFrameOrigin("https://embed.example:8443"), "https://embed.example:8443");

    for (const bad of [
      "",
      "file:///tmp",
      "javascript:alert(1)",
      "https://example.org/",
      "https://example.org/path",
      "https://example.org; script-src *",
      "http://user:pass@example.org",
    ]) {
      assert.throws(() => validateFrameOrigin(bad), /invalid frame origin/, bad);
    }
  });

  test("normalizes media types and single headers safely", () => {
    assert.equal(normalizeMediaType("TEXT/HTML; charset=utf-8"), "text/html");
    assert.equal(singleHeader(" Image "), "image");
    assert.equal(singleHeader(["image", "document"]), undefined);
    assert.equal(singleHeader(undefined), undefined);
  });
});

describe("previewPolicy HTML document and subpage evaluation", () => {
  test("applies consistent document CSP to entry HTML and same-bundle HTML subpages", () => {
    const offline = createPreviewSessionPolicy([], "http://suco-preview.invalid");
    const bridged = createPreviewSessionPolicy(["read_manifest"], "http://suco-preview.invalid");

    for (const path of ["index.html", "pages/detail.html"]) {
      const offlineNav = evaluatePreviewResource({
        session: offline,
        path,
        mime: "text/html; charset=utf-8",
        secFetchDest: "iframe",
        secFetchMode: "navigate",
      });
      assert.deepEqual(offlineNav, {
        allow: true,
        contentType: "text/html",
        csp: offline.htmlCsp,
        allowRange: false,
      });

      const bridgedNav = evaluatePreviewResource({
        session: bridged,
        path,
        mime: "text/html",
        secFetchDest: "iframe",
        secFetchMode: "navigate",
      });
      assert.deepEqual(bridgedNav, {
        allow: true,
        contentType: "text/html",
        csp: bridged.htmlCsp,
        allowRange: false,
      });
    }
  });

  test("rejects top-level navigation, metadata-less requests, and unframed iframe loads for HTML", () => {
    const framed = createPreviewSessionPolicy([], "http://suco-preview.invalid");
    const unframed = createPreviewSessionPolicy([]);

    for (const [session, secFetchDest, secFetchMode] of [
      [framed, "document", "navigate"],
      [framed, undefined, undefined],
      [framed, "object", "navigate"],
      [unframed, "iframe", "navigate"],
    ] as const) {
      assert.deepEqual(
        evaluatePreviewResource({
          session,
          path: "index.html",
          mime: "text/html",
          secFetchDest,
          secFetchMode,
        }),
        { allow: false, status: 403, message: "preview requires a trusted frame" },
      );
    }

    // Non-navigation same-origin/CORS fetch reads return bytes without requiring iframe navigation.
    const read = evaluatePreviewResource({
      session: framed,
      path: "pages/partial.html",
      mime: "text/html",
      secFetchDest: "empty",
      secFetchMode: "same-origin",
    });
    assert.equal(read.allow, true);
  });
});

describe("previewPolicy SVG image gating without byte-prefix thresholds", () => {
  test("serves explicit image/svg+xml and .svg XML assets as SVG ONLY for same-origin image requests", () => {
    const session = createPreviewSessionPolicy([], "http://suco-preview.invalid");

    for (const [path, mime] of [
      ["icon.svg", "image/svg+xml"],
      ["no-ext-svg", "image/svg+xml"],
      ["assets/chart.SVG", "application/xml"],
      ["assets/diagram.svg", "text/xml"],
    ] as const) {
      for (const mode of ["no-cors", "cors", "same-origin"] as const) {
        const image = evaluatePreviewResource({
          session,
          path,
          mime,
          secFetchDest: "image",
          secFetchMode: mode,
          secFetchSite: "same-origin",
        });
        assert.deepEqual(image, {
          allow: true,
          contentType: "image/svg+xml",
          csp: SVG_IMAGE_CSP,
          allowRange: false,
        });
      }

      // Non-navigation fetch() reads return raw application/octet-stream, never executable image/svg+xml.
      const fetchRead = evaluatePreviewResource({
        session,
        path,
        mime,
        secFetchDest: "empty",
        secFetchMode: "same-origin",
        secFetchSite: "same-origin",
      });
      assert.deepEqual(fetchRead, {
        allow: true,
        contentType: "application/octet-stream",
        csp: STATIC_RESOURCE_CSP,
        allowRange: false,
      });

      // Navigational, cross-site, script/object, or metadata-less requests are refused.
      for (const [dest, mode, site] of [
        ["document", "navigate", "none"],
        ["iframe", "navigate", "same-origin"],
        ["object", "navigate", "same-origin"],
        ["embed", "no-cors", "same-origin"],
        ["script", "no-cors", "same-origin"],
        ["image", "navigate", "same-origin"],
        ["image", "no-cors", "cross-site"],
        ["image", "no-cors", "same-site"],
        [undefined, undefined, undefined],
      ] as const) {
        assert.deepEqual(
          evaluatePreviewResource({
            session,
            path,
            mime,
            secFetchDest: dest,
            secFetchMode: mode,
            secFetchSite: site,
          }),
          { allow: false, status: 403, message: "svg preview is restricted to image usage" },
          `${path} ${dest}/${mode}/${site}`,
        );
      }
    }

    assert.ok(SVG_IMAGE_CSP.includes("sandbox;"));
    assert.ok(!SVG_IMAGE_CSP.includes("allow-scripts"));
    assert.ok(!SVG_IMAGE_CSP.includes("allow-same-origin"));
    assert.ok(SVG_IMAGE_CSP.includes("script-src 'none'"));
    assert.ok(SVG_IMAGE_CSP.includes("frame-ancestors 'none'"));
  });

  test("does not guess ambiguous non-.svg XML or non-XML .svg assets as SVG images", () => {
    const session = createPreviewSessionPolicy([], "http://suco-preview.invalid");

    for (const [path, mime] of [
      ["data.xml", "application/xml"],
      ["diagram", "application/xml"],
      ["diagram", "text/xml"],
      ["blob.svg", "application/octet-stream"],
    ] as const) {
      assert.deepEqual(
        evaluatePreviewResource({
          session,
          path,
          mime,
          secFetchDest: "image",
          secFetchMode: "no-cors",
          secFetchSite: "same-origin",
        }),
        {
          allow: true,
          contentType: "application/octet-stream",
          csp: STATIC_RESOURCE_CSP,
          allowRange: true,
        },
        `${path} (${mime})`,
      );
    }

    // text/html stays under HTML document framing rules even with a .svg filename.
    assert.equal(
      evaluatePreviewResource({
        session,
        path: "page.svg",
        mime: "text/html",
        secFetchDest: "image",
        secFetchMode: "no-cors",
      }).allow,
      false,
    );
  });

  test("applies static MIME allowlist, STATIC_RESOURCE_CSP, and range rules for non-HTML/SVG assets", () => {
    const session = createPreviewSessionPolicy([], "http://suco-preview.invalid");

    for (const [mime, expectedType, allowRange] of [
      ["text/css", "text/css", false],
      ["text/javascript", "text/javascript", false],
      ["application/javascript", "application/javascript", false],
      ["application/json", "application/json", true],
      ["text/plain", "text/plain", true],
      ["image/png", "image/png", true],
      ["font/woff2", "font/woff2", true],
      ["application/x-shockwave-flash", "application/octet-stream", true],
    ] as const) {
      assert.deepEqual(
        evaluatePreviewResource({
          session,
          path: "asset.bin",
          mime,
          secFetchDest: "empty",
          secFetchMode: "same-origin",
        }),
        {
          allow: true,
          contentType: expectedType,
          csp: STATIC_RESOURCE_CSP,
          allowRange,
        },
      );
    }
  });
});
