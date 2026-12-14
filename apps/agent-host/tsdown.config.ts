import { defineConfig, type UserConfig } from "tsdown";

// One self-contained ESM file for the Node runtime embedded in the.app:
// workspace packages and npm dependencies are all inlined; only node:* built-ins stay external.
// Separate builds prevent a shared chunk that the desktop packager would not copy.
export default defineConfig(
  ["host", "daemon"].map((name): UserConfig => ({
    entry: { [name]: name === "host" ? "src/main.ts" : "src/daemon.ts" },
    format: "esm",
    platform: "node",
    target: "node24",
    outDir: "dist",
    clean: name === "host",
    dts: false,
    sourcemap: true,
    deps: { alwaysBundle: [/.*/], onlyBundle: false },
  })),
);
