import assert from "node:assert/strict";
import { test } from "node:test";
import type { LiveSession } from "@suco/protocol";
import { pluginsFor, withSessionPlugins } from "./sessionPlugins.ts";

const session = (threadId: string, plugins: LiveSession["plugins"], state: LiveSession["state"] = "open") =>
  ({ threadId, state, plugins }) as LiveSession;
const kit = [{ id: "review-kit", name: "review-kit", version: "1.2.0" }];
const user = [{ id: "verbs@builtin", name: "verbs", version: null }];

test("what a session loaded stays after it closes; a thread on another provider shows that provider's list", () => {
  let kept = withSessionPlugins(new Map(), [session("t1", { provider: "claude", list: kit })]);
  kept = withSessionPlugins(kept, [session("t1", null, "closed"), session("t2", null)]);
  assert.deepEqual(pluginsFor(kept, "t1", "claude", user), kit, "the closed session's plugins are kept");
  assert.deepEqual(pluginsFor(kept, "t1", "codex", null), null, "switched to Codex: Codex's own, not Claude's");
  assert.deepEqual(pluginsFor(kept, "t2", "claude", user), user, "no session reported: the provider's list");
});
