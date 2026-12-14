import assert from "node:assert/strict";
import { test } from "node:test";
import type { Item } from "@suco/protocol";
import { bringBackText, latestReply, parseSideCommand } from "./sideChat.ts";

test("/side and /btw are the same command, with or without a question; anything else is not", () => {
  assert.equal(parseSideCommand("/side"), "");
  assert.equal(parseSideCommand("  /btw  "), "");
  assert.equal(parseSideCommand("/side 项目代号是什么？"), "项目代号是什么？");
  assert.equal(parseSideCommand("/btw what is the port?\nand why"), "what is the port?\nand why");
  assert.equal(parseSideCommand("/sidebar"), null);
  assert.equal(parseSideCommand("/btwx q"), null);
  assert.equal(parseSideCommand("please /side this"), null);
  assert.equal(parseSideCommand("/goal x"), null);
});

const reply = (id: string, ordinal: number, text: string): Item =>
  ({ id, threadId: "s", turnId: "t", ordinal, createdAt: 1, updatedAt: 1, kind: "assistant_message", text }) as Item;

test("the latest reply with text is what the panel brings back", () => {
  assert.equal(latestReply([]), null);
  assert.equal(
    latestReply([
      reply("a", 2, "LANTERN-91"),
      reply("b", 5, "   "),
      { ...reply("u", 6, ""), kind: "user_message", text: "again?" } as Item,
      reply("c", 4, "the newest"),
    ]),
    "the newest",
  );
});

test("the main conversation gets the reply as the user's message, saying where it is from", () => {
  assert.equal(bringBackText("  结论：用 A  \n"), "来自旁聊：\n\n结论：用 A");
});
