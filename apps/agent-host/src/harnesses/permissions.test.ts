import assert from "node:assert/strict";
import { test } from "node:test";
import { type PermissionMode, SelectablePermissionMode } from "@suco/protocol";
import { codexPermissionOverrides } from "./permissions.ts";

const resolve = (mode: PermissionMode) => codexPermissionOverrides(mode, "/project", "test-model", null);

test("selectable Codex permissions keep ordinary collaboration and independent execution scopes", () => {
  for (const mode of SelectablePermissionMode.options) {
    assert.equal(resolve(mode).collaborationMode.mode, "default");
  }
  assert.equal(resolve("ask").approvalPolicy, "untrusted");
  assert.equal(resolve("ask").sandboxPolicy.type, "readOnly");
  const workspace = resolve("auto").sandboxPolicy;
  assert.ok(workspace.type === "workspaceWrite");
  assert.deepEqual(workspace.writableRoots, ["/project"]);
  assert.equal(workspace.networkAccess, false);
  assert.deepEqual(resolve("review").sandboxPolicy, workspace);
  assert.equal(resolve("review").approvalsReviewer, "auto_review");
  const full = resolve("full");
  assert.equal(full.sandboxPolicy.type, "dangerFullAccess");
  assert.ok(typeof full.approvalPolicy === "object" && full.approvalPolicy.granular.mcp_elicitations);
  assert.equal(resolve("plan").collaborationMode.mode, "plan");
  assert.deepEqual(resolve("plan").sandboxPolicy, { type: "readOnly", networkAccess: false });
});
