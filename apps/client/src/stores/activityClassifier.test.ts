import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { classifyToolActivity } from "./activityClassifier.ts";

describe("activityClassifier", () => {
  test("distinguishes research subagents (Antigravity / Claude) while keeping Codex spawn_agent and general subagents as subagent (separate from Suco delegate)", () => {
    const agyResearch = classifyToolActivity({
      kind: "other",
      name: "invoke_subagent",
      input: { TypeName: "research", Role: "Codebase Researcher", Prompt: "Map render path" },
      title: "Codebase Researcher",
      category: "agent",
    });
    assert.equal(agyResearch.action, "research");
    assert.equal(agyResearch.icon, "search");
    assert.equal(agyResearch.liveDisplay.kind, "target");
    assert.equal(agyResearch.liveDisplay.target, "Codebase Researcher");

    const claudeExplore = classifyToolActivity({
      kind: "other",
      name: "Agent",
      input: { subagent_type: "Explore", description: "Check auth middleware" },
    });
    assert.equal(claudeExplore.action, "research");
    assert.equal(claudeExplore.icon, "search");
    assert.equal(claudeExplore.liveDisplay.kind, "target");
    assert.equal(claudeExplore.liveDisplay.target, "Check auth middleware");

    // Matches actual Codex Host `collabInput()` output shape (prompt/model/reasoningEffort/receiverThreadIds/agentsStates).
    const codexSpawn = classifyToolActivity({
      kind: "other",
      name: "spawn_agent",
      input: {
        prompt: "Trace SQLite queries",
        model: "gpt-6.2-sol",
        reasoningEffort: "high",
        receiverThreadIds: [],
        agentsStates: {},
      },
    });
    assert.equal(codexSpawn.action, "subagent");
    assert.equal(codexSpawn.icon, "subagent");

    const generalSubagent = classifyToolActivity({
      kind: "other",
      name: "invoke_subagent",
      input: { TypeName: "self", Role: "Implementation Worker" },
      title: "Implementation Worker",
      category: "agent",
    });
    assert.equal(generalSubagent.action, "subagent");
    assert.equal(generalSubagent.icon, "subagent");

    const workflow = classifyToolActivity({
      kind: "other",
      name: "run_workflow",
      input: { Description: "Parallel audit" },
      title: "Parallel audit",
      category: "agent",
    });
    assert.equal(workflow.action, "workflow");
    assert.equal(workflow.icon, "subagent");
  });
});
