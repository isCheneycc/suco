import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { z } from "zod";
import {
  decodeOrchestrationEvent,
  eventSchemaFactories,
  FORBIDDEN_UI_ACTION_IDS,
  getHostMessageVariantSchema,
  getOrchestrationEventSchema,
  getRpcResultSchema,
  hostMessageVariantFactories,
  isSafeUiActionId,
  isUiActionSlashCommand,
  isUiSubmittedActionRef,
  parseHostMessage,
  parseRpcResult,
  rpcResultFactories,
  UiSubmittedActionRef,
  type HostMessageType,
  type OrchestrationEventType,
  type RpcMethod,
} from "./client.ts";
import { HostMessage, OrchestrationEvent, RpcMethods } from "./index.ts";

describe("@suco/protocol/client equivalence & lazy contract", () => {
  test("client entrypoint does not expose Host-only command/RPC-params runtime schemas", async () => {
    const clientModule = (await import("./client.ts")) as Record<string, unknown>;
    for (const hostOnly of [
      "ClientCommand",
      "InternalCommand",
      "Command",
      "CommandEnvelope",
      "CommandRejectionCode",
      "CommandScopes",
      "RpcMethods",
      "ClientMessage",
      "HostMessage",
      "OrchestrationEvent",
    ]) {
      assert.equal(Object.hasOwn(clientModule, hostOnly), false, `client.ts should not export runtime ${hostOnly}`);
    }
  });

  test("rpcResultFactories covers every RpcMethods key and shares identical schema instances", () => {
    const methodKeys = Object.keys(RpcMethods).toSorted();
    const factoryKeys = Object.keys(rpcResultFactories).toSorted();
    assert.deepEqual(factoryKeys, methodKeys);

    for (const method of methodKeys as RpcMethod[]) {
      assert.equal(
        getRpcResultSchema(method),
        RpcMethods[method].result,
        `RpcMethods[${method}].result must reuse getRpcResultSchema(${method})`,
      );
    }
  });

  test("rollback previews keep full requests compatible and distinguish pending from no files", () => {
    const method = "thread.rollbackPreview";
    const { params } = RpcMethods[method];
    const target = { threadId: "thread", fromTurnId: "turn" };
    const scope = "1:turn:9";
    assert.deepEqual(params.parse(target), target);
    for (const fileCheck of ["defer", { expectedScope: scope }]) {
      assert.deepEqual(params.parse({ ...target, fileCheck }), { ...target, fileCheck });
    }
    assert.throws(() => params.parse({ ...target, fileCheck: {} }));
    const empty = { scope, turns: 1, messages: 1, files: null, filesUnavailable: null, frozenRestore: null };
    const pending = { ...empty, filesPending: true };
    assert.deepEqual(parseRpcResult(method, empty), empty);
    assert.deepEqual(parseRpcResult(method, pending), pending);
    assert.throws(() => parseRpcResult(method, { ...pending, filesUnavailableReason: "restore_busy" }));
    assert.throws(() =>
      parseRpcResult(method, { ...pending, files: { files: [], total: 0, planId: "plan", expiresAt: 100 } }),
    );
  });

  test("parseRpcResult matches RpcMethods[method].result.parse on valid and invalid payloads", () => {
    assert.deepEqual(parseRpcResult("host.ping", {}), RpcMethods["host.ping"].result.parse({}));
    assert.deepEqual(
      parseRpcResult("orchestration.dispatch", { duplicate: false }),
      RpcMethods["orchestration.dispatch"].result.parse({ duplicate: false }),
    );
    assert.deepEqual(
      parseRpcResult("files.read", { notModified: true }),
      RpcMethods["files.read"].result.parse({ notModified: true }),
    );
    assert.deepEqual(parseRpcResult("git.status", null), RpcMethods["git.status"].result.parse(null));
    const searchSample = {
      hits: [
        {
          itemId: "i1",
          ordinal: 7,
          kind: "assistant_message",
          snippet: "hello world",
          match: { start: 0, length: 5 },
          createdAt: 1000,
        },
      ],
      hasMore: false,
    };
    assert.deepEqual(
      parseRpcResult("thread.search", searchSample),
      RpcMethods["thread.search"].result.parse(searchSample),
    );

    assert.throws(() => parseRpcResult("files.read", { notModified: true, extra: 1 }), z.ZodError);
    assert.throws(() => parseRpcResult("orchestration.dispatch", { duplicate: "no" }), z.ZodError);
    assert.throws(() => parseRpcResult("thread.history", { threadId: "t1" }), z.ZodError);
    assert.throws(
      () => parseRpcResult("thread.search", { hits: [{ itemId: "i1", ordinal: 0 }], hasMore: false }),
      z.ZodError,
    );
  });

  test("parseHostMessage matches HostMessage.parse across variants, defaults, refinements, and errors", () => {
    const validFrames: unknown[] = [
      {
        type: "welcome",
        mode: "hosted",
        environmentId: "44d18d09-13ea-4da2-a712-31cf95e4d881",
        hostInstanceId: "d3a87d63-8a5b-4353-8532-5e6aebfdf6e2",
        protocolVersion: 51,
        hostPid: 1234,
        capabilities: {
          mode: "hosted",
          streams: { orchestration: true },
          actions: {},
          limits: { hostFrameBytes: 8_388_608, clientFrameBytes: 1_048_576, attachmentBytes: 10_000_000 },
        },
      },
      { type: "response", id: "r1", ok: true, result: { ok: 1 } },
      { type: "responseError", id: "r2", error: { code: "not_ready", message: "booting" } },
      { type: "subscribed", stream: "orchestration", cursor: "c1", headCursor: "c2" },
      { type: "eventBatch", stream: "orchestration", prevCursor: "c1", nextCursor: "c2", events: [] },
      {
        type: "snapshot",
        stream: "orchestration",
        cursor: "c1",
        final: true,
        snapshot: {
          projects: [],
          workspaces: [],
          threads: [],
          activeTurns: [],
          queue: [],
          pendingRequests: [],
        },
      },
      { type: "providers", snapshots: [] },
      { type: "live", sessions: [], items: [], final: true },
      {
        type: "live.session",
        session: {
          runtimeInstanceId: "44d18d09-13ea-4da2-a712-31cf95e4d881",
          threadId: "t1",
          state: "open",
          provider: "codex",
          appliedPermissionMode: "ask",
          mcpServers: null,
          plugins: null,
          goal: null,
          suggestion: null,
          messageQuestions: [
            {
              sourceItemId: "turn-1:call_1",
              turnId: "turn-1",
              ordinal: 2,
              questions: [{ title: "Deploy target?", options: ["Staging", "Prod"] }],
              answeredIndices: [],
            },
          ],
          stop: null,
        },
      },
      { type: "live.gitChanged", top: "/repo" },
      { type: "error", error: { code: "internal", message: "boom" } },
    ];

    for (const frame of validFrames) {
      assert.deepEqual(parseHostMessage(frame), HostMessage.parse(frame));
    }

    // Welcome refinement: mode mismatch must fail with ZodError on both paths.
    const mismatchedWelcome = {
      type: "welcome",
      mode: "hosted",
      environmentId: "44d18d09-13ea-4da2-a712-31cf95e4d881",
      hostInstanceId: "d3a87d63-8a5b-4353-8532-5e6aebfdf6e2",
      protocolVersion: 45,
      hostPid: 1234,
      capabilities: {
        mode: "daemon",
        streams: {},
        actions: {},
        limits: { hostFrameBytes: 8_388_608, clientFrameBytes: 1_048_576, attachmentBytes: 10_000_000 },
      },
    };
    assert.throws(() => parseHostMessage(mismatchedWelcome), z.ZodError);
    assert.throws(() => HostMessage.parse(mismatchedWelcome), z.ZodError);

    // Invalid envelopes, prototype keys, and malformed payloads must produce identical ZodError.issues.
    for (const bad of [
      null,
      undefined,
      42,
      "welcome",
      [],
      {},
      { type: 123 },
      { type: "unknown_variant" },
      { type: "toString" },
      { type: "__proto__" },
      { type: "response", id: "r1", ok: false, result: null },
      {
        type: "live.ui",
        ui: {
          threadId: "t1",
          turnId: "turn-1",
          itemId: "item-1",
          entries: [],
        },
      },
      { type: "live.gitChanged" },
    ]) {
      let lazyError: z.ZodError | null = null;
      let unionError: z.ZodError | null = null;
      try {
        parseHostMessage(bad);
      } catch (err) {
        assert.ok(err instanceof z.ZodError, `expected ZodError from parseHostMessage for ${JSON.stringify(bad)}`);
        lazyError = err;
      }
      try {
        HostMessage.parse(bad);
      } catch (err) {
        assert.ok(err instanceof z.ZodError, `expected ZodError from HostMessage.parse for ${JSON.stringify(bad)}`);
        unionError = err;
      }
      assert.ok(lazyError && unionError, `both parsers must reject ${JSON.stringify(bad)}`);
      assert.deepEqual(
        lazyError.issues.map((i) => ({ code: i.code, path: i.path })),
        unionError.issues.map((i) => ({ code: i.code, path: i.path })),
        `ZodError.issues mismatch for ${JSON.stringify(bad)}`,
      );
    }

    // Host discriminated unions retain their full options tuple from the single-source factories.
    assert.equal(HostMessage.options.length, Object.keys(hostMessageVariantFactories).length);
    assert.equal(OrchestrationEvent.options.length, Object.keys(eventSchemaFactories).length);

    // All declared variants are cached deterministically.
    for (const variant of Object.keys(hostMessageVariantFactories) as HostMessageType[]) {
      assert.equal(getHostMessageVariantSchema(variant), getHostMessageVariantSchema(variant));
    }
  });

  test("decodeOrchestrationEvent matches OrchestrationEvent for known, malformed, and unknown types", () => {
    const valid = {
      sequence: 42,
      eventId: "e42",
      occurredAt: 1000,
      commandId: null,
      type: "thread.archived",
      payload: { threadId: "t1", archivedAt: 1000 },
    };
    const decoded = decodeOrchestrationEvent(valid);
    assert.deepEqual(decoded, OrchestrationEvent.parse(valid));
    assert.equal(decoded && decoded.type === "thread.archived" ? decoded.payload.archivedWith : "missing", null);

    // Unknown event type keeps sequence and rawType.
    assert.deepEqual(decodeOrchestrationEvent({ ...valid, type: "future.event" }), {
      sequence: 42,
      type: "unknown",
      rawType: "future.event",
    });

    // Prototype property names are treated as unknown, never matched against Object.prototype.
    assert.deepEqual(decodeOrchestrationEvent({ sequence: 5, type: "toString" }), {
      sequence: 5,
      type: "unknown",
      rawType: "toString",
    });

    // Malformed known event returns null.
    assert.equal(decodeOrchestrationEvent({ ...valid, payload: { threadId: 123 } }), null);

    // Every registered event factory returns a cached schema.
    for (const type of Object.keys(eventSchemaFactories) as OrchestrationEventType[]) {
      assert.equal(getOrchestrationEventSchema(type), getOrchestrationEventSchema(type));
    }

    // Client entrypoint exports UiSubmittedActionRef schema and zero-Zod helpers for Mode A card action submissions.
    const validRef = {
      sourceItemId: "item-1",
      source: "fence" as const,
      blockIndex: 0,
      actionId: "confirm_choice",
    };
    assert.deepEqual(UiSubmittedActionRef.parse(validRef), validRef);
    assert.equal(isUiSubmittedActionRef(validRef), true);
    assert.equal(FORBIDDEN_UI_ACTION_IDS.size, 13);
    assert.equal(isSafeUiActionId("constructor"), false);
    assert.equal(isSafeUiActionId("confirm_choice"), true);
    assert.equal(isUiActionSlashCommand("/clear"), true);
    assert.equal(isUiActionSlashCommand("采用 /src/app.ts 方案"), false);
  });
});
