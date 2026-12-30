import assert from "node:assert/strict";
import { resetEligibility } from "./providers.ts";
import { test } from "node:test";
import {
  CommandAction,
  formatHostTurnError,
  HOST_TURN_ERROR_CODES,
  ItemContent,
  ModelInfo,
  ModelSelection,
  modelMention,
  modelMentionsIn,
  parseHostTurnError,
  PICKED_MODEL_PATTERN,
  ProviderId,
  ProviderSnapshot,
  RpcError,
  RpcMethods,
  RuntimeRequest,
  Settings,
  SettingsPatch,
  SideAnchor,
  Task,
  TitleModel,
  ToolCall,
} from "./index.ts";

test("mcp.status preserves independent auth and idle details alongside legacy rows", () => {
  const legacy = { name: "local", state: "connected", error: null, source: null, toolCount: null };
  const servers = [
    legacy,
    { ...legacy, name: "remote", auth: "oauth", toolsError: "Unable to list tools" },
    { ...legacy, name: "signing-in", auth: "not_logged_in", login: "pending" },
    { ...legacy, name: "idle", state: "unknown", inactiveReason: "not_started" },
  ];
  assert.deepEqual(RpcMethods["mcp.status"].result.parse(servers), servers);
});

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
      permissionModes: ["plan", "ask", "auto", "review", "full"],
      contextBreakdown: false,
      promptSuggestions: false,
      ultracode: false,
    },
    updatedAt: 1,
  });
  assert.equal(snapshot.displayName, "");
  assert.equal(snapshot.setup, undefined);
  assert.equal(snapshot.pendingSwitch, undefined);
  const pending = { reason: "version", detectedVersion: "1.6.5" };
  assert.deepEqual(ProviderSnapshot.parse({ ...snapshot, pendingSwitch: pending }).pendingSwitch, pending);
  assert.equal(ProviderSnapshot.safeParse({ ...snapshot, pendingSwitch: { reason: "version" } }).success, false);
  const rebind = ProviderSnapshot.parse({ ...snapshot, pendingSwitch: { reason: "account", accountKey: "private" } });
  assert.deepEqual(rebind.pendingSwitch, { reason: "account" });
  assert.equal(snapshot.capabilities.directGoalClear, false);
  assert.equal(snapshot.capabilities.accent, "foreground");
  assert.equal(snapshot.capabilities.mcpStatus, true);
  assert.equal(snapshot.capabilities.mcpStatusHint, undefined);
  assert.equal(snapshot.capabilities.nativeModes, undefined);
  assert.equal(snapshot.capabilities.permissionActivation, undefined);
  assert.equal(snapshot.capabilities.writableScope, undefined);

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
      permissionModes: ["plan", "ask", "auto", "review", "full"],
      permissionActivation: "immediate",
      writableScope: "workspace",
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
  assert.equal(withoutMcpStatus.capabilities.permissionActivation, "immediate");
  assert.equal(withoutMcpStatus.capabilities.writableScope, "workspace");
  assert.equal(withoutMcpStatus.configuredMcp, undefined);
  const withConfig = (configuredMcp: unknown) => ProviderSnapshot.parse({ ...withoutMcpStatus, configuredMcp });
  assert.equal(withConfig(null).configuredMcp, null);
  assert.deepEqual(withConfig({ state: "error" }).configuredMcp, { state: "error" });
  assert.deepEqual(withConfig({ state: "ok", servers: [] }).configuredMcp, { state: "ok", servers: [] });
  const configured = withConfig({
    state: "ok",
    servers: [{ name: "team docs", enabled: true, command: "local", state: "connected" }],
  });
  assert.deepEqual(configured.configuredMcp, { state: "ok", servers: [{ name: "team docs", enabled: true }] });
  assert.equal(configured.capabilities.mcpStatus, false);

  const nextTurnProviderPolicy = ProviderSnapshot.parse({
    ...withoutMcpStatus,
    provider: "grok",
    capabilities: {
      ...withoutMcpStatus.capabilities,
      permissionActivation: "next_turn",
      writableScope: "provider_policy",
    },
  });
  assert.equal(nextTurnProviderPolicy.capabilities.permissionActivation, "next_turn");
  assert.equal(nextTurnProviderPolicy.capabilities.writableScope, "provider_policy");
  assert.equal(
    ProviderSnapshot.safeParse({
      ...withoutMcpStatus,
      capabilities: { ...withoutMcpStatus.capabilities, permissionActivation: "later" },
    }).success,
    false,
  );
  assert.equal(
    ProviderSnapshot.safeParse({
      ...withoutMcpStatus,
      capabilities: { ...withoutMcpStatus.capabilities, writableScope: "anywhere" },
    }).success,
    false,
  );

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
      permissionModes: ["plan", "ask", "auto", "review", "full"],
      contextBreakdown: false,
      promptSuggestions: false,
      ultracode: false,
    },
    updatedAt: 1000,
  });
  assert.equal(withUpdate.executable, "/Users/me/.local/bin/codex");
  assert.equal(withUpdate.update?.latestVersion, "0.177.0");
  assert.equal(withUpdate.update?.canUpdate, true);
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

test("Host i18n structured protocol extensions are optional and backward compatible", () => {
  const withStructuredProvider = ProviderSnapshot.parse({
    provider: "antigravity",
    displayName: "Antigravity",
    status: { state: "checking" },
    update: {
      latestVersion: "1.6.0",
      hasUpdate: true,
      canUpdate: false,
      reason: "legacy reason",
      reasonCode: "homebrew",
      reasonParams: { path: "/opt/homebrew/bin/agy" },
      checkedAt: 100,
      error: null,
      errorCode: "invalid_version_format",
      errorParams: { url: "https://example.invalid/manifest.json" },
    },
    models: null,
    commands: null,
    plugins: null,
    discoveryError: null,
    quota: null,
    capabilities: {
      steer: true,
      permissionModes: ["plan", "ask", "auto", "review", "full"],
      contextBreakdown: false,
      promptSuggestions: false,
      ultracode: false,
      mcpStatus: false,
      mcpStatusHint: "legacy hint",
      mcpStatusHintCode: "antigravity_acp_unsupported",
      nativeModes: { full: "default (会话内自动批准)" },
      nativeModeDescriptors: { full: { mode: "default", noteCode: "session_auto_approve" } },
    },
    updatedAt: 100,
  });
  assert.equal(withStructuredProvider.capabilities.mcpStatusHintCode, "antigravity_acp_unsupported");
  assert.deepEqual(withStructuredProvider.capabilities.nativeModeDescriptors?.full, {
    mode: "default",
    noteCode: "session_auto_approve",
  });
  assert.equal(Object.hasOwn(withStructuredProvider.update!, "reasonCode"), false);
  assert.equal(withStructuredProvider.update?.errorCode, "invalid_version_format");

  // export.markdown accepts omitted or explicit locale and rejects unknown values.
  assert.deepEqual(RpcMethods["export.markdown"].params.parse({ directory: "/tmp" }), { directory: "/tmp" });
  assert.deepEqual(RpcMethods["export.markdown"].params.parse({ directory: "/tmp", locale: "en" }), {
    directory: "/tmp",
    locale: "en",
  });
  assert.equal(RpcMethods["export.markdown"].params.safeParse({ directory: "/tmp", locale: "fr" }).success, false);

  // preview.openFile pick accepts omitted or explicit title and rejects empty / lone-surrogate / overlong titles.
  assert.deepEqual(RpcMethods["preview.openFile"].params.parse({ threadId: "t1", source: { kind: "pick" } }), {
    threadId: "t1",
    source: { kind: "pick" },
  });
  assert.deepEqual(
    RpcMethods["preview.openFile"].params.parse({
      threadId: "t1",
      source: { kind: "pick", title: "Preview External File…" },
    }),
    { threadId: "t1", source: { kind: "pick", title: "Preview External File…" } },
  );
  assert.equal(
    RpcMethods["preview.openFile"].params.safeParse({ threadId: "t1", source: { kind: "pick", title: "" } }).success,
    false,
  );
  assert.equal(
    RpcMethods["preview.openFile"].params.safeParse({
      threadId: "t1",
      source: { kind: "pick", title: "bad\uD800title" },
    }).success,
    false,
  );
  assert.equal(
    RpcMethods["preview.openFile"].params.safeParse({
      threadId: "t1",
      source: { kind: "pick", title: "x".repeat(201) },
    }).success,
    false,
  );

  // UserInputQuestion accepts omitted or structured questionFallback.
  const userInput = RuntimeRequest.parse({
    kind: "user_input",
    questions: [
      { id: "q1", question: "问题 1", questionFallback: { kind: "question_number", number: 1 }, mode: "single" },
      { id: "q2", question: "请输入回复", questionFallback: { kind: "reply_prompt" }, mode: "text" },
      { id: "q3", question: "Explicit question", mode: "text" },
    ],
  });
  assert.equal(userInput.kind, "user_input");
  assert.deepEqual(userInput.questions[0]?.questionFallback, { kind: "question_number", number: 1 });
  assert.deepEqual(userInput.questions[1]?.questionFallback, { kind: "reply_prompt" });
  assert.equal(userInput.questions[2]?.questionFallback, undefined);

  // RpcError accepts omitted or explicit reasonParams.
  assert.equal(RpcError.parse({ code: "invalid_params", message: "err" }).reasonParams, undefined);
  assert.deepEqual(
    RpcError.parse({
      code: "invalid_params",
      message: "err",
      reason: "provider_update_active_sessions",
      reasonParams: { name: "Codex", count: 2 },
    }).reasonParams,
    { name: "Codex", count: 2 },
  );

  // Host turn error marker round-trips canonical English and legacy Chinese forms losslessly (whitespace, multiline, nested parens).
  const rawDetail = " 401\n   (trace (nested))\n";
  const formatted = formatHostTurnError(HOST_TURN_ERROR_CODES.antigravityAuthExpired, rawDetail);
  assert.deepEqual(parseHostTurnError(formatted), {
    code: "antigravity_auth_expired",
    detail: rawDetail,
  });
  assert.deepEqual(parseHostTurnError(formatHostTurnError(HOST_TURN_ERROR_CODES.antigravityAuthExpired, "   ")), {
    code: "antigravity_auth_expired",
    detail: "   ",
  });
  assert.deepEqual(parseHostTurnError(formatHostTurnError(HOST_TURN_ERROR_CODES.antigravityAuthExpired, "")), {
    code: "antigravity_auth_expired",
    detail: "",
  });
  assert.deepEqual(parseHostTurnError(formatHostTurnError(HOST_TURN_ERROR_CODES.antigravityAuthExpired, null)), {
    code: "antigravity_auth_expired",
    detail: "",
  });
  assert.deepEqual(
    parseHostTurnError("Antigravity 登录状态已失效，请在终端运行 agy login 重新登录（401 unauthenticated）"),
    { code: "antigravity_auth_expired", detail: "401 unauthenticated" },
  );
  assert.equal(parseHostTurnError("raw upstream error"), null);

  // thread.fork accepts omitted or explicit locale while staying backward-compatible.
  const forkBase = {
    commandId: "cmd-fork-1",
    threadId: "f1",
    sourceThreadId: "t1",
    throughTurnId: "turn-1",
    title: "",
    asChild: false,
  };
  assert.equal(RpcMethods["thread.fork"].params.parse(forkBase).locale, undefined);
  assert.equal(RpcMethods["thread.fork"].params.parse({ ...forkBase, locale: "en" }).locale, "en");
  assert.equal(RpcMethods["thread.fork"].params.parse({ ...forkBase, locale: "zh-CN" }).locale, "zh-CN");
  assert.equal(RpcMethods["thread.fork"].params.safeParse({ ...forkBase, locale: "fr" }).success, false);
});

test("CLI setup accepts only fixed local actions and a cancellable operation id", () => {
  const setup = RpcMethods["providers.installRuntime"];
  assert.deepEqual(setup.scope, ["read", "admin"]);
  const request = { provider: "antigravity", requestId: crypto.randomUUID() };
  for (const provider of ["antigravity", "codex"]) assert.ok(setup.params.safeParse({ ...request, provider }).success);
  for (const extra of [
    { action: "install" },
    { requestId: "" },
    { executable: "/tmp/agy" },
    { args: ["--no-browser"] },
    { url: "https://example.invalid/install.sh" },
  ]) {
    assert.equal(setup.params.safeParse({ ...request, ...extra }).success, false);
  }
});

test("manual Codex reset respects strict usage thresholds, expiry and actual windows", () => {
  const hour = 3600000;
  const now = Date.now();
  const state = (usedPercent: number, expiresAt: number | null, id = "codex:primary", resetsAt: number | null = null) =>
    resetEligibility(
      { key: "a".repeat(64), expiresAt: expiresAt === null ? null : now + expiresAt },
      [{ id, usedPercent, durationMins: 10080, scope: null, resetsAt }],
      now,
    );
  assert.equal(state(20, null), "insufficient");
  assert.equal(state(21, null), "eligible");
  assert.equal(state(1, 48 * hour + 1), "insufficient");
  assert.equal(state(1, 48 * hour), "eligible");
  assert.equal(state(0, 48 * hour), "full");
  assert.equal(state(95, 0), "expired");
  assert.equal(state(100, null, "other:primary"), "unavailable");
  assert.equal(state(100, null, "codex:primary", 0), "unavailable");
});
