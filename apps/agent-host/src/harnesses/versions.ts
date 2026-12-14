// Version checks for the provider CLIs. Minimums are the versions Suco was verified against.

export const MINIMUM_VERSIONS = { claude: "2.1.337", codex: "0.172.0", antigravity: "1.5.26" } as const;

/** First `x.y.z` in a `--version` output such as "2.1.337 (Claude Code)" or "codex-cli 0.172.0". */
export function parseVersion(output: string): string | null {
  return /(\d+)\.(\d+)\.(\d+)/.exec(output)?.[0] ?? null;
}

/** Extracts a version from a `--version` process result, rejecting timed-out or non-zero exits (R2-3, R3-1). */
export function readVersionOutput(
  label: string,
  result: { code: number | null; stdout: string; stderr: string; timedOut: boolean },
): { version: string } | { error: string } {
  if (result.timedOut || result.code !== 0) {
    const detail = result.timedOut
      ? "timed out"
      : result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`;
    return { error: `${label}: ${detail}` };
  }
  const version = parseVersion(result.stdout) ?? parseVersion(result.stderr);
  if (!version) {
    return { error: `${label}: ${result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`}` };
  }
  return { version };
}

/** Compares dotted numeric versions; pre-release suffixes are ignored. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return Math.sign(diff);
  }
  return 0;
}
