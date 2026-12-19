import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { extractCommandTitle, inferCommandActions } from "./commandSemantics.ts";

describe("commandSemantics", () => {
  test("extractCommandTitle selects readable title and skips echoes", () => {
    assert.equal(extractCommandTitle(["Check git status", "git status"], "git status"), "Check git status");
    assert.equal(extractCommandTitle(["git status", "  ", "List changes"], "git status"), "List changes");
    assert.equal(extractCommandTitle(["cat package.json"], '/bin/zsh -lc "cat package.json"'), undefined);
    assert.equal(extractCommandTitle([null, undefined, "   "], "ls"), undefined);
  });

  test("inferCommandActions recognizes pure read/list/search commands and common readonly pipelines", () => {
    assert.deepEqual(inferCommandActions("cat package.json"), [
      { type: "read", name: "package.json", path: "package.json" },
    ]);
    assert.deepEqual(inferCommandActions("sed -n '1,40p' apps/client/App.tsx"), [
      { type: "read", name: "App.tsx", path: "apps/client/App.tsx" },
    ]);
    assert.deepEqual(inferCommandActions("nl -ba src/main.ts | sed -n '1,80p'"), [
      { type: "read", name: "main.ts", path: "src/main.ts" },
    ]);
    assert.deepEqual(inferCommandActions("ls -la apps/client/src | head -n 60"), [
      { type: "list", path: "apps/client/src" },
    ]);
    assert.deepEqual(inferCommandActions("tree -L 2 src"), [{ type: "list", path: "src" }]);
    assert.deepEqual(inferCommandActions("rg --files src -g '*.ts'"), [{ type: "search", query: "*.ts", path: "src" }]);
    assert.deepEqual(inferCommandActions("rg --files src"), [{ type: "list", path: "src" }]);
    assert.deepEqual(inferCommandActions("rg --files | rg 'EpisodeRow'"), [
      { type: "search", query: "EpisodeRow", path: null },
    ]);
    assert.deepEqual(inferCommandActions('rg -n "foo|bar" apps/client/src | head -n 20'), [
      { type: "search", query: "foo|bar", path: "apps/client/src" },
    ]);
    assert.deepEqual(inferCommandActions("find apps/client/src -name '*.ts' | sort | uniq"), [
      { type: "search", query: "*.ts", path: "apps/client/src" },
    ]);
    assert.deepEqual(inferCommandActions("ls src && grep -rn TODO src"), [
      { type: "list", path: "src" },
      { type: "search", query: "TODO", path: "src" },
    ]);
    assert.deepEqual(inferCommandActions("git grep -n EpisodeRow apps/client"), [
      { type: "search", query: "EpisodeRow", path: "apps/client" },
    ]);
  });

  test("inferCommandActions conservatively rejects mutating, newline-chained writes, output flags, and unsafe sed", () => {
    assert.equal(inferCommandActions("exit 2"), undefined);
    assert.equal(inferCommandActions("pnpm test"), undefined);
    assert.equal(inferCommandActions("git status"), undefined);
    assert.equal(inferCommandActions("cat foo.txt > bar.txt"), undefined);
    assert.equal(inferCommandActions("cat package.json\nrm -f build.log"), undefined);
    assert.equal(inferCommandActions("ls src\ngit add src"), undefined);
    assert.equal(inferCommandActions("cat a.txt | sort -o b.txt"), undefined);
    assert.equal(inferCommandActions("cat a.txt | sort -uo b.txt"), undefined);
    assert.equal(inferCommandActions("cat a.txt | sort --out=b.txt"), undefined);
    assert.equal(inferCommandActions("cat a.txt | uniq out.txt"), undefined);
    assert.equal(inferCommandActions("sh -c 'cat a' && touch 'b'"), undefined);
    assert.equal(inferCommandActions("rg --pre ./filter abc src"), undefined);
    assert.equal(inferCommandActions("tree -L 2 -o tree.txt src"), undefined);
    assert.equal(inferCommandActions("sed -i '' 's/a/b/g' foo.txt"), undefined);
    assert.equal(inferCommandActions("sed -n '1,10w part.txt' input.txt"), undefined);
    assert.equal(inferCommandActions("nl -ba src/main.ts | sed -n '1,10w out.txt'"), undefined);
    assert.equal(inferCommandActions("find . -name '*.tmp' -delete"), undefined);
    assert.equal(inferCommandActions("ls src && rm -rf tmp"), undefined);
    assert.equal(inferCommandActions("cat $(echo a)"), undefined);
    assert.equal(inferCommandActions("grep foo a.txt | tee out.txt"), undefined);
  });
});
