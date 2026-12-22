import { Clipboard, openUrl, platform, signal } from "nsh";
import { Files } from "suco-native";
import { LocalResourceFailure, type ResourceActionId } from "@suco/protocol/client";
import { openInEditor } from "../../platform/editor.ts";
import { t } from "../../platform/i18n.ts";
import { RequestError } from "../../services/connection.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { deviceCache, orchestration } from "../../stores/host.ts";
import { showToast } from "../../stores/toast.ts";
import {
  type LocalFailures,
  canRetryLocal,
  localFailure,
  updateLocalFailures,
  reasons,
  resolveResourceActions,
  workspaceAbsolutePath,
  type ResourceContext,
  type registry,
} from "./registry.ts";

export type ResourceTarget = Pick<ResourceContext, "ref" | "surface" | "deleted" | "live">;

const failures = signal<LocalFailures | null>(null);
deviceCache.onClear(() => failures.set(null));

function context(target: ResourceTarget): ResourceContext {
  const session = connection.resourceSession();
  const { failure, phase } = connection.status();
  const current = session?.environmentId === target.ref.environmentId;
  return {
    ...target,
    workspacePath:
      target.ref.kind === "workspace_file"
        ? (orchestration().workspaces.get(target.ref.workspaceId)?.path ?? null)
        : null,
    localFailure: localFailure(failures(), session?.identity, target.ref),
    connection:
      failure === "session_revoked"
        ? "revoked"
        : failure === "environment_mismatch" || (session && !current)
          ? "mismatch"
          : !session || phase !== "ready"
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

export const canRetryResource = (target: ResourceTarget) => canRetryLocal(context(target));

/** Retry verifies availability only, without launching an application. */
export async function retryResource(target: ResourceTarget) {
  const identity = connection.resourceSession()?.identity;
  if (!identity || !canRetryResource(target)) return;
  const current = deviceCache.capture();
  const valid = () => current() && identity === connection.resourceSession()?.identity;
  try {
    const result = await connection.request("resources.resolveLocal", { ref: target.ref, intent: "reveal" });
    if (!valid()) return;
    failures.set(updateLocalFailures(failures(), identity, target.ref, result.ok ? null : result.reason));
    if (!result.ok) showToast(reasons[result.reason], { tone: "error" });
  } catch (error) {
    if (!valid()) return;
    if (error instanceof RequestError && error.code === "forbidden")
      failures.set(updateLocalFailures(failures(), identity, target.ref, "resource_revoked"));
    showToast(describeFailure(error), { tone: "error" });
  }
}

const local = {
  reveal: (path: string, proof: string) => Files.openResource(path, proof, "reveal", null),
  open: (path: string, proof: string) => Files.openResource(path, proof, "system", null),
  open_editor: (path: string, proof: string, line?: number) => openInEditor(path, null, line, proof),
};

// Preview is reserved for the embedder. Every other protocol action must have a
// menu entry and either a native handler or an explicit branch below.
type Entry = (typeof registry)[number];
type Handled = Extract<Entry, { intent: keyof typeof local }>["id"] | "copy_path" | "copy_relative_path" | "download";
type Registered<Id extends Entry["id"] & Handled> = Id;
type ExecutableAction = Registered<Exclude<ResourceActionId, "preview">>;

async function download({ ref, live }: ResourceTarget, valid: () => boolean) {
  const endpoint = connection.contentEndpoint();
  if (!endpoint) throw new Error("no content endpoint");
  const { url } = await connection.contentGrant(ref, endpoint, "download", live);
  if (!valid() || endpoint !== connection.contentEndpoint()) return;
  const { opened } = await openUrl(url);
  if (!opened) showToast(t("resources.downloadFailed"), { tone: "error" });
}

// Always resolve again on selection. An old menu cannot carry an enabled action across a disconnect or a new grant.
export async function executeResourceAction(
  target: ResourceTarget,
  id: ExecutableAction,
  options?: { retryLocal?: boolean; line?: number },
) {
  if (options?.retryLocal && canRetryResource(target)) {
    const retrySession = connection.resourceSession();
    if (retrySession) failures.set(updateLocalFailures(failures(), retrySession.identity, target.ref, null));
  }
  const action = actionsFor(target).find((item) => item.id === id);
  const fail = (why: string) =>
    showToast(
      id === "reveal_in_finder"
        ? t("resources.revealFailed", { reason: why })
        : t("resources.openFailed", { reason: why }),
      { tone: "error" },
    );
  if (!action?.enabled) {
    fail(action?.disabledReason ?? reasons.resource_revoked);
    return;
  }
  const captured = deviceCache.capture();
  const session = connection.resourceSession();
  if (!session) return;
  const valid = () => captured() && session.identity === connection.resourceSession()?.identity;
  const rejectLocal = (reason: LocalResourceFailure) => {
    failures.set(updateLocalFailures(failures(), session.identity, target.ref, reason));
    fail(reasons[reason]);
  };
  const { ref } = target;
  try {
    if (id === "copy_path" && ref.kind === "workspace_file") {
      const absolutePath = workspaceAbsolutePath(orchestration().workspaces.get(ref.workspaceId)?.path, ref.repoPath);
      if (!absolutePath) {
        fail(reasons.workspace_unavailable);
        return;
      }
      const result = await Clipboard.writeText(absolutePath);
      if (valid()) {
        if (result === "failed") showToast(t("resources.copyFailed"), { tone: "error" });
        else showToast(t("resources.copiedPath"));
      }
    } else if (id === "copy_relative_path" && ref.kind === "workspace_file") {
      const result = await Clipboard.writeText(ref.repoPath);
      if (valid()) {
        if (result === "failed") showToast(t("resources.copyFailed"), { tone: "error" });
        else showToast(t("resources.copiedRelativePath"));
      }
    } else if (id === "download") await download(target, valid);
    else if (action.intent) {
      const result = await connection.request("resources.resolveLocal", { ref, intent: action.intent });
      if (!valid()) return;
      if (!result.ok) {
        rejectLocal(result.reason);
        return;
      }
      if (!actionsFor(target).some((item) => item.id === id && item.enabled)) return;
      const reason =
        action.intent === "open_editor"
          ? await local.open_editor(result.path, JSON.stringify(result.files), options?.line)
          : await local[action.intent](result.path, JSON.stringify(result.files));
      if (reason !== null && valid()) {
        const code = LocalResourceFailure.safeParse(reason);
        rejectLocal(code.success ? code.data : "resource_io_error");
      }
    }
  } catch (error) {
    if (!valid()) return;
    if (error instanceof RequestError && error.code === "forbidden") {
      if (action.intent) rejectLocal("resource_revoked");
      else fail(reasons.resource_revoked);
    } else if (id === "copy_path" || id === "copy_relative_path")
      showToast(t("resources.copyFailed"), { tone: "error" });
    else if (id === "download") showToast(t("resources.downloadFailed"), { tone: "error" });
    else if (error instanceof RequestError && error.code === "connection_lost") fail(t("resources.disabledOffline"));
    else fail(t("resources.reasons.resource_io_error"));
  }
}
