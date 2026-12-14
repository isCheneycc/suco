import { projectRelativePath, type TurnFileChange } from "@suco/protocol";

type Delta = Pick<
  TurnFileChange,
  | "repoPath"
  | "oldRepoPath"
  | "changeType"
  | "beforePresent"
  | "beforeDigest"
  | "beforeMode"
  | "afterPresent"
  | "afterDigest"
  | "afterMode"
>;
export function repoPaths(file: Pick<Delta, "repoPath" | "oldRepoPath">) {
  return file.oldRepoPath === null ? [file.repoPath] : [file.oldRepoPath, file.repoPath];
}

function mode(raw: string | undefined) {
  if (raw === "000000") return null;
  if (raw === "100644" || raw === "100755" || raw === "120000" || raw === "160000") return raw;
  throw new Error("unsupported Git mode");
}

function digest(raw: string | undefined, present: boolean) {
  if (!raw || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(raw) || /^0+$/.test(raw) === present)
    throw new Error("invalid Git object id");
  return present ? raw : null;
}

/** Git -z preserves newline, tab and whitespace in both names. Reject a partial record, never skip it. */
export function parseDelta(raw: string, prefix: string): Delta[] {
  const parts = raw.split("\0");
  if (parts.pop() !== "") throw new Error("truncated Git delta");
  const result: Delta[] = [];
  let i = 0;
  const path = () => {
    const p = parts[i++];
    if (!p || !projectRelativePath(p) || !p.startsWith(prefix) || p.includes("\ufffd"))
      throw new Error("ambiguous Git path");
    return p;
  };
  while (i < parts.length) {
    const header = parts[i++]!;
    const [before, after, from, to, kind] = header.slice(1).split(" ");
    if (!header.startsWith(":") || !kind || !/^(?:[AMDT]|R\d{3})$/.test(kind)) throw new Error("invalid Git delta");
    const beforeMode = mode(before),
      afterMode = mode(after);
    const oldRepoPath = kind.startsWith("R") ? path() : null;
    result.push({
      repoPath: path(),
      oldRepoPath,
      changeType: oldRepoPath ? "rename" : kind === "A" ? "add" : kind === "D" ? "delete" : "modify",
      beforeMode,
      afterMode,
      beforePresent: !!beforeMode,
      afterPresent: !!afterMode,
      beforeDigest: digest(from, !!beforeMode),
      afterDigest: digest(to, !!afterMode),
    });
  }
  return result;
}
