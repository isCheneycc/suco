// Adding a project: the Host checks the folder (it exists, is a folder, is not a project yet) and keeps
// its real path; a refusal keeps its reason.
import { randomUUID } from "crypto";
import { signal } from "nsh";
import { RequestError } from "../../services/connection.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { orchestration } from "../../stores/host.ts";
import { showToast } from "../../stores/toast.ts";
import { homeDraftProjectId, updateHomeDraftProject } from "../../platform/homeDrafts.ts";
import { t } from "../../platform/i18n.ts";
import { folderName } from "./paths.ts";

/** Where a home draft's next conversation runs; a project removed since it was picked counts as none. */
export function homeProjectId(draftId?: string): string | null {
  return homeDraftProjectId(draftId);
}

/** Picks the project for the active (or specified) home draft (`null`: none, Suco's scratch folder). */
export function setHomeProject(projectId: string | null, draftId?: string): void {
  updateHomeDraftProject(projectId, draftId);
}

/** The "add project" dialog: open, and what to do with the project once added (the home page selects it). */
export const addProjectDialog = signal<{ onAdded: ((projectId: string) => void) | null } | null>(null);

export function openAddProject(onAdded: ((projectId: string) => void) | null = null): void {
  addProjectDialog.set({ onAdded });
}

/** Adds the folder at `path`; the new project's id, or the reason it was refused. */
export async function addProject(path: string): Promise<{ projectId: string } | { error: string }> {
  const projectId = randomUUID();
  try {
    await connection.dispatch({ type: "project.create", projectId, name: folderName(path), path });
  } catch (error) {
    if (error instanceof RequestError && error.reason === "project_path_taken") {
      return { error: t("projects.alreadyAdded") };
    }
    return { error: describeFailure(error) };
  }
  const name = orchestration().projects.get(projectId)?.name ?? folderName(path);
  showToast(t("projects.added", { name }));
  return { projectId };
}
