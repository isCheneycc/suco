import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeOrchestrationEvent, parseRpcResult } from "./client.ts";
import { RpcMethods } from "./index.ts";

test("git.branchInfo enforces strict XOR target, watchChanges rejects extra fields, and ownershipChanged guards scope", () => {
  const { params } = RpcMethods["git.branchInfo"];
  for (const invalid of [{}, { projectId: "p1", threadId: "t1" }, { threadId: "t1", extra: true }]) {
    assert.equal(params.safeParse(invalid).success, false, `should reject ${JSON.stringify(invalid)}`);
  }

  assert.deepEqual(parseRpcResult("git.watchChanges", { top: "/repo" }), { top: "/repo" });
  assert.throws(() => parseRpcResult("git.watchChanges", { top: "/repo", checkoutId: "chk-1", extra: 1 }));

  const base = { sequence: 7, eventId: "e7", occurredAt: 1000, commandId: null, type: "files.ownershipChanged" };
  assert.ok(decodeOrchestrationEvent({ ...base, payload: { turnId: "turn-1" } }));
  assert.equal(decodeOrchestrationEvent({ ...base, payload: { turnId: "turn-1", workspaceId: null } }), null);
  assert.equal(decodeOrchestrationEvent({ ...base, payload: { workspaceId: "ws-1" } }), null);
});
