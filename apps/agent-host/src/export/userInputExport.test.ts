import assert from "node:assert/strict";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { RuntimeRequest } from "@suco/protocol";
import { makeTempDir } from "../temp.ts";
import { Orchestrator } from "../orchestration/orchestrator.ts";
import { handoffRecords } from "../sessions/handoff.ts";
import { openDatabase } from "../storage/db.ts";
import { THREAD_DEFAULTS } from "../testing/fixtures.ts";
import { exportConversations } from "./markdown.ts";

const userInputReq: Extract<RuntimeRequest, { kind: "user_input" }> = {
  kind: "user_input",
  blocking: true,
  questions: [
    {
      id: "q_lang",
      header: "语言",
      question: "首选实现语言？",
      mode: "single",
      options: [
        { id: "ts", label: "TypeScript" },
        { id: "rust", label: "Rust" },
      ],
      allowOther: true,
      isSecret: false,
      required: true,
    },
    {
      id: "q_token",
      header: "令牌",
      question: "输入密钥",
      mode: "text",
      options: [],
      allowOther: false,
      isSecret: true,
      required: true,
    },
  ],
};

function buildThreadWithUserInputs() {
  const db = openDatabase(":memory:");
  const orchestrator = new Orchestrator(db);
  let seq = 0;
  const run = (command: Parameters<Orchestrator["dispatch"]>[0]["command"]) =>
    orchestrator.dispatch({ commandId: `c-${++seq}`, command });

  run({ type: "thread.create", threadId: "t1", projectId: null, title: "User Input Export", ...THREAD_DEFAULTS });
  run({ type: "thread.sendMessage", threadId: "t1", messageId: "m1", text: "帮我初始化项目" });
  const turn = orchestrator.readModel.activeTurn("t1")!;
  assert.ok(turn);

  run({
    type: "request.record",
    runtimeInstanceId: "00000000-0000-4000-a000-000000000001",
    threadId: "t1",
    turnId: turn.id,
    requestId: "r-submit",
    request: userInputReq,
  });
  run({
    type: "request.respond",
    threadId: "t1",
    requestId: "r-submit",
    runtimeInstanceId: "00000000-0000-4000-a000-000000000001",
    pendingVersion: 1,
    answer: {
      kind: "user_input",
      action: "submit",
      answers: {
        q_lang: { optionIds: ["ts"], text: null },
        q_token: { optionIds: [], text: null, redacted: true },
      },
    },
  });
  run({
    type: "request.markDelivery",
    threadId: "t1",
    requestId: "r-submit",
    status: "delivered",
  });

  run({
    type: "request.record",
    runtimeInstanceId: "00000000-0000-4000-a000-000000000001",
    threadId: "t1",
    turnId: turn.id,
    requestId: "r-failed",
    request: userInputReq,
  });
  run({
    type: "request.respond",
    threadId: "t1",
    requestId: "r-failed",
    runtimeInstanceId: "00000000-0000-4000-a000-000000000001",
    pendingVersion: 1,
    answer: {
      kind: "user_input",
      action: "submit",
      answers: {
        q_lang: { optionIds: ["rust"], text: null },
        q_token: { optionIds: [], text: null, redacted: true },
      },
    },
  });
  run({
    type: "request.markDelivery",
    threadId: "t1",
    requestId: "r-failed",
    status: "failed",
  });

  run({
    type: "request.record",
    runtimeInstanceId: "00000000-0000-4000-a000-000000000001",
    threadId: "t1",
    turnId: turn.id,
    requestId: "r-decline",
    request: {
      kind: "user_input",
      blocking: false,
      questions: [
        {
          id: "q_opt",
          header: null,
          question: "要不要加 CI？",
          mode: "text",
          options: [],
          allowOther: false,
          isSecret: false,
          required: true,
        },
      ],
    },
  });
  run({
    type: "request.respond",
    threadId: "t1",
    requestId: "r-decline",
    runtimeInstanceId: "00000000-0000-4000-a000-000000000001",
    pendingVersion: 1,
    answer: { kind: "user_input", action: "decline", answers: {} },
  });
  run({
    type: "request.markDelivery",
    threadId: "t1",
    requestId: "r-decline",
    status: "delivered",
  });

  // R2-4: declined request whose delivery failed MUST export "发送失败", not "已跳过".
  run({
    type: "request.record",
    runtimeInstanceId: "00000000-0000-4000-a000-000000000001",
    threadId: "t1",
    turnId: turn.id,
    requestId: "r-decline-failed",
    request: {
      kind: "user_input",
      blocking: false,
      questions: [
        {
          id: "q_skip_fail",
          header: null,
          question: "跳过失败测试题？",
          mode: "text",
          options: [],
          allowOther: false,
          isSecret: false,
          required: true,
        },
      ],
    },
  });
  run({
    type: "request.respond",
    threadId: "t1",
    requestId: "r-decline-failed",
    runtimeInstanceId: "00000000-0000-4000-a000-000000000001",
    pendingVersion: 1,
    answer: { kind: "user_input", action: "decline", answers: {} },
  });
  run({
    type: "request.markDelivery",
    threadId: "t1",
    requestId: "r-decline-failed",
    status: "uncertain",
  });

  run({
    type: "item.record",
    threadId: "t1",
    turnId: turn.id,
    itemId: "a1",
    content: { kind: "assistant_message", text: "已按 TypeScript 初始化完成。" },
  });
  run({
    type: "turn.markCompleted",
    threadId: "t1",
    turnId: turn.id,
    status: "completed",
    error: null,
    usage: null,
  });

  return { db, orchestrator };
}

describe("user_input handoff queries & markdown export", () => {
  test("handoffSource, recordsByRef, and handoffRecords include submitted public user_input and never expose secret text", () => {
    const { db, orchestrator } = buildThreadWithUserInputs();
    try {
      const source = orchestrator.readModel.handoffSource("t1", "new-conv", 0, 9999, 50);
      const submitReq = source.requests.find((r) => r.id === "r-submit");
      assert.ok(submitReq);
      // Declined and failed-delivery requests are excluded from handoff decisions.
      assert.equal(
        source.requests.some((r) => r.id === "r-decline"),
        false,
      );
      assert.equal(
        source.requests.some((r) => r.id === "r-failed"),
        false,
      );

      // Re-reading by ref (`r<ordinal>`) preserves user_input record.
      const byRef = orchestrator.readModel.recordsByRef("t1", [`r${submitReq.ordinal}`]);
      assert.equal(
        byRef.requests.some((r) => r.id === "r-submit"),
        true,
      );

      const rendered = handoffRecords(source, "/tmp");
      const userInputEntry = rendered.find((r) => r.kind === "user_input" && r.text.includes("首选实现语言"));
      assert.ok(userInputEntry);
      assert.ok(userInputEntry.text.includes("TypeScript"));
      assert.ok(userInputEntry.text.includes("[secret answer provided; omitted]"));
    } finally {
      db.close();
    }
  });

  test("exportConversations includes user_input records in ordinal order with redacted secret answers and terminal states", async () => {
    const { db, orchestrator } = buildThreadWithUserInputs();
    const outDir = makeTempDir("suco-export-user-input-");
    try {
      const { folder, files } = await exportConversations(orchestrator.readModel, outDir);
      assert.equal(files, 1);
      const mdFiles = readdirSync(folder).filter((f) => f.endsWith(".md"));
      assert.equal(mdFiles.length, 1);
      const md = readFileSync(join(folder, mdFiles[0]!), "utf8");
      const idxUser = md.indexOf("帮我初始化项目");
      const idxSubmit = md.indexOf("首选实现语言？");
      const idxDecline = md.indexOf("要不要加 CI？");
      const idxAssistant = md.indexOf("已按 TypeScript 初始化完成。");
      assert.ok(idxUser >= 0 && idxSubmit > idxUser && idxDecline > idxSubmit && idxAssistant > idxDecline);
      assert.ok(md.includes("TypeScript"));
      assert.ok(md.includes("已提交（已隐藏）"));
      assert.ok(md.includes("发送失败"));
      assert.ok(md.includes("已跳过"));
      // R2-4: uncertain decline renders 投递未确认 (not 已跳过).
      const skipFailSection = md.slice(md.indexOf("跳过失败测试题？"));
      assert.ok(skipFailSection.includes("投递未确认"));
      assert.equal(skipFailSection.includes("已跳过"), false);
    } finally {
      db.close();
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});
