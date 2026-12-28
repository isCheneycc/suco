import assert from "node:assert/strict";
import { test } from "node:test";
import { MERMAID_MAX_SOURCE_LENGTH, MERMAID_MAX_SVG_BYTES, RpcMethods } from "./index.ts";
import { parseRpcResult } from "./client.ts";

test("Mermaid accepts only bounded source and a supported theme under read scope", () => {
  const method = RpcMethods["mermaid.render"];
  assert.equal(method.scope, "read");
  const request = { source: "图".repeat(MERMAID_MAX_SOURCE_LENGTH), theme: "dark" };
  assert.deepEqual(method.params.parse(request), request);
  for (const delta of [
    { source: "" },
    { source: request.source + "图" },
    { source: "\ud800" },
    { theme: "custom" },
    { config: {} },
    { threadId: "unused" },
  ]) {
    assert.equal(method.params.safeParse({ ...request, ...delta }).success, false);
  }
});

const decode = (value: unknown) => parseRpcResult("mermaid.render", value);

test("Mermaid SVG budget counts UTF-8 bytes, including at the exact boundary", () => {
  const body = "图🌱" + "x".repeat(MERMAID_MAX_SVG_BYTES - "<svg></svg>".length - 7);
  const image = { ok: true, svg: `<svg>${body}</svg>`, width: 20, height: 12 };
  assert.deepEqual(decode(image), image);
  assert.throws(() => decode({ ...image, svg: `<svg>${body}x</svg>` }));
});

test("Mermaid client distinguishes render failures and rejects malformed image responses", () => {
  const image = { ok: true, svg: "<svg/>", width: 123.5, height: 52 };
  assert.deepEqual(decode(image), image);
  assert.deepEqual(decode({ ok: false, reason: "timeout" }), { ok: false, reason: "timeout" });
  for (const delta of [
    { height: 0 },
    { width: Infinity },
    { svg: "<html/>" },
    { svg: "<svg>" + " ".repeat(MERMAID_MAX_SVG_BYTES) + "</svg>" },
    { ok: false },
  ]) {
    assert.throws(() => decode({ ...image, ...delta }));
  }
});
