import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { gatherChecks, inWriteScope, normalizeWriteScope } from "./writeScope.ts";

describe("write scope", () => {
  test("paths are written one way, each once; paths leaving the project are refused", () => {
    assert.deepEqual(normalizeWriteScope(["./src/export/", "src/export", "docs\\api.md", " a//b/ "]), [
      "src/export",
      "docs/api.md",
      "a/b",
    ]);
    for (const bad of ["/etc", "~/x", "C:/x", "./~/x", "./C:/x", "../up", "src/../../up", "./", ""]) {
      assert.ok("error" in normalizeWriteScope([bad]), bad);
    }
  });

  test("a path is in scope at or below one of its paths, not beside it", () => {
    const scope = ["src/export", "README.md"];
    assert.ok(inWriteScope("src/export", scope));
    assert.ok(inWriteScope("src/export/csv.ts", scope));
    assert.ok(inWriteScope("README.md", scope));
    assert.ok(!inWriteScope("src/exporter.ts", scope), "a sibling with the same prefix is outside");
    assert.ok(!inWriteScope("src/import/x.ts", scope));
  });

  test("turns' checks are gathered: files once each, the latest error kept, others not lost to it", () => {
    const recorded = { throughTurnId: "t1", paths: ["README.md"], more: false, error: null };
    assert.deepEqual(
      gatherChecks(recorded, [
        { paths: ["README.md", "a.ts"], more: false, error: null },
        { paths: [], more: false, error: "not saved" },
        { paths: ["b.ts"], more: true, error: null },
      ]),
      { paths: ["README.md", "a.ts", "b.ts"], more: true, error: "not saved" },
    );
    assert.deepEqual(gatherChecks(null, []), { paths: [], more: false, error: null });
  });
});
