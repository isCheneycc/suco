import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { MERMAID_MAX_SVG_BYTES } from "@suco/protocol";
import { validateStaticSvg } from "./staticSvg.ts";

describe("validateStaticSvg", () => {
  test("accepts valid static SVG with SVG namespace, drop-shadow filter, safe style, and plain URL text", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" id="suco-mermaid" viewBox="0 0 420 90" width="100%" style="max-width:420px" font-family="Arimo, Arial, &quot;Liberation Sans&quot;, sans-serif">' +
      '<g class="nodes"><rect x="8" y="8" width="404" height="74" fill="#f0f1fe" stroke="#6a6fdc" filter="drop-shadow(4px 4px 0 rgb(0 0 0 / 0.06))"/>' +
      '<text x="210" y="36" text-anchor="middle">访问 https://example.com/api?a=1&amp;b=2</text>' +
      '<text x="210" y="58" text-anchor="middle"><tspan>url(https://evil.example) javascript:alert(1) xmlns=http://www.w3.org/2000/svg</tspan></text>' +
      "<title>https://docs.example.com</title><text>a > b</text>" +
      "</g></svg>";

    assert.deepEqual(validateStaticSvg(svg, { width: 420, height: 90 }), { ok: true });
  });

  test("accepts legitimate intra-SVG gradient references and nested SVG scopes", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 400" width="100%">' +
      '<defs><linearGradient id="suco-g-1" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="100" y2="0">' +
      '<stop offset="0" stop-color="#2563eb"/><stop offset="1" stop-color="#9333ea"/>' +
      "</linearGradient></defs>" +
      '<path d="M0,0L100,100" stroke="url(#suco-g-1)" fill="none"/>' +
      '<g class="embedded"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50">' +
      '<defs><linearGradient id="inner-g"><stop offset="0" stop-color="#111"/><stop offset="1" stop-color="#eee"/></linearGradient></defs>' +
      '<rect x="0" y="0" width="100" height="50" fill="url(#inner-g)"/>' +
      "</svg></g></svg>";

    assert.deepEqual(validateStaticSvg(svg, { width: 600, height: 400 }), { ok: true });
  });

  test("rejects unknown internal references and external URL references in attributes", () => {
    const cases = [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect fill="url(#missing)"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect fill="url(https://evil.example/a.svg#g)"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect stroke="url(data:image/svg+xml;base64,AAAA)"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect fill="url(/local/file.svg#g)"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect fill="url(//evil.example/a.svg#g)"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect fill="&#117;rl(https://evil.example/a.svg)"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect fill="u&#x0a;rl(https://evil.example/a.svg)"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect style="fill:url(https://evil.example/a.svg)"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect filter="url(#f)"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect filter="blur(10px)"/></svg>',
    ];

    for (const svg of cases) {
      const res = validateStaticSvg(svg, { width: 100, height: 100 });
      assert.equal(res.ok, false, svg);
      assert.equal(res.reason, "invalid", svg);
    }
  });

  test("rejects non-static tags, active attributes, CSS variables, foreign namespaces, and XML constructs", () => {
    const cases = [
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div>hi</div></foreignObject></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><style>@import url(https://evil.example);</style></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><a href="/rel"><rect width="10" height="10"/></a></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.example/a.png" width="10" height="10"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><image href="data:image/png;base64,iVBORw0KGgo=" width="10" height="10"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><use href="#x"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><g><animate attributeName="opacity" from="0" to="1" dur="1"/></g></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><g><animateMotion path="M0,0L10,10" dur="1"/></g></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><rect onclick="alert(1)"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" ONLOAD="alert(1)"/>',
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"/>',
      '<svg xmlns="http://www.w3.org/1999/xhtml"/>',
      '<svg xmlns="http://www.w3.org/2000/svg"><g xmlns="http://www.w3.org/2000/svg"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" style="--mermaid-primary:#111"><rect fill="var(--mermaid-primary)"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><rect style="color:var(--x)"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><rect style="background-image:none"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><rect style="fill:&#x2f;*x*&#x2f;#f00"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><rect style="fill:\\75rl(x)"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><!-- comment --></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><!DOCTYPE svg></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><?pi x?></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><text><![CDATA[hi]]></text></svg>',
    ];

    for (const svg of cases) {
      const res = validateStaticSvg(svg, { width: 100, height: 100 });
      assert.equal(res.ok, false, svg);
      assert.equal(res.reason, "invalid", svg);
    }
  });

  test("rejects malformed XML and invalid dimensions as failed", () => {
    const malformed = [
      "",
      "<html></html>",
      ' <svg xmlns="http://www.w3.org/2000/svg"></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><g></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><g></rect></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" id="a" id="b"></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><text>&bogus;</text></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><text>&#0;</text></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><text>\u0000</text></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><text>\ud800</text></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"></svg><svg xmlns="http://www.w3.org/2000/svg"></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 0 100"></svg>',
    ];

    for (const svg of malformed) {
      const res = validateStaticSvg(svg, { width: 100, height: 100 });
      assert.equal(res.ok, false, svg.slice(0, 60));
      assert.equal(res.reason, "failed", svg.slice(0, 60));
    }

    const okSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"></svg>';
    for (const dims of [
      { width: 0, height: 100 },
      { width: 100, height: -5 },
      { width: Number.NaN, height: 100 },
      { width: Number.POSITIVE_INFINITY, height: 100 },
    ]) {
      const res = validateStaticSvg(okSvg, dims);
      assert.equal(res.ok, false);
      assert.equal(res.reason, "failed");
    }
  });

  test("enforces UTF-8 byte budget, dimension/area caps, nesting depth, and element count as limit", () => {
    // Chinese characters: 3 bytes each in UTF-8, so UTF-16 length is well below MERMAID_MAX_SVG_BYTES
    // while UTF-8 byte length exceeds MERMAID_MAX_SVG_BYTES.
    const repeatCount = Math.floor(MERMAID_MAX_SVG_BYTES / 3) + 20;
    const hugeUtf8 = `<svg xmlns="http://www.w3.org/2000/svg"><text>${"图".repeat(repeatCount)}</text></svg>`;
    assert.ok(hugeUtf8.length < MERMAID_MAX_SVG_BYTES);
    assert.ok(Buffer.byteLength(hugeUtf8, "utf8") > MERMAID_MAX_SVG_BYTES);
    const bytesRes = validateStaticSvg(hugeUtf8, { width: 100, height: 100 });
    assert.equal(bytesRes.ok, false);
    assert.equal(bytesRes.reason, "limit");

    const smallSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"></svg>';
    const wideRes = validateStaticSvg(smallSvg, { width: 20_000, height: 100 });
    assert.equal(wideRes.ok, false);
    assert.equal(wideRes.reason, "limit");

    const hugeAreaRes = validateStaticSvg(smallSvg, { width: 5_000, height: 5_000 });
    assert.equal(hugeAreaRes.ok, false);
    assert.equal(hugeAreaRes.reason, "limit");

    const hugeViewBox = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 50000 50000"></svg>';
    const vbRes = validateStaticSvg(hugeViewBox, { width: 100, height: 100 });
    assert.equal(vbRes.ok, false);
    assert.equal(vbRes.reason, "limit");

    const deepSvg = '<svg xmlns="http://www.w3.org/2000/svg">' + "<g>".repeat(70) + "</g>".repeat(70) + "</svg>";
    const depthRes = validateStaticSvg(deepSvg, { width: 100, height: 100 });
    assert.equal(depthRes.ok, false);
    assert.equal(depthRes.reason, "limit");

    const manyElements = '<svg xmlns="http://www.w3.org/2000/svg">' + "<g/>".repeat(25) + "</svg>";
    const elemRes = validateStaticSvg(manyElements, { width: 100, height: 100, maxElements: 20 });
    assert.equal(elemRes.ok, false);
    assert.equal(elemRes.reason, "limit");
  });
});
