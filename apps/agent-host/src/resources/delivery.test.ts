import assert from "node:assert/strict";
import { test } from "node:test";
import { explicitArtifactLinks } from "./delivery.ts";

test("explicit delivery recognizes inline and reference links in reading order, without granting mentions", () => {
  const links = explicitArtifactLinks(
    [
      '![image][shot] [file](<suco://artifact/two> "title") [again][shot]',
      "",
      "[shot]: suco://artifact/one",
      "[unused]: suco://artifact/unused",
      "",
      "suco://artifact/bare <suco://artifact/auto> `[example](suco://artifact/code)`",
      "",
      "~~~md",
      "![example](suco://artifact/fence)",
      "~~~",
      "",
      "> [quoted](suco://artifact/quote)",
      "",
      "> [hidden]: suco://artifact/quoted-definition",
      "",
      "[hidden]: suco://artifact/duplicate",
      "",
      "[uses quote][hidden] [input](suco://input/id) [path](./file.txt)",
      "",
      "<img src='suco://artifact/html'>",
    ].join("\n"),
  );
  assert.deepEqual(
    [...links],
    [
      ["suco://artifact/one", "visible"],
      ["suco://artifact/two", "visible"],
    ],
  );
});
