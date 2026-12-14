// Prepare one notarized release for this Mac's architecture. The printed command publishes those exact files.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import config from "../apps/client/nsh.json" with { type: "json" };
import { createReleaseDmg } from "./macos-distribution.ts";

const [notesPath, ...extraArgs] = process.argv.slice(2);
if (!notesPath || extraArgs.length) throw new Error("Usage: pnpm release:macos <release-notes.md>");
const notes = readFileSync(notesPath, "utf8");
if (!notes.trim()) throw new Error("Release notes are empty");
const root = fileURLToPath(new URL("..", import.meta.url));
const client = join(root, "apps/client");
const out = join(client, ".nsh/dist.noindex");
const key = resolve(process.env.SUCO_UPDATER_KEY ?? join(homedir(), ".config/suco/updater.secret"));
const repo = config.updater.github;
const profile = process.env.SUCO_NOTARY_PROFILE?.trim();
if (!profile) throw new Error("Set SUCO_NOTARY_PROFILE to your notarytool keychain profile");
const tag = `v${config.version}`;

execFileSync(process.execPath, [join(root, "scripts/package-macos.ts")], {
  stdio: "inherit",
  env: {
    ...process.env,
    SUCO_VERIFY: "0",
    SUCO_ZIP: "1",
    SUCO_NOTARY_PROFILE: profile,
  },
});

const dir = mkdtempSync(join(out, `release-${tag}-`));
const zip = `${config.name}-${config.version}-macos-${process.arch === "arm64" ? "aarch64" : "x86_64"}.zip`;
copyFileSync(join(out, zip), join(dir, zip));
const dmg = createReleaseDmg({ zip: join(dir, zip), name: config.name, profile });
writeFileSync(join(dir, "release-notes.md"), notes);
execFileSync(
  "nsh",
  [
    "update-manifest",
    zip,
    "--entry",
    client,
    "--key",
    key,
    "--notes",
    "release-notes.md",
    "--base-url",
    `https://github.com/${repo}/releases/download/${tag}`,
  ],
  { cwd: dir, stdio: "inherit" },
);

const args = [
  "gh",
  "release",
  "create",
  tag,
  "--repo",
  repo,
  "--title",
  tag,
  "--notes-file",
  "release-notes.md",
  basename(dmg),
  zip,
  "latest.json",
  "latest.json.sig",
];
const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
process.stdout.write(
  `\n${readFileSync(join(dir, "latest.json"), "utf8")}\n\n核对清单后发布：\ncd ${quote(dir)} && ${args.map(quote).join(" ")}\n`,
);
