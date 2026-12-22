import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const CLIENT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const BARE_PROTOCOL_IMPORT = /\bfrom\s+["']@suco\/protocol["']/;

function collectRuntimeFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectRuntimeFiles(full, out);
    else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".test.ts") && entry.name !== "testFixtures.ts") {
      out.push(full);
    }
  }
  return out;
}

test("client runtime files import @suco/protocol/client instead of the Host barrel @suco/protocol", () => {
  const files = [join(CLIENT_ROOT, "App.tsx"), ...collectRuntimeFiles(join(CLIENT_ROOT, "src"))];
  const offenders: string[] = [];
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    if (BARE_PROTOCOL_IMPORT.test(source)) offenders.push(relative(CLIENT_ROOT, file));
  }
  assert.deepEqual(
    offenders,
    [],
    `Client runtime files must import "@suco/protocol/client" to avoid bundling Host command/param schemas: ${offenders.join(", ")}`,
  );
});
