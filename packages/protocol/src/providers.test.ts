import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CommandAction,
  ItemContent,
  ModelInfo,
  ModelSelection,
  modelMention,
  modelMentionsIn,
  PICKED_MODEL_PATTERN,
  ProviderId,
  ProviderSnapshot,
  Settings,
  SettingsPatch,
  SideAnchor,
  Task,
  TitleModel,
  ToolCall,
} from "./index.ts";

test("ProviderId accepts open lowercase slugs and rejects invalid identifiers", () => {
  for (const ok of ["claude", "codex", "gemini", "opencode", "acp-v1", "my_agent_2", "a"]) {
    assert.equal(ProviderId.safeParse(ok).success, true, ok);
  }
  for (const bad of ["", "Claude", "-leading", "_leading", "has space", "a/b", "a".repeat(65)]) {
    assert.equal(ProviderId.safeParse(bad).success, false, bad);
  }
});

test("ProviderSnapshot and ModelSelection fill safe defaults for backward compatibility", () => {
  const snapshot = ProviderSnapshot.parse({
    provider: "gemini",
    status: { state: "checking" },
    models: null,
    commands: null,
    plugins: null,
    discoveryError: null,
    quota: null,
    capabilities: {
      steer: false,
      planMode: true,
      contextBreakdown: false,
      promptSuggestions: false,
      ultracode: false,
    },
    updatedAt: 1,
  });
  assert.equal(snapshot.displayName, "");
  assert.equal(snapshot.setup, undefined);
  assert.equal(snapshot.capabilities.skillPrefix, "/");
  assert.equal(snapshot.capabilities.directGoalClear, false);
  assert.equal(snapshot.capabilities.accent, "foreground");
  assert.equal(snapshot.capabilities.mcpStatus, true);
  assert.equal(snapshot.capabilities.mcpStatusHint, undefined);
  assert.equal(snapshot.capabilities.nativeModes, undefined);

  const withoutMcpStatus = ProviderSnapshot.parse({
    provider: "antigravity",
    displayName: "Antigravity",
    status: { state: "checking" },
    models: null,
    commands: null,
    plugins: null,
    discoveryError: null,
    quota: null,
    capabilities: {
      steer: true,
      planMode: true,
      contextBreakdown: false,
      promptSuggestions: false,
      ultracode: false,
      mcpStatus: false,
      mcpStatusHint: "暂不支持实时查询，可在终端运行 agy 后使用 /mcp 查看",
    },
    updatedAt: 1,
  });
  assert.equal(withoutMcpStatus.capabilities.mcpStatus, false);
  assert.equal(withoutMcpStatus.capabilities.mcpStatusHint, "暂不支持实时查询，可在终端运行 agy 后使用 /mcp 查看");

  const selection = ModelSelection.parse({ provider: "gemini", model: "gemini-4-pro", effort: null, speed: null });
  assert.equal(selection.ultracode, false);
});

test("semantic tool fields, assistant phase, task workMs, and generic side anchor parse cleanly", () => {
  const action = CommandAction.parse({ type: "read", name: "app.ts", path: "src/app.ts" });
  const cmd = ToolCall.parse({
    kind: "command",
    command: "cat src/app.ts",
    cwd: "/repo",
    title: "读取 src/app.ts",
    actions: [action, { type: "list", path: null }, { type: "search", query: "foo", path: "src" }],
  });
  assert.equal(cmd.kind, "command");
  assert.equal(cmd.actions?.length, 3);

  const other = ToolCall.parse({
    kind: "other",
    name: "custom_search",
    input: { q: "x" },
    title: "搜索代码",
    category: "search",
  });
  assert.equal(other.kind, "other");
  assert.equal(other.category, "search");

  const imageTool = ToolCall.parse({
    kind: "other",
    name: "view_image",
    input: { path: "/tmp/a.png" },
    category: "image",
  });
  assert.equal(imageTool.kind, "other");
  assert.equal(imageTool.category, "image");

  const skillTool = ToolCall.parse({
    kind: "other",
    name: "Skill",
    input: { skill: "ui-verification" },
    category: "skill",
  });
  assert.equal(skillTool.kind, "other");
  assert.equal(skillTool.category, "skill");

  const msg = ItemContent.parse({ kind: "assistant_message", text: "正在检查…", phase: "commentary" });
  assert.equal(msg.kind, "assistant_message");
  assert.equal(msg.phase, "commentary");

  const legacyTask = Task.parse({
    id: "t1",
    requesterThreadId: "r1",
    childThreadId: "c1",
    title: "Check",
    task: "Check it",
    context: null,
    projectId: null,
    target: { provider: "gemini", model: "gemini-4-pro", effort: null, speed: null },
    contextMode: "task_only",
    permissionMode: "ask",
    source: "agent",
    generation: 1,
    status: "running",
    summary: null,
    error: null,
    outerTaskId: null,
    outerGeneration: null,
    startedAt: 100,
    resultTurnId: null,
    ordinal: 1,
    number: 1,
    waveId: "w1",
    waveTitle: "Check",
    waveStartedAt: 100,
    createdAt: 100,
    updatedAt: 100,
    completedAt: null,
  });
  assert.equal(legacyTask.workMs, 0);

  const anchor = SideAnchor.parse({
    mainProvider: "gemini",
    mainNativeId: "nat-1",
    throughTurnId: "turn-1",
    claudeMessageUuid: null,
    codexLastTurnId: null,
    nativeCut: { nativeTurnId: "nt-1", anchor: "a-1" },
    throughOrdinal: 3,
    mainTurnRunning: false,
    mainRunningPrompt: null,
  });
  assert.deepEqual(anchor.nativeCut, { nativeTurnId: "nt-1", anchor: "a-1" });
});

test("model mentions and settings accept open provider ids", () => {
  const text = `请 @Gemini Pro${modelMention("gemini", "gemini-4-pro", "delegate")} 和 @OpenCode${modelMention("open_code", "o1")}`;
  assert.deepEqual(modelMentionsIn(text), [
    { provider: "gemini", model: "gemini-4-pro", mode: "delegate" },
    { provider: "open_code", model: "o1", mode: null },
  ]);
  const picked = [...text.matchAll(PICKED_MODEL_PATTERN)].map((m) => [m[1], m[2], m[3]]);
  assert.deepEqual(picked, [
    ["Gemini Pro", "gemini", "gemini-4-pro"],
    ["OpenCode", "open_code", "o1"],
  ]);

  const settings = Settings.parse({ providerPermissionModes: { gemini: "auto", codex: null } });
  assert.deepEqual(settings.providerPermissionModes, { gemini: "auto", codex: null });
  assert.deepEqual(settings.disabledProviders, []);

  const withDisabled = Settings.parse({ disabledProviders: ["antigravity"] });
  assert.deepEqual(withDisabled.disabledProviders, ["antigravity"]);

  const withUpdate = ProviderSnapshot.parse({
    provider: "codex",
    displayName: "Codex",
    status: {
      state: "ready",
      version: "0.175.0",
      executable: "/Users/me/.local/bin/codex",
      account: { label: null, plan: null, billing: "subscription" },
    },
    executable: "/Users/me/.local/bin/codex",
    update: {
      latestVersion: "0.177.0",
      hasUpdate: true,
      canUpdate: true,
      installKind: "npm-prefix",
      updateCommand: "npm install --prefix /Users/me/.local/share/codex-cli @openai/codex@latest",
      reason: null,
      checkedAt: 1000,
      error: null,
    },
    models: null,
    commands: null,
    plugins: null,
    discoveryError: null,
    quota: null,
    capabilities: {
      steer: true,
      planMode: true,
      contextBreakdown: false,
      promptSuggestions: false,
      ultracode: false,
    },
    updatedAt: 1000,
  });
  assert.equal(withUpdate.executable, "/Users/me/.local/bin/codex");
  assert.equal(withUpdate.update?.latestVersion, "0.177.0");
  assert.equal(withUpdate.update?.installKind, "npm-prefix");
});

test("ModelSelection.cyber and ModelInfo.cyberPrograms parse with backward compatibility", () => {
  const legacySelection = ModelSelection.parse({
    provider: "codex",
    model: "gpt-6.2-sol",
    effort: "high",
    speed: null,
  });
  assert.equal(legacySelection.cyber, undefined);

  const nullCyber = ModelSelection.parse({
    provider: "codex",
    model: "gpt-6.2-sol",
    effort: "high",
    speed: null,
    ultracode: false,
    cyber: null,
  });
  assert.equal(nullCyber.cyber, null);

  const activeCyber = ModelSelection.parse({
    provider: "codex",
    model: "gpt-6.2-sol",
    effort: "high",
    speed: "priority",
    ultracode: false,
    cyber: "daybreakBlue",
    effortInherited: true,
  });
  assert.equal(activeCyber.cyber, "daybreakBlue");
  assert.equal(activeCyber.effortInherited, true);
  assert.equal(legacySelection.effortInherited, undefined);

  assert.equal(
    ModelSelection.safeParse({
      provider: "codex",
      model: "gpt-6.2-sol",
      effort: null,
      speed: null,
      cyber: "",
    }).success,
    false,
  );
  assert.equal(
    ModelSelection.safeParse({
      provider: "codex",
      model: "gpt-6.2-sol",
      effort: null,
      speed: null,
      cyber: "x".repeat(65),
    }).success,
    false,
  );

  const legacyModel = ModelInfo.parse({
    id: "gpt-6.2-sol",
    label: "GPT-6.2 Sol",
    efforts: ["low", "medium", "high"],
    defaultEffort: "high",
    speeds: [],
    isDefault: true,
  });
  assert.equal(legacyModel.cyberPrograms, undefined);

  const cyberModel = ModelInfo.parse({
    id: "gpt-6.2-sol",
    label: "GPT-6.2 Sol",
    efforts: ["low", "medium", "high"],
    defaultEffort: "high",
    speeds: [],
    isDefault: true,
    cyberPrograms: ["standard", "daybreakBlue", "daybreakRed"],
  });
  assert.deepEqual(cyberModel.cyberPrograms, ["standard", "daybreakBlue", "daybreakRed"]);
});

test("TitleModel and Settings.titleModel parse null, off, ModelSelection, and legacy auto", () => {
  const legacyDefault = Settings.parse({});
  assert.equal(legacyDefault.titleModel, null);

  const legacyAuto = Settings.parse({ sendKey: "mod+enter", titleModel: "auto" });
  assert.equal(legacyAuto.titleModel, null);
  assert.equal(legacyAuto.sendKey, "mod+enter");

  assert.equal(TitleModel.parse(null), null);
  assert.equal(TitleModel.parse("off"), "off");
  const custom = TitleModel.parse({
    provider: "codex",
    model: "gpt-6-luna",
    effort: "low",
    speed: null,
  });
  assert.deepEqual(custom, {
    provider: "codex",
    model: "gpt-6-luna",
    effort: "low",
    speed: null,
    ultracode: false,
  });

  assert.equal(TitleModel.safeParse("auto").success, false);
  assert.equal(TitleModel.safeParse("custom").success, false);
  assert.equal(TitleModel.safeParse("").success, false);
  assert.equal(TitleModel.safeParse({ provider: "codex", model: "", effort: null, speed: null }).success, false);
  assert.equal(Settings.safeParse({ titleModel: "custom" }).success, false);

  const nullSettings = Settings.parse({ titleModel: null });
  assert.equal(nullSettings.titleModel, null);

  const offSettings = Settings.parse({ titleModel: "off" });
  assert.equal(offSettings.titleModel, "off");

  const customSettings = Settings.parse({
    titleModel: { provider: "antigravity", model: "gemini-4-hydrogen", effort: "low", speed: null },
  });
  assert.deepEqual(customSettings.titleModel, {
    provider: "antigravity",
    model: "gemini-4-hydrogen",
    effort: "low",
    speed: null,
    ultracode: false,
  });

  assert.equal(SettingsPatch.parse({}).titleModel, undefined);
  assert.equal(SettingsPatch.parse({ titleModel: null }).titleModel, null);
  assert.equal(SettingsPatch.parse({ titleModel: "off" }).titleModel, "off");
  assert.deepEqual(SettingsPatch.parse({ titleModel: custom }).titleModel, custom);
  assert.equal(SettingsPatch.safeParse({ titleModel: "auto" }).success, false);
});
