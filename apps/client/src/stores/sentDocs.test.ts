import assert from "node:assert/strict";
import { test } from "node:test";
import { recalledDoc, rememberDoc, type SentDoc } from "./sentDocs.ts";

const entry = (id: string, text: string, references: string[] = []): SentDoc => ({
  id,
  doc: { text },
  text,
  references,
});

test("a sent document comes back while the message is still what was sent; the oldest go past the limit", () => {
  let list: SentDoc[] = [];
  list = rememberDoc(list, entry("m1", "one", ["a"]), 2);
  list = rememberDoc(list, entry("m2", "two"), 2);
  assert.deepEqual(recalledDoc(list, "m1", "one", ["a"]), { text: "one" });
  assert.equal(recalledDoc(list, "m1", "one, edited in the queue", ["a"]), null, "text no longer what was sent");
  assert.equal(recalledDoc(list, "m1", "one", []), null, "an edit dropped the reference, even if the text came back");
  assert.equal(recalledDoc(list, "other", "one", []), null);
  list = rememberDoc(list, entry("m3", "three"), 2);
  assert.deepEqual(
    list.map((d) => d.id),
    ["m2", "m3"],
  );
  list = rememberDoc(list, entry("m2", "two again"), 2);
  assert.deepEqual(
    list.map((d) => d.id),
    ["m3", "m2"],
    "remembered again: the newest",
  );
});

test("recalledDoc invalidates cache when skills metadata changed even if text matches", () => {
  const skill = [{ start: 0, end: 7, name: "deploy", invocation: { kind: "skill" as const, source: "repo" } }];
  const list = rememberDoc([], { id: "m1", doc: { ok: true }, text: "$deploy", references: [], skills: skill }, 4);
  assert.deepEqual(recalledDoc(list, "m1", "$deploy", [], skill), { ok: true });
  assert.equal(recalledDoc(list, "m1", "$deploy", [], []), null, "dropped skills must miss cache");
  assert.equal(recalledDoc(list, "m1", "$deploy", [], undefined), null, "undefined skills must miss cache");
});
