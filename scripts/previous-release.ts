import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type ReleaseArch,
  releaseBaseUrl,
  releasePlatformKey,
  releaseTag,
  releaseZipName,
} from "./macos-distribution.ts";
import {
  formatVerificationIssues,
  type NormalizedReleaseManifest,
  verifyUpdaterManifestSignature,
} from "./verify-release.ts";

/** Download only from the preflight-selected published tag. Never follow a URL supplied by the manifest. */
export function downloadPreviousZip(
  manifest: NormalizedReleaseManifest,
  version: string,
  arch: ReleaseArch,
  dir: string,
  download = (name: string) => {
    execFileSync(
      "gh",
      ["release", "download", releaseTag(version), "--repo", manifest.updater.github, "--pattern", name, "--dir", dir],
      { stdio: "inherit" },
    );
  },
): string | null {
  download("latest.json");
  download("latest.json.sig");
  const bytes = readFileSync(join(dir, "latest.json"));
  const signature = verifyUpdaterManifestSignature({
    publicKeyBase64: manifest.updater.publicKey,
    latestJsonRawBytes: bytes,
    signatureText: readFileSync(join(dir, "latest.json.sig"), "utf8"),
  });
  if (!signature.passed) throw new Error(`v${version} 清单验签失败：${formatVerificationIssues([signature.issue])}`);

  const { id, version: signedVersion, platforms } = JSON.parse(bytes.toString("utf8"));
  if (id !== manifest.id || signedVersion !== version) throw new Error(`v${version} 清单的应用 ID 或版本不匹配`);
  if (!platforms || typeof platforms !== "object" || Array.isArray(platforms) || !Object.keys(platforms).length)
    throw new Error(`v${version} 清单缺少有效的 platforms`);
  const platform = releasePlatformKey(arch);
  if (!Object.hasOwn(platforms, platform)) return null;

  const name = releaseZipName(manifest.name, version, arch);
  const entry = platforms[platform];
  if (entry?.url !== `${releaseBaseUrl(manifest.updater.github, releaseTag(version))}/${name}`)
    throw new Error(`v${version} 清单的 ${platform} URL 与预期的发布附件不匹配`);
  download(name);
  const path = join(dir, name);
  const zip = readFileSync(path);
  if (!zip.length || zip.length !== entry.size || createHash("sha256").update(zip).digest("hex") !== entry.sha256)
    throw new Error(`${name} 大小或 SHA-256 与已签名清单不匹配`);
  return path;
}
