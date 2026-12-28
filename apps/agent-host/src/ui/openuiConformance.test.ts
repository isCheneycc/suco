// Cross-language OpenUI conformance runner (Node side).
// Executes the shared JSON fixture `conformance/openui-conformance.json` across `exact`, `conservative`,
// and `policy` categories against Host search projection and strict AST submit authorization.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { validateOpenUiFenceSubmitAction } from "./openuiActions.ts";
import { extractAuthorizedOpenUiSubmitActions } from "./openuiAst.ts";
import { projectOpenUiInitialVisibleText } from "./openuiProjector.ts";

interface ConformanceExpectation {
  readonly expectRejected?: boolean;
  readonly expectedLines?: readonly string[];
  readonly expectedTexts: readonly string[];
  readonly forbiddenTexts: readonly string[];
  readonly expectEmpty?: boolean;
}

interface HostAuthExpectation {
  readonly expectedAuthorizedIds: readonly string[];
  readonly expectRejected: boolean;
  readonly expectedReason?: string;
}

interface ConformanceCase {
  readonly id: string;
  readonly category: "exact" | "conservative" | "policy";
  readonly source: string;
  readonly swift: ConformanceExpectation;
  readonly hostProjection: ConformanceExpectation;
  readonly hostAuth: HostAuthExpectation;
}

interface ConformanceSuite {
  readonly version: number;
  readonly cases: readonly ConformanceCase[];
}

const SUITE_PATH = new URL("./conformance/openui-conformance.json", import.meta.url);
const suite = JSON.parse(readFileSync(SUITE_PATH, "utf8")) as ConformanceSuite;

describe("OpenUI cross-language conformance suite (Node)", () => {
  test("fixture schema is well-formed and enforces exact expectedLines across all exact cases", () => {
    assert.equal(suite.version, 1);
    assert.ok(Array.isArray(suite.cases) && suite.cases.length >= 30);
    const seenIds = new Set<string>();
    const categories = new Set<string>();
    for (const c of suite.cases) {
      assert.equal(typeof c.id, "string");
      assert.ok(c.id.length > 0);
      assert.equal(seenIds.has(c.id), false, `duplicate conformance case id: ${c.id}`);
      seenIds.add(c.id);
      assert.ok(c.category === "exact" || c.category === "conservative" || c.category === "policy");
      categories.add(c.category);
      assert.equal(typeof c.source, "string");
      assert.ok(c.source.trim().length > 0);
      if (c.category === "exact") {
        assert.ok(
          Array.isArray(c.hostProjection.expectedLines) && c.hostProjection.expectedLines.length > 0,
          `${c.id}: exact cases must declare non-empty hostProjection.expectedLines`,
        );
        assert.ok(
          Array.isArray(c.swift.expectedLines) && c.swift.expectedLines.length > 0,
          `${c.id}: exact cases must declare non-empty swift.expectedLines`,
        );
      }
    }
    assert.deepEqual([...categories].toSorted(), ["conservative", "exact", "policy"]);
  });

  for (const c of suite.cases) {
    test(`[${c.category}] ${c.id}`, () => {
      // 1. Host deterministic initial visible text projection
      const projected = projectOpenUiInitialVisibleText(c.source);
      const actualLines = projected.split("\n").filter(Boolean);
      if (c.hostProjection.expectEmpty) {
        assert.equal(
          projected.trim(),
          "",
          `${c.id}: expected empty Host projection, got: ${JSON.stringify(projected)}`,
        );
      }
      if (c.hostProjection.expectedLines !== undefined) {
        assert.deepEqual(
          actualLines,
          c.hostProjection.expectedLines,
          `${c.id}: exact projected line sequence mismatch`,
        );
      }
      for (const expected of c.hostProjection.expectedTexts) {
        assert.ok(
          projected.includes(expected),
          `${c.id}: expected Host projection to include ${JSON.stringify(expected)}, got: ${JSON.stringify(projected)}`,
        );
      }
      for (const forbidden of c.hostProjection.forbiddenTexts) {
        assert.equal(
          projected.includes(forbidden),
          false,
          `${c.id}: expected Host projection NOT to include ${JSON.stringify(forbidden)}, got: ${JSON.stringify(projected)}`,
        );
      }

      // 2. Host strict AST SubmitButton authorization
      const auth = extractAuthorizedOpenUiSubmitActions(c.source);
      if (c.hostAuth.expectRejected) {
        assert.equal(auth.ok, false, `${c.id}: expected Host auth rejection`);
        assert.equal(auth.authorizedActionIds.size, 0, `${c.id}: rejected block must authorize 0 actions`);
      } else {
        assert.equal(auth.ok, true, `${c.id}: unexpected Host auth rejection: ${auth.reason ?? ""}`);
      }
      if (c.hostAuth.expectedReason !== undefined) {
        assert.equal(auth.reason, c.hostAuth.expectedReason, `${c.id}: unexpected Host auth reason`);
      }
      assert.deepEqual(
        [...auth.authorizedActionIds].toSorted(),
        [...c.hostAuth.expectedAuthorizedIds].toSorted(),
        `${c.id}: authorized SubmitButton IDs mismatch`,
      );

      // 3. End-to-end fence validator parity for authorized actions and rejected roots
      const fenced = `\`\`\`openui\n${c.source}\n\`\`\``;
      for (const id of c.hostAuth.expectedAuthorizedIds) {
        assert.deepEqual(
          validateOpenUiFenceSubmitAction(fenced, 0, id),
          { ok: true },
          `${c.id}: fenced submit action ${id} should validate`,
        );
      }
      if (c.hostAuth.expectRejected) {
        const res = validateOpenUiFenceSubmitAction(fenced, 0, "def");
        assert.equal(res.ok, false, `${c.id}: rejected root fence must fail submit validation`);
        if (c.hostAuth.expectedReason !== undefined) {
          assert.equal(res.reason, c.hostAuth.expectedReason);
        }
      }
    });
  }
});
