import assert from "node:assert/strict";
import { test } from "node:test";
import { automaticTitleModel, ModelInfo, Quota } from "@suco/protocol";
import { accountStatus, grokModels, grokQuota } from "./cli.ts";

test("Grok account usage preserves fractional usage and calendar resets without treating spend as credit", () => {
  const usage = {
    status: "ok",
    plan: "Example",
    period: "weekly",
    usedPercent: 24.25,
    resetsAt: "2026-12-29T10:30:00+08:00",
    payAsYouGo: { usedCents: 240 },
    partialFailure: null,
  };
  const read = (patch: Record<string, unknown>) =>
    Quota.parse(
      grokQuota(
        {
          code: 0,
          signal: null,
          stdout: JSON.stringify({ ...usage, ...patch }),
          stderr: "",
          timedOut: false,
        },
        123,
      ),
    );
  assert.deepEqual(read({}), {
    state: "ok",
    updatedAt: 123,
    plan: "Example",
    credits: null,
    windows: [
      { id: "weekly", durationMins: 10080, usedPercent: 24.25, resetsAt: Date.UTC(2026, 11, 29, 2, 30), scope: null },
    ],
  });
  const monthly = read({ period: "monthly", usedPercent: 0, resetsAt: null });
  assert.equal(monthly.state, "ok");
  assert.deepEqual(monthly.windows, [
    { id: "monthly", durationMins: null, usedPercent: 0, resetsAt: null, scope: null },
  ]);
  for (const patch of [
    { status: "error" },
    { partialFailure: "secret" },
    { usedPercent: null },
    { usedPercent: -1 },
    { usedPercent: 101 },
    { usedPercent: "30" },
    { resetsAt: "yesterday" },
    { period: "" },
  ]) {
    assert.equal(read(patch).state, "unavailable");
  }
});

test("Grok usage never turns a CLI failure into a zero quota or exposes raw diagnostics", () => {
  const result = { stdout: "private-data", stderr: "secret", code: 0, signal: null, timedOut: false };
  for (const failure of [result, { ...result, code: 1 }, { ...result, timedOut: true }]) {
    const quota = grokQuota(failure, 42);
    assert.equal(quota.state, "unavailable");
    assert.equal(quota.updatedAt, 42);
    assert.doesNotMatch(quota.message, /secret|private-data/);
  }
});

const whoami = (stdout: string, code = 0) =>
  accountStatus({ stdout, code, stderr: "", signal: null, timedOut: false }, "/bin/grok", "2.0.25");

test("Grok sign-out, broken probes and a known account stay distinct without exposing auth diagnostics", () => {
  const signedOut = whoami('{"isAuthenticated":false}', 1);
  assert.equal(signedOut.status.state, "not_logged_in");
  for (const raw of ["private-data", '{"isAuthenticated":true}', '{"isAuthenticated":"false"}']) {
    const { status } = whoami(raw);
    assert.equal(status.state, "error");
    assert.ok(!JSON.stringify(status).includes(raw));
  }
  const signedIn = whoami('{"isAuthenticated":true,"userInfo":{"userId":"abc","email":"user@example.org"}}');
  assert.equal(signedIn.identity, "abc");
  assert.equal(signedIn.accountKey, "id:abc");
  assert.equal(signedIn.status.state, "ready");
  assert.equal(signedIn.status.account.label, "user@example.org");
  const emailOnly = whoami('{"isAuthenticated":true,"userInfo":{"email":"User@Example.ORG"}}');
  assert.equal(emailOnly.accountKey, "email:user@example.org");
  const nonEmailLabel = whoami('{"isAuthenticated":true,"userInfo":{"email":"opaque-handle"}}');
  assert.equal(nonEmailLabel.accountKey, null);
  assert.equal(whoami('{"isAuthenticated":true,"userInfo":{"userId":"abc"}}', 1).status.state, "error");
});

test("the Grok catalog uses declared reasoning levels and distinguishes a placeholder from a usable model", () => {
  const auto = { modelId: "default", name: "Auto" };
  const model = {
    modelId: "grok-test",
    name: "Grok Test",
    _meta: {
      reasoningEfforts: [{ id: "low" }, { id: "high", default: true }, { id: "future" }],
    },
  };
  const parse = (...availableModels: unknown[]) => grokModels({ currentModelId: model.modelId, availableModels });
  assert.throws(() => parse(auto), /placeholder/);
  assert.throws(() => parse(), /Invalid/);
  assert.throws(() => parse(model, model), /Duplicate/);
  const [alias, selected] = parse(auto, model);
  assert.equal(alias?.isDefault, false);
  assert.equal(alias?.defaultEffort, null);
  assert.equal(selected?.isDefault, true);
  assert.equal(selected?.defaultEffort, "high");
  assert.deepEqual(selected?.efforts, ["low", "high"]);
});

test("Grok titles prefer the native default even with a credit-only lightweight model or a third-party default", () => {
  const models = grokModels({
    currentModelId: "grok-4.6",
    availableModels: [
      { modelId: "default", name: "Auto" },
      { modelId: "gemini-4-hydrogen", name: "Gemini Hydrogen" },
      { modelId: "grok-4.7", name: "Grok 4.7" },
      { modelId: "grok-4.6", name: "Grok 4.6", _meta: { reasoningEfforts: [{ id: "high" }, { id: "low" }] } },
    ],
  }).map((m) => ModelInfo.parse(m));
  assert.equal(models.length, 4);
  const pick = () => automaticTitleModel([{ provider: "grok", models }]);
  assert.deepEqual(pick(), { provider: "grok", model: "grok-4.6", effort: "low", speed: null, ultracode: false });
  for (const m of models) m.isDefault = m.id === "gemini-4-hydrogen";
  assert.equal(pick()?.model, "grok-4.7");
});
