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

const whoami = (stdout: string, code = 0, stderr = "", timedOut = false) =>
  accountStatus({ stdout, code, stderr, signal: null, timedOut }, "/bin/grok", "2.0.25");

test("Grok sign-out, broken probes and a known account stay distinct without exposing auth diagnostics", () => {
  const signedOut = whoami('{"isAuthenticated":false}', 1);
  assert.equal(signedOut.status.state, "not_logged_in");
  const signedOutZero = whoami(
    JSON.stringify({
      status: "unauthenticated",
      isAuthenticated: false,
      hasAccessToken: false,
      hasRefreshToken: false,
      message: "Not logged in (private-marker)",
    }),
    0,
    "private-marker",
  );
  assert.equal(signedOutZero.status.state, "not_logged_in");
  assert.doesNotMatch(JSON.stringify(signedOutZero), /private-marker/);

  for (const raw of ["private-data", '{"isAuthenticated":true}', '{"isAuthenticated":"false"}']) {
    const result = whoami(raw, 0, "private-marker");
    assert.equal(result.status.state, "error");
    assert.equal(result.status.transient, undefined);
    assert.ok(!JSON.stringify(result).includes(raw));
    assert.doesNotMatch(JSON.stringify(result), /private-marker/);
  }
  const signedIn = whoami(
    '{"status":"authenticated","isAuthenticated":true,"message":"warning private-marker","userInfo":{"userId":"abc","email":"user@example.org"}}',
    0,
    "stderr private-marker",
  );
  assert.equal(signedIn.identity, "abc");
  assert.equal(signedIn.accountKey, "id:abc");
  assert.equal(signedIn.status.state, "ready");
  assert.equal(signedIn.status.account.label, "user@example.org");
  assert.doesNotMatch(JSON.stringify(signedIn), /private-marker/);
  const emailOnly = whoami('{"isAuthenticated":true,"userInfo":{"email":"User@Example.ORG"}}');
  assert.equal(emailOnly.accountKey, "email:user@example.org");
  const nonEmailLabel = whoami('{"isAuthenticated":true,"userInfo":{"email":"opaque-handle"}}');
  assert.equal(nonEmailLabel.accountKey, null);
  assert.equal(whoami('{"isAuthenticated":true,"userInfo":{"userId":"abc"}}', 1).status.state, "error");
});

test("Grok whoami classifies offline and transient account probe failures while keeping diagnostics private", () => {
  // 1. Signed-in offline: code 0, isAuthenticated true, unable to fetch user details, no userInfo -> transient error.
  const offlineDetails = whoami(
    JSON.stringify({
      status: "authenticated",
      isAuthenticated: true,
      hasAccessToken: true,
      hasRefreshToken: true,
      message: "Logged in (unable to fetch user details) private-marker",
    }),
    0,
    "private-marker",
  );
  assert.equal(offlineDetails.identity, null);
  assert.equal(offlineDetails.accountKey, null);
  assert.equal(offlineDetails.status.state, "error");
  assert.equal(offlineDetails.status.transient, true);
  assert.doesNotMatch(JSON.stringify(offlineDetails), /private-marker/);

  // 2. status: "error" (without isAuthenticated or with isAuthenticated: false) is never misclassified as not_logged_in.
  for (const extra of [{}, { isAuthenticated: false }]) {
    for (const [message, expectedTransient] of [
      [
        "Status check error: auth refresh failed: couldn't exchange the Cursor API key: error sending request: client error (Connect): tunnel error: failed to create underlying connection: tcp connect error: Connection refused (os error 61) private-marker",
        true,
      ],
      ["Status check error: auth refresh failed: context deadline exceeded private-marker", true],
      ["Status check error: unexpected response format private-marker", false],
      ["Status check error: invalid_grant: tcp connect error: Connection refused private-marker", false],
    ] as const) {
      const res = whoami(JSON.stringify({ status: "error", ...extra, message }), 0, "private-marker");
      assert.equal(res.identity, null);
      assert.equal(res.accountKey, null);
      assert.equal(res.status.state, "error", message);
      assert.equal(res.status.transient === true, expectedTransient, message);
      assert.doesNotMatch(JSON.stringify(res), /private-marker/);
    }
  }

  // 3. unable to fetch user details paired with AUTH_FAILURE in stderr or message must not be transient.
  for (const [message, stderr] of [
    ["Logged in (unable to fetch user details) private-marker", "unauthorized private-marker"],
    ["Logged in (unable to fetch user details): invalid_grant private-marker", "private-marker"],
  ] as const) {
    const res = whoami(JSON.stringify({ status: "authenticated", isAuthenticated: true, message }), 0, stderr);
    assert.equal(res.identity, null);
    assert.equal(res.accountKey, null);
    assert.equal(res.status.state, "error");
    assert.equal(res.status.transient, undefined);
    assert.doesNotMatch(JSON.stringify(res), /private-marker/);
  }

  // 4. "user details not available" and missing userInfo without fetch failure are non-transient errors.
  for (const payload of [
    {
      status: "authenticated",
      isAuthenticated: true,
      message: "Logged in (user details not available) private-marker",
    },
    { status: "authenticated", isAuthenticated: true },
  ]) {
    const res = whoami(JSON.stringify(payload), 0, "private-marker");
    assert.equal(res.identity, null);
    assert.equal(res.accountKey, null);
    assert.equal(res.status.state, "error");
    assert.equal(res.status.transient, undefined);
    assert.doesNotMatch(JSON.stringify(res), /private-marker/);
  }

  // 5. Contradictory status and isAuthenticated combinations are errors, never ready or not_logged_in.
  for (const payload of [
    {
      status: "unauthenticated",
      isAuthenticated: true,
      message: "private-marker",
      userInfo: { userId: "abc", email: "user@example.org" },
    },
    {
      status: "authenticated",
      isAuthenticated: false,
      message: "private-marker",
    },
  ]) {
    const res = whoami(JSON.stringify(payload), 0, "private-marker");
    assert.equal(res.identity, null);
    assert.equal(res.accountKey, null);
    assert.equal(res.status.state, "error");
    assert.doesNotMatch(JSON.stringify(res), /private-marker/);
  }

  // 6. Timeouts reuse top-level JSON message for auth veto and never return ready even with valid userInfo.
  const timedOutAuth = whoami(
    JSON.stringify({ status: "error", message: "invalid_grant private-marker" }),
    0,
    "private-marker",
    true,
  );
  assert.equal(timedOutAuth.identity, null);
  assert.equal(timedOutAuth.accountKey, null);
  assert.equal(timedOutAuth.status.state, "error");
  assert.equal(timedOutAuth.status.message, "grok whoami timed out");
  assert.equal(timedOutAuth.status.transient, undefined);
  assert.doesNotMatch(JSON.stringify(timedOutAuth), /private-marker/);

  for (const stdout of [
    "",
    '{"status":"error","message":"partial private-marker',
    JSON.stringify({
      status: "authenticated",
      isAuthenticated: true,
      message: "private-marker",
      userInfo: { userId: "abc", email: "user@example.org" },
    }),
  ]) {
    const res = whoami(stdout, 0, "private-marker", true);
    assert.equal(res.identity, null);
    assert.equal(res.accountKey, null);
    assert.equal(res.status.state, "error");
    assert.equal(res.status.message, "grok whoami timed out");
    assert.equal(res.status.transient, true);
    assert.doesNotMatch(JSON.stringify(res), /private-marker/);
  }

  // 7. Unknown status strings are rejected as invalid account responses while preserving top-level message diagnostics.
  const unknownSignedIn = whoami(
    JSON.stringify({
      status: "unknown",
      isAuthenticated: true,
      message: "private-marker",
      userInfo: { userId: "abc", email: "user@example.org" },
    }),
    0,
    "private-marker",
  );
  assert.equal(unknownSignedIn.identity, null);
  assert.equal(unknownSignedIn.accountKey, null);
  assert.equal(unknownSignedIn.status.state, "error");
  assert.equal(unknownSignedIn.status.transient, undefined);
  assert.doesNotMatch(JSON.stringify(unknownSignedIn), /private-marker/);

  const unknownSignedOutOffline = whoami(
    JSON.stringify({
      status: "unknown",
      isAuthenticated: false,
      message: "Connection refused private-marker",
    }),
    0,
    "private-marker",
  );
  assert.equal(unknownSignedOutOffline.identity, null);
  assert.equal(unknownSignedOutOffline.accountKey, null);
  assert.equal(unknownSignedOutOffline.status.state, "error");
  assert.equal(unknownSignedOutOffline.status.transient, true);
  assert.doesNotMatch(JSON.stringify(unknownSignedOutOffline), /private-marker/);

  // 8. JSON null, malformed message types, and malformed userInfo safely fail without leaking diagnostics.
  for (const [stdout, stderr, expectedTransient] of [
    ["null", "private-marker", false],
    ["null", "tcp connect error: Connection refused private-marker", true],
    [
      JSON.stringify({
        status: "authenticated",
        isAuthenticated: true,
        message: null,
        userInfo: { userId: "abc" },
      }),
      "private-marker",
      false,
    ],
    [
      JSON.stringify({
        status: "error",
        message: 42,
      }),
      "private-marker",
      false,
    ],
    [
      JSON.stringify({
        status: "authenticated",
        isAuthenticated: true,
        message: "private-marker",
        userInfo: [],
      }),
      "private-marker",
      false,
    ],
  ] as const) {
    const res = whoami(stdout, 0, stderr);
    assert.equal(res.identity, null);
    assert.equal(res.accountKey, null);
    assert.equal(res.status.state, "error");
    assert.equal(res.status.transient === true, expectedTransient);
    assert.doesNotMatch(JSON.stringify(res), /private-marker/);
  }

  // 9. status: "error" still fails even if isAuthenticated: true and valid userInfo are present.
  const errorWithUser = whoami(
    JSON.stringify({
      status: "error",
      isAuthenticated: true,
      message: "Status check error: Connection refused private-marker",
      userInfo: { userId: "abc", email: "user@example.org" },
    }),
    0,
    "private-marker",
  );
  assert.equal(errorWithUser.identity, null);
  assert.equal(errorWithUser.accountKey, null);
  assert.equal(errorWithUser.status.state, "error");
  assert.equal(errorWithUser.status.transient, true);
  assert.doesNotMatch(JSON.stringify(errorWithUser), /private-marker/);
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
