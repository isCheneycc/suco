import assert from "node:assert/strict";
import { test } from "node:test";
import { withFallbackLocale } from "../../stores/i18n.ts";
import { fieldsOf, formContent } from "./elicitation.ts";

const schema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties,
  required,
});

test("single choices come from enum (named by enumNames) or oneOf const/title", () => {
  const fields = fieldsOf(
    schema({
      size: { type: "string", enum: ["s", "l"], enumNames: ["Small", "Large"] },
      color: { type: "string", oneOf: [{ const: "#f00", title: "Red" }, { const: "#00f" }] },
    }),
  );
  assert.deepEqual(
    fields.map((f) => (f.type === "choice" ? f.options : f.type)),
    [
      [
        { value: "s", label: "Small" },
        { value: "l", label: "Large" },
      ],
      [
        { value: "#f00", label: "Red" },
        { value: "#00f", label: "#00f" },
      ],
    ],
  );
  assert.deepEqual(formContent(fields, { size: "l", color: "#f00" }), { content: { size: "l", color: "#f00" } });
  assert.ok("error" in formContent(fields, { size: "m" }), "a value outside the options is refused");
});

test("multiple choices come from items.enum or items.anyOf, within minItems and maxItems", () => {
  const fields = fieldsOf(
    schema(
      {
        tags: {
          type: "array",
          items: { anyOf: [{ const: "a", title: "A" }, { const: "b", title: "B" }, { const: "c" }] },
          minItems: 2,
          maxItems: 2,
        },
      },
      ["tags"],
    ),
  );
  assert.equal(fields[0]?.type, "multi");
  assert.deepEqual(formContent(fields, { tags: ["a"] }), { error: "tags：至少选 2 项" });
  assert.deepEqual(formContent(fields, { tags: ["a", "b", "c"] }), { error: "tags：最多选 2 项" });
  assert.deepEqual(formContent(fields, { tags: ["a", "c"] }), { content: { tags: ["a", "c"] } });
});

test("an optional field left empty is left out, even with limits", () => {
  const fields = fieldsOf(
    schema({
      name: { type: "string", minLength: 3 },
      age: { type: "integer", minimum: 18 },
      tags: { type: "array", items: { enum: ["a"] }, minItems: 1 },
    }),
  );
  assert.deepEqual(formContent(fields, { name: "  ", tags: [] }), { content: {} });
});

test("strings keep to their length in characters and numbers to their bounds", () => {
  const fields = fieldsOf(
    schema(
      {
        name: { type: "string", title: "名字", minLength: 2, maxLength: 3 },
        age: { type: "integer", title: "年龄", minimum: 18, maximum: 120 },
        ratio: { type: "number", minimum: 0, maximum: 1 },
      },
      ["name", "age"],
    ),
  );
  assert.deepEqual(formContent(fields, { name: "", age: "20" }), { error: "名字：必填" });
  assert.deepEqual(formContent(fields, { name: "王", age: "20" }), { error: "名字：至少 2 个字" });
  assert.deepEqual(formContent(fields, { name: "😀😀😀", age: "20" }), { content: { name: "😀😀😀", age: 20 } });
  assert.deepEqual(formContent(fields, { name: "王小明明", age: "20" }), { error: "名字：最多 3 个字" });
  assert.deepEqual(formContent(fields, { name: "王二", age: "17" }), { error: "年龄：不能小于 18" });
  assert.deepEqual(formContent(fields, { name: "王二", age: "20.5" }), { error: "年龄：请填整数" });
  assert.deepEqual(formContent(fields, { name: "王二", age: "20", ratio: "1.5" }), { error: "ratio：不能大于 1" });
  assert.deepEqual(formContent(fields, { name: "王二", age: "20", ratio: "0.5" }), {
    content: { name: "王二", age: 20, ratio: 0.5 },
  });
});

test("a boolean left alone is false when required and left out when optional", () => {
  const fields = fieldsOf(schema({ agree: { type: "boolean" }, notify: { type: "boolean" } }, ["agree"]));
  assert.deepEqual(formContent(fields, {}), { content: { agree: false } });
  assert.deepEqual(formContent(fields, { notify: false }), { content: { agree: false, notify: false } });
  const named = fieldsOf(schema({ constructor: { type: "boolean" }, toString: { type: "string" } }));
  assert.deepEqual(formContent(named, {}), { content: {} });
});

test("required asks for the field, not for a choice", () => {
  const fields = fieldsOf(
    schema(
      {
        none: { type: "array", items: { enum: ["a"] }, minItems: 0, maxItems: 0 },
        blank: { type: "string", enum: ["", "x"], enumNames: ["无", "X"] },
      },
      ["none", "blank"],
    ),
  );
  assert.deepEqual(formContent(fields, { blank: "" }), { content: { none: [], blank: "" } });
  assert.deepEqual(formContent(fields, {}), { error: "blank：必选" });
});

test("a field this form cannot show is unsupported", () => {
  const fields = fieldsOf(
    schema({
      nested: { type: "object", properties: {} },
      mixed: { type: "string", oneOf: [{ const: "a" }, { type: "number" }] },
      numbers: { type: "string", enum: [1, 2] },
      size: { type: "integer", enum: [1, 2] },
    }),
  );
  assert.deepEqual(
    fields.map((f) => f.type),
    ["unsupported", "unsupported", "unsupported", "unsupported"],
  );
});

test("R3-1/R3-2/R3-3: enum+minLength enforced, oneOf empty-string option allowed, top-level combinators unsupported", () => {
  // R3-1: enum combined with minLength rejects short enum values.
  const combo = fieldsOf(schema({ code: { type: "string", enum: ["X", "LONG"], minLength: 2 } }, ["code"]));
  assert.equal(combo[0]?.type, "choice");
  assert.deepEqual(formContent(combo, { code: "X" }), { error: "code：至少 2 个字" });
  assert.deepEqual(formContent(combo, { code: "LONG" }), { content: { code: "LONG" } });

  // R3-2: oneOf with empty-string const "" is valid and selectable.
  const emptyOneOf = fieldsOf(
    schema(
      {
        q1: {
          type: "string",
          oneOf: [
            { const: "", title: "无" },
            { const: "B", title: "B" },
          ],
        },
      },
      ["q1"],
    ),
  );
  assert.equal(emptyOneOf[0]?.type, "choice");
  assert.deepEqual(formContent(emptyOneOf, { q1: "" }), { content: { q1: "" } });
  assert.deepEqual(formContent(emptyOneOf, { q1: "B" }), { content: { q1: "B" } });

  // R3-3: top-level unsupported combinators or field pattern flag `unsupported` without `schemaTruncated`.
  const topCombinator = fieldsOf({
    type: "object",
    anyOf: [{ required: ["a"] }, { required: ["b"] }],
    properties: { a: { type: "string" }, b: { type: "string" } },
  });
  assert.equal(
    topCombinator.some((f) => f.type === "unsupported"),
    true,
  );

  const patternField = fieldsOf(schema({ code: { type: "string", pattern: "^[A-Z]+$" } }, ["code"]));
  assert.equal(patternField[0]?.type, "unsupported");

  // R4-2: duplicate `const` branches in `oneOf` (`""`, `""`, `"B"`) exclude `""` (matches 2 branches) and accept `"B"`.
  const dupOneOf = fieldsOf(
    schema(
      {
        code: {
          type: "string",
          oneOf: [
            { const: "", title: "空 A" },
            { const: "", title: "空 B" },
            { const: "B", title: "选项 B" },
          ],
        },
      },
      ["code"],
    ),
  );
  assert.equal(dupOneOf[0]?.type, "choice");
  if (dupOneOf[0]?.type === "choice") {
    assert.deepEqual(dupOneOf[0].options, [{ value: "B", label: "选项 B" }]);
  }
  assert.ok("error" in formContent(dupOneOf, { code: "" }));
  assert.deepEqual(formContent(dupOneOf, { code: "B" }), { content: { code: "B" } });
});

test("elicitation validation uses singular/plural English copy for 1 vs 2 items and characters", () => {
  const fields = fieldsOf(
    schema(
      {
        tagsOne: { type: "array", minItems: 1, maxItems: 1, items: { type: "string", enum: ["a", "b"] } },
        tagsTwo: { type: "array", minItems: 2, maxItems: 2, items: { type: "string", enum: ["a", "b", "c"] } },
        charOne: { type: "string", minLength: 1, maxLength: 1 },
        charTwo: { type: "string", minLength: 2, maxLength: 2 },
      },
      ["tagsOne", "tagsTwo", "charOne", "charTwo"],
    ),
  );
  const byKey = new Map(fields.map((f) => [f.key, f]));

  withFallbackLocale("en", () => {
    assert.deepEqual(formContent([byKey.get("tagsOne")!], { tagsOne: [] }), {
      error: "tagsOne: select at least 1 item",
    });
    assert.deepEqual(formContent([byKey.get("tagsOne")!], { tagsOne: ["a", "b"] }), {
      error: "tagsOne: select at most 1 item",
    });
    assert.deepEqual(formContent([byKey.get("tagsTwo")!], { tagsTwo: ["a"] }), {
      error: "tagsTwo: select at least 2 items",
    });
    assert.deepEqual(formContent([byKey.get("tagsTwo")!], { tagsTwo: ["a", "b", "c"] }), {
      error: "tagsTwo: select at most 2 items",
    });
    assert.deepEqual(formContent([byKey.get("charOne")!], { charOne: "ab" }), {
      error: "charOne: at most 1 character",
    });
    assert.deepEqual(formContent([byKey.get("charTwo")!], { charTwo: "a" }), {
      error: "charTwo: at least 2 characters",
    });
    assert.deepEqual(formContent([byKey.get("charTwo")!], { charTwo: "abc" }), {
      error: "charTwo: at most 2 characters",
    });
  });

  // Also test minLength=1 on choice field with empty string option
  const choiceMinOne = fieldsOf(schema({ choice: { type: "string", enum: ["", "a"], minLength: 1 } }, ["choice"]));
  withFallbackLocale("en", () => {
    assert.deepEqual(formContent(choiceMinOne, { choice: "" }), {
      error: "choice: at least 1 character",
    });
  });
});
