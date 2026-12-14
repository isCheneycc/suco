import { Clipboard, openUrl, platform } from "nsh";
import { Files } from "suco-native";
import { LocalResourceFailure, type ResourceRef } from "@suco/protocol";
import { openInEditor } from "../../platform/editor.ts";
import { RequestError } from "../../services/connection.ts";
import { connection } from "../../services/host.ts";
import { deviceCache } from "../../stores/host.ts";
import { showToast } from "../../stores/toast.ts";
import { reasons, resolveResourceActions, type ResourceContext, type ResolvedResourceAction } from "./registry.ts";

export type ResourceTarget = Pick<ResourceContext, "ref" | "surface" | "deleted">;

function context(target: ResourceTarget): ResourceContext {
  const session = connection.resourceSession();
  const failure = connection.status().failure;
  const current = session?.environmentId === target.ref.environmentId;
  return {
    ...target,
    connection:
      failure === "session_revoked"
        ? "revoked"
        : failure === "environment_mismatch" || (session && !current)
          ? "mismatch"
          : !session
            ? "offline"
            : "ready",
    sameMachine: current && session?.sameMachine === true,
    platform:
      platform.name === "macos" ? "macos" : platform.name === "web" ? "web" : platform.desktop ? "desktop" : "mobile",
    scopes: current && session ? session.scopes : [],
    capabilities: { clipboard: true, download: connection.contentEndpoint() !== null },
  };
}

export const actionsFor = (target: ResourceTarget) => resolveResourceActions(context(target));

const local = {
  reveal: (path: string, proof: string) => Files.openResource(path, proof, "reveal"),
  open: (path: string, proof: string) => Files.openResource(path, proof, "system"),
  open_editor: (path: string, proof: string) => openInEditor(path, null, undefined, proof),
};

async function download(ref: ResourceRef, valid: () => boolean) {
  const endpoint = connection.contentEndpoint();
  if (!endpoint) throw new Error("no content endpoint");
  const url = await connection.contentUrl(ref, endpoint, "download");
  if (!valid() || endpoint !== connection.contentEndpoint()) return;
  const { opened } = await openUrl(url);
  if (!opened) showToast("下载失败", { tone: "error" });
}

// Always resolve again on selection. An old menu cannot carry an enabled action across a disconnect or a new grant.
export async function executeResourceAction(target: ResourceTarget, id: ResolvedResourceAction["id"]) {
  const action = actionsFor(target).find((item) => item.id === id);
  const fail = (why: string) =>
    showToast(id === "reveal_in_finder" ? `无法在访达中显示：${why}` : `打开失败：${why}`, { tone: "error" });
  if (!action?.enabled) {
    fail(action?.disabledReason ?? reasons.resource_revoked);
    return;
  }
  const captured = deviceCache.capture();
  const session = connection.resourceSession();
  const valid = () => captured() && session?.identity === connection.resourceSession()?.identity;
  const { ref } = target;
  try {
    if (id === "copy_path" && ref.kind === "workspace_file") {
      const result = await Clipboard.writeText(ref.repoPath);
      if (valid()) {
        if (result === "failed") showToast("复制失败", { tone: "error" });
        else showToast("已复制路径");
      }
    } else if (id === "download") await download(ref, valid);
    else if (action.intent) {
      const result = await connection.request("resources.resolveLocal", { ref, intent: action.intent });
      if (!valid()) return;
      if (!result.ok) {
        fail(reasons[result.reason]);
        return;
      }
      const current = context(target);
      if (
        current.connection !== "ready" ||
        !current.sameMachine ||
        current.platform !== "macos" ||
        !current.scopes.includes("read")
      )
        return;
      const reason = await local[action.intent](result.path, JSON.stringify(result.files));
      if (reason !== null && valid()) {
        const code = LocalResourceFailure.safeParse(reason);
        fail(code.success ? reasons[code.data] : reasons.resource_io_error);
      }
    }
  } catch (error) {
    if (!valid()) return;
    if (error instanceof RequestError && error.code === "forbidden") fail(reasons.resource_revoked);
    else if (id === "copy_path") showToast("复制失败", { tone: "error" });
    else if (id === "download") showToast("下载失败", { tone: "error" });
    else if (error instanceof RequestError && error.code === "connection_lost") fail("未连接到后台服务");
    else fail("系统未能完成操作");
  }
}
