// Apple notarizes an app through its zip, and a disk image directly. Staple the ticket to the distributed item.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export type ReleaseArch = "aarch64" | "x86_64";

/** Maps Node's `process.arch` (or an already-normalized release arch) to NSH's macOS updater architecture name. */
export function releaseArch(arch: string = process.arch): ReleaseArch {
  if (arch === "arm64" || arch === "aarch64") return "aarch64";
  if (arch === "x64" || arch === "x86_64") return "x86_64";
  throw new Error(`Unsupported macOS release architecture: ${arch}`);
}

export function releasePlatformKey(arch: ReleaseArch): string {
  return `macos-${arch}`;
}

export function releaseZipName(name: string, version: string, arch: ReleaseArch): string {
  return `${name}-${version}-${releasePlatformKey(arch)}.zip`;
}

export function releaseDmgName(zipName: string): string {
  const base = basename(zipName);
  return base.endsWith(".zip") ? `${base.slice(0, -4)}.dmg` : `${base}.dmg`;
}

export function releaseTag(version: string): string {
  return `v${version}`;
}

export function releaseBaseUrl(repo: string, tag: string): string {
  return `https://github.com/${repo}/releases/download/${tag}`;
}

export function signIdentity(): string {
  if (process.env.SUCO_SIGN_ID) return process.env.SUCO_SIGN_ID;
  const listed = spawnSync("security", ["find-identity", "-v", "-p", "codesigning"], { encoding: "utf8" }).stdout ?? "";
  return (
    /"(Developer ID Application: [^"]+)"/.exec(listed)?.[1] ?? /"(Apple Development: [^"]+)"/.exec(listed)?.[1] ?? "-"
  );
}

export function notarizeAndStaple({
  submission,
  target,
  profile,
}: {
  submission: string;
  target: string;
  profile: string;
}) {
  const result = spawnSync(
    "xcrun",
    ["notarytool", "submit", submission, "--keychain-profile", profile, "--wait", "--output-format", "json"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], timeout: 60 * 60_000 },
  );
  if (result.error) throw result.error;
  const output = result.stdout.trim();
  if (!output) throw new Error(`notarytool returned no verdict for ${submission} (exit ${result.status})`);
  const verdict: unknown = JSON.parse(output);
  if (
    result.status !== 0 ||
    typeof verdict !== "object" ||
    verdict === null ||
    !("status" in verdict) ||
    verdict.status !== "Accepted"
  ) {
    process.stderr.write(output + "\n");
    if (typeof verdict === "object" && verdict !== null && "id" in verdict && typeof verdict.id === "string") {
      execFileSync("xcrun", ["notarytool", "log", verdict.id, "--keychain-profile", profile], { stdio: "inherit" });
    }
    throw new Error(`Notarization failed for ${submission}`);
  }
  execFileSync("xcrun", ["stapler", "staple", target], { stdio: "inherit" });
  execFileSync("xcrun", ["stapler", "validate", target], { stdio: "inherit" });
}

/** Build the installer from the updater archive so both always deliver the same signed app. */
export function createReleaseDmg({ zip, name, profile }: { zip: string; name: string; profile: string }): string {
  const dir = dirname(zip);
  const filename = releaseDmgName(zip);
  const work = mkdtempSync(join(dir, ".dmg-"));
  try {
    const contents = join(work, "contents");
    mkdirSync(contents);
    execFileSync("ditto", ["-x", "-k", zip, contents]);
    const app = join(contents, `${name}.app`);
    execFileSync("codesign", ["--verify", "--deep", "--strict", app]);
    execFileSync("xcrun", ["stapler", "validate", app], { stdio: "inherit" });
    symlinkSync("/Applications", join(contents, "Applications"));
    const image = join(work, filename);
    execFileSync(
      "hdiutil",
      ["create", "-fs", "HFS+", "-format", "UDZO", "-volname", name, "-srcfolder", contents, image],
      {
        stdio: "inherit",
      },
    );
    execFileSync("codesign", ["--sign", signIdentity(), "--timestamp", image], { stdio: "inherit", timeout: 90_000 });
    notarizeAndStaple({ submission: image, target: image, profile });
    execFileSync("codesign", ["--verify", "--strict", image]);
    execFileSync("spctl", ["-a", "-t", "open", "--context", "context:primary-signature", "-vv", image], {
      stdio: "inherit",
    });
    const destination = join(dir, filename);
    renameSync(image, destination);
    return destination;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
