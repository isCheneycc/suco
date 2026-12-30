import assert from "node:assert/strict";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ConfiguredMcp } from "@suco/protocol";
import { makeTempDir } from "../../temp.ts";
import { readAntigravityConfiguredMcp } from "./scanner.ts";

test("readAntigravityConfiguredMcp reads global mcp_config.json safely and projects only name/enabled", () => {
  const root = makeTempDir("suco-agy-mcp-");
  const home = join(root, "home");
  const configDir = join(home, ".gemini", "config");
  const configPath = join(configDir, "mcp_config.json");
  try {
    assert.deepEqual(readAntigravityConfiguredMcp(home), { state: "ok", servers: [] });

    mkdirSync(configDir, { recursive: true });
    const cases: Array<[string, string, ConfiguredMcp]> = [
      ["empty object", "{}", { state: "ok", servers: [] }],
      ["empty mcpServers", JSON.stringify({ mcpServers: {} }), { state: "ok", servers: [] }],
      [
        "valid servers stripping secrets",
        JSON.stringify({
          mcpServers: {
            figma: { command: "npx", env: { TOKEN: "secret-val" } },
            sentry: { url: "https://sentry.invalid", headers: { Authorization: "Bearer tok" }, disabled: true },
            explicitOn: { disabled: false },
          },
        }),
        {
          state: "ok",
          servers: [
            { name: "figma", enabled: true },
            { name: "sentry", enabled: false },
            { name: "explicitOn", enabled: true },
          ],
        },
      ],
      ["invalid json", "{broken", { state: "error" }],
      ["non-object root", "[]", { state: "error" }],
      ["non-object mcpServers", JSON.stringify({ mcpServers: null }), { state: "error" }],
      ["non-object server", JSON.stringify({ mcpServers: { a: null } }), { state: "error" }],
      ["non-boolean disabled", JSON.stringify({ mcpServers: { a: { disabled: "true" } } }), { state: "error" }],
      ["blank server name", JSON.stringify({ mcpServers: { " ": {} } }), { state: "error" }],
      [
        "oversized file",
        JSON.stringify({ mcpServers: { big: { command: "x".repeat(256 * 1024) } } }),
        { state: "error" },
      ],
    ];
    for (const [label, content, expected] of cases) {
      writeFileSync(configPath, content, "utf8");
      const actual = readAntigravityConfiguredMcp(home);
      assert.deepEqual(actual, expected, label);
      assert.deepEqual(ConfiguredMcp.parse(actual), actual, label);
      assert.doesNotMatch(JSON.stringify(actual), /secret-val|Bearer|sentry\.invalid/, label);
    }

    rmSync(configPath);
    symlinkSync("/nonexistent/mcp_config.json", configPath);
    assert.deepEqual(readAntigravityConfiguredMcp(home), { state: "error" }, "broken file symlink");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
