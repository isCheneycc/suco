import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCsv } from "./csv.ts";

test("RFC records, embedded separators and newlines, escape pairs, BOM and final empty cells", () => {
  assert.deepEqual(parseCsv('\ufeffa,b,c\r\n"a,b","x\r\ny","say ""hi"""\r\n,,\r\n'), {
    headers: ["a", "b", "c"],
    rows: [
      ["a,b", "x\r\ny", 'say "hi"'],
      ["", "", ""],
    ],
    truncated: false,
  });
  assert.deepEqual(parseCsv(""), { headers: [], rows: [], truncated: false });
  assert.deepEqual(parseCsv('a\n""').rows, [[""]]);
  assert.deepEqual(parseCsv('a\tb\n"q\tt"\t1,2', "\t").rows, [["q\tt", "1,2"]]);
});
test("limits include all data at equality, report excess and incomplete quotes", () => {
  assert.deepEqual(parseCsv("a,b\n1,2\n", ",", 1, 2), { headers: ["a", "b"], rows: [["1", "2"]], truncated: false });
  assert.deepEqual(parseCsv("a,b\n1,2,3\n4,5", ",", 1, 2), {
    headers: ["a", "b"],
    rows: [["1", "2"]],
    truncated: true,
  });
  assert.equal(parseCsv("a\n1\n2", ",", 1).truncated, true);
  assert.equal(parseCsv('a\n"open').truncated, true);
  assert.deepEqual(parseCsv("a,\n1,2,3").headers, ["a", "2", "3"]);
});
