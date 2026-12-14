import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { RuntimeAnswer, RuntimeRequest } from "@suco/protocol";
import { answerProblem } from "./conversationDecider.ts";
import { hasClientRedactedFlag, redactUserInputAnswer, validateUserInputAnswer } from "./userInputValidation.ts";

const toolApproval: RuntimeRequest = {
  kind: "tool_approval",
  tool: { kind: "command", command: "rm -rf /tmp/x", cwd: "/tmp" },
  reason: null,
  allowForSession: true,
};

const planApproval: RuntimeRequest = {
  kind: "plan_approval",
  plan: "1. Do X",
};

const delegationApproval: RuntimeRequest = {
  kind: "delegation_approval",
  taskId: "task-1",
  title: "Subtask",
  task: "Do work",
  target: { provider: "codex", model: "gpt-6.2-sol", effort: null, speed: null, ultracode: false },
  permissionMode: "auto",
  requesterMode: "ask",
  projectId: null,
  followup: null,
};

const mixedUserInput: Extract<RuntimeRequest, { kind: "user_input" }> = {
  kind: "user_input",
  blocking: true,
  questions: [
    {
      id: "q_single",
      header: "模式",
      question: "选择模式",
      mode: "single",
      options: [
        { id: "fast", label: "快速" },
        { id: "safe", label: "安全" },
      ],
      allowOther: true,
      isSecret: false,
      required: true,
    },
    {
      id: "q_no_other",
      header: null,
      question: "固定单选",
      mode: "single",
      options: [{ id: "only", label: "唯一" }],
      allowOther: false,
      isSecret: false,
      required: true,
    },
    {
      id: "q_multi",
      header: "特性",
      question: "选择特性",
      mode: "multiple",
      options: [
        { id: "a", label: "A" },
        { id: "b", label: "B" },
      ],
      allowOther: true,
      isSecret: false,
      required: false,
    },
    {
      id: "q_text",
      header: null,
      question: "补充说明",
      mode: "text",
      options: [],
      allowOther: false,
      isSecret: false,
      required: false,
    },
    {
      id: "q_secret",
      header: "密钥",
      question: "输入 API Key",
      mode: "text",
      options: [],
      allowOther: false,
      isSecret: true,
      required: true,
    },
  ],
};

describe("approval positive whitelist regression", () => {
  const wrongAnswers: RuntimeAnswer[] = [
    { kind: "user_input", action: "submit", answers: {} },
    { kind: "user_input", action: "decline", answers: {} },
    { kind: "elicitation", action: "accept", content: {} },
  ];

  for (const request of [toolApproval, planApproval, delegationApproval]) {
    test(`${request.kind} rejects non-approve/deny answers and accepts approve/deny`, () => {
      for (const bad of wrongAnswers) {
        assert.notEqual(answerProblem(request, bad), null, `${request.kind} must reject ${bad.kind}`);
      }
      assert.equal(answerProblem(request, { kind: "approve", scope: "once" }), null);
      assert.equal(answerProblem(request, { kind: "deny", message: null }), null);
      // plan_approval & delegation_approval only accept once, not session
      if (request.kind !== "tool_approval") {
        assert.notEqual(answerProblem(request, { kind: "approve", scope: "session" }), null);
      }
    });
  }
});

describe("user_input answer validation & redaction", () => {
  test("rejects wrong answer kind and non-empty answers on decline/cancel", () => {
    assert.notEqual(answerProblem(mixedUserInput, { kind: "approve", scope: "once" }), null);
    assert.equal(answerProblem(mixedUserInput, { kind: "user_input", action: "decline", answers: {} }), null);
    assert.equal(answerProblem(mixedUserInput, { kind: "user_input", action: "cancel", answers: {} }), null);
    assert.notEqual(
      answerProblem(mixedUserInput, {
        kind: "user_input",
        action: "decline",
        answers: { q_single: { optionIds: ["fast"], text: null } },
      }),
      null,
    );
    assert.notEqual(
      answerProblem(mixedUserInput, {
        kind: "user_input",
        action: "cancel",
        answers: { q_text: { optionIds: [], text: "nope" } },
      }),
      null,
    );
  });

  test("validates raw submit answers against question constraints", () => {
    const validRaw: Extract<RuntimeAnswer, { kind: "user_input" }> = {
      kind: "user_input",
      action: "submit",
      answers: {
        q_single: { optionIds: ["fast"], text: null },
        q_no_other: { optionIds: ["only"], text: null },
        q_multi: { optionIds: ["a", "b"], text: "custom extra" },
        q_text: { optionIds: [], text: "hello" },
        q_secret: { optionIds: [], text: "sk-live-secret-123" },
      },
    };
    assert.equal(validateUserInputAnswer(mixedUserInput, validRaw, { secretMode: "raw" }), null);
    assert.equal(hasClientRedactedFlag(validRaw), false);

    // Single-choice "other" (empty optionIds + non-empty text) is valid.
    const singleOther: Extract<RuntimeAnswer, { kind: "user_input" }> = {
      ...validRaw,
      answers: { ...validRaw.answers, q_single: { optionIds: [], text: "自定义模式" } },
    };
    assert.equal(validateUserInputAnswer(mixedUserInput, singleOther, { secretMode: "raw" }), null);

    // Unknown question ID rejected.
    assert.notEqual(
      validateUserInputAnswer(
        mixedUserInput,
        { ...validRaw, answers: { ...validRaw.answers, unknown_q: { optionIds: [], text: "x" } } },
        { secretMode: "raw" },
      ),
      null,
    );

    // Unknown or duplicate option ID rejected.
    assert.notEqual(
      validateUserInputAnswer(
        mixedUserInput,
        { ...validRaw, answers: { ...validRaw.answers, q_single: { optionIds: ["bogus"], text: null } } },
        { secretMode: "raw" },
      ),
      null,
    );
    assert.notEqual(
      validateUserInputAnswer(
        mixedUserInput,
        { ...validRaw, answers: { ...validRaw.answers, q_multi: { optionIds: ["a", "a"], text: null } } },
        { secretMode: "raw" },
      ),
      null,
    );

    // Single choice: >1 optionId or optionId + text mutex rejected.
    assert.notEqual(
      validateUserInputAnswer(
        mixedUserInput,
        { ...validRaw, answers: { ...validRaw.answers, q_single: { optionIds: ["fast", "safe"], text: null } } },
        { secretMode: "raw" },
      ),
      null,
    );
    assert.notEqual(
      validateUserInputAnswer(
        mixedUserInput,
        { ...validRaw, answers: { ...validRaw.answers, q_single: { optionIds: ["fast"], text: "both" } } },
        { secretMode: "raw" },
      ),
      null,
    );

    // allowOther: false rejects free text.
    assert.notEqual(
      validateUserInputAnswer(
        mixedUserInput,
        { ...validRaw, answers: { ...validRaw.answers, q_no_other: { optionIds: [], text: "disallowed" } } },
        { secretMode: "raw" },
      ),
      null,
    );

    // mode: text rejects optionIds.
    assert.notEqual(
      validateUserInputAnswer(
        mixedUserInput,
        { ...validRaw, answers: { ...validRaw.answers, q_text: { optionIds: ["a"], text: "hi" } } },
        { secretMode: "raw" },
      ),
      null,
    );

    // Required question left empty rejected.
    assert.notEqual(
      validateUserInputAnswer(
        mixedUserInput,
        { ...validRaw, answers: { ...validRaw.answers, q_secret: { optionIds: [], text: "   " } } },
        { secretMode: "raw" },
      ),
      null,
    );

    // Client-forged `redacted: true` rejected in raw mode and flagged by helper.
    const forgedRedacted: Extract<RuntimeAnswer, { kind: "user_input" }> = {
      ...validRaw,
      answers: { ...validRaw.answers, q_secret: { optionIds: [], text: null, redacted: true } },
    };
    assert.equal(hasClientRedactedFlag(forgedRedacted), true);
    assert.notEqual(validateUserInputAnswer(mixedUserInput, forgedRedacted, { secretMode: "raw" }), null);
  });

  test("all-optional card allows skipping individual questions but requires at least one answered question", () => {
    const allOptional: Extract<RuntimeRequest, { kind: "user_input" }> = {
      kind: "user_input",
      blocking: true,
      questions: [
        {
          id: "q1",
          header: null,
          question: "可选 1",
          mode: "text",
          options: [],
          allowOther: false,
          isSecret: false,
          required: false,
        },
        {
          id: "q2",
          header: null,
          question: "可选 2",
          mode: "single",
          options: [{ id: "o1", label: "选项 1" }],
          allowOther: false,
          isSecret: false,
          required: false,
        },
      ],
    };

    // Empty submit rejected (user should decline/skip instead).
    assert.notEqual(
      validateUserInputAnswer(
        allOptional,
        { kind: "user_input", action: "submit", answers: {} },
        { secretMode: "raw" },
      ),
      null,
    );
    assert.notEqual(
      validateUserInputAnswer(
        allOptional,
        { kind: "user_input", action: "submit", answers: { q1: { optionIds: [], text: "   " } } },
        { secretMode: "raw" },
      ),
      null,
    );
    // Answering one of the two optional questions is valid.
    assert.equal(
      validateUserInputAnswer(
        allOptional,
        { kind: "user_input", action: "submit", answers: { q2: { optionIds: ["o1"], text: null } } },
        { secretMode: "raw" },
      ),
      null,
    );
  });

  test("decider (secretMode: redacted) rejects raw secret plaintext and accepts Host-redacted answer", () => {
    const raw: Extract<RuntimeAnswer, { kind: "user_input" }> = {
      kind: "user_input",
      action: "submit",
      answers: {
        q_single: { optionIds: ["fast"], text: null },
        q_no_other: { optionIds: ["only"], text: null },
        q_secret: { optionIds: [], text: "super-secret-token" },
      },
    };
    // Direct unredacted secret answer is rejected by decider's answerProblem!
    assert.notEqual(answerProblem(mixedUserInput, raw), null);

    // Host redacts secret questions into { optionIds: [], text: null, redacted: true }.
    const { safe: redacted, hasRedacted } = redactUserInputAnswer(mixedUserInput, raw);
    assert.equal(hasRedacted, true);
    assert.deepEqual(redacted.answers.q_single, { optionIds: ["fast"], text: null });
    assert.deepEqual(redacted.answers.q_secret, { optionIds: [], text: null, redacted: true });
    assert.equal(JSON.stringify(redacted).includes("super-secret-token"), false);
    assert.equal(answerProblem(mixedUserInput, redacted), null);
  });

  test("R1-5 (R2): Host answerProblem rejects generic elicitation accept when schema has unsupported pattern or dangling required", () => {
    const patternReq: RuntimeRequest = {
      kind: "elicitation",
      server: "Antigravity",
      message: "Enter code",
      schema: {
        type: "object",
        properties: { q1_other: { type: "string", title: "Code", pattern: "^[A-Z]+$" } },
        required: ["q1_other"],
      },
      schemaTruncated: false,
      url: null,
    };
    assert.notEqual(
      answerProblem(patternReq, { kind: "elicitation", action: "accept", content: { q1_other: "123" } }),
      null,
    );
    assert.equal(answerProblem(patternReq, { kind: "elicitation", action: "decline", content: null }), null);

    const minLenReq: RuntimeRequest = {
      kind: "elicitation",
      server: "Antigravity",
      message: "Enter 3+ chars",
      schema: {
        type: "object",
        properties: { q1_other: { type: "string", title: "Code", minLength: 3 } },
        required: ["q1_other"],
      },
      schemaTruncated: false,
      url: null,
    };
    assert.notEqual(
      answerProblem(minLenReq, { kind: "elicitation", action: "accept", content: { q1_other: "a" } }),
      null,
    );
    assert.equal(
      answerProblem(minLenReq, { kind: "elicitation", action: "accept", content: { q1_other: "abc" } }),
      null,
    );
  });

  test("R3-1 & R3-2: generic elicitation enforces enum+minLength, additionalProperties:false, and allows empty-string oneOf const", () => {
    // R3-1a: enum + minLength must enforce BOTH membership and length.
    const enumWithMinLen: RuntimeRequest = {
      kind: "elicitation",
      server: "MCP",
      message: "Pick code",
      schema: {
        type: "object",
        properties: {
          code: { type: "string", enum: ["X", "LONG"], minLength: 2 },
        },
        required: ["code"],
      },
      schemaTruncated: false,
      url: null,
    };
    assert.notEqual(
      answerProblem(enumWithMinLen, { kind: "elicitation", action: "accept", content: { code: "X" } }),
      null,
      "enum option violating minLength must be rejected",
    );
    assert.equal(
      answerProblem(enumWithMinLen, { kind: "elicitation", action: "accept", content: { code: "LONG" } }),
      null,
    );

    // R3-1b: additionalProperties: false forbids undeclared keys.
    const strictObj: RuntimeRequest = {
      kind: "elicitation",
      server: "MCP",
      message: "Strict form",
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          name: { type: "string" },
        },
        required: ["name"],
      },
      schemaTruncated: false,
      url: null,
    };
    assert.notEqual(
      answerProblem(strictObj, { kind: "elicitation", action: "accept", content: { name: "ok", extra: "bad" } }),
      null,
      "undeclared key under additionalProperties: false must be rejected",
    );
    assert.equal(answerProblem(strictObj, { kind: "elicitation", action: "accept", content: { name: "ok" } }), null);

    // R3-2: oneOf with valid empty-string const "" allows selecting either "" or "B".
    const emptyChoice: RuntimeRequest = {
      kind: "elicitation",
      server: "Antigravity",
      message: "Choose",
      schema: {
        type: "object",
        properties: {
          q1: {
            type: "string",
            oneOf: [
              { const: "", title: "Empty" },
              { const: "B", title: "Option B" },
            ],
          },
        },
        required: ["q1"],
      },
      schemaTruncated: false,
      url: null,
    };
    assert.equal(answerProblem(emptyChoice, { kind: "elicitation", action: "accept", content: { q1: "B" } }), null);
    assert.equal(answerProblem(emptyChoice, { kind: "elicitation", action: "accept", content: { q1: "" } }), null);

    // R4-2: duplicate `const` branches in `oneOf` (`""`, `""`, `"B"`) violate JSON Schema oneOf uniqueness:
    // `""` matches 2 branches and MUST be rejected, while unique `"B"` is accepted.
    const duplicateOneOf: RuntimeRequest = {
      kind: "elicitation",
      server: "Antigravity",
      message: "Choose unique",
      schema: {
        type: "object",
        properties: {
          code: {
            type: "string",
            oneOf: [
              { const: "", title: "Empty A" },
              { const: "", title: "Empty B" },
              { const: "B", title: "Option B" },
            ],
          },
        },
        required: ["code"],
      },
      schemaTruncated: false,
      url: null,
    };
    assert.notEqual(
      answerProblem(duplicateOneOf, { kind: "elicitation", action: "accept", content: { code: "" } }),
      null,
      "duplicate const in oneOf must be rejected",
    );
    assert.equal(
      answerProblem(duplicateOneOf, { kind: "elicitation", action: "accept", content: { code: "B" } }),
      null,
    );
  });
});
