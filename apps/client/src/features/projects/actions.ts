// Adding a project: the Host checks the folder (it exists, is a folder, is not a project yet) and keeps
// its real path; a refusal keeps its reason.
import { randomUUID } from "crypto";
import { homedir } from "os";
import { signal } from "nsh";
import { revealProjectInSidebar } from "../../layouts/panels.ts";
import { RequestError } from "../../services/connection.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { orchestration } from "../../stores/host.ts";
import { showToast } from "../../stores/toast.ts";
import { hiddenProjects } from "../../stores/ui.ts";
import { homeDraftProjectId, updateHomeDraftProject } from "../../platform/homeDrafts.ts";
import { t } from "../../platform/i18n.ts";
import { findTakenProject, folderName } from "./paths.ts";

/** Where a home draft's next conversation runs; a project removed since it was picked counts as none. */
export function homeProjectId(draftId?: string): string | null {
  return homeDraftProjectId(draftId);
}

/** Picks the project for the active (or specified) home draft (`null`: none, Suco's scratch folder). */
export function setHomeProject(projectId: string | null, draftId?: string): void {
  updateHomeDraftProject(projectId, draftId);
}

let nextAddProjectOpening = 0;

/** The "add project" dialog: open, with a unique opening id, and what to do once added (the home page selects it). */
export const addProjectDialog = signal<{
  opening: number;
  onAdded: ((projectId: string) => void) | null;
} | null>(null);

export function openAddProject(onAdded: ((projectId: string) => void) | null = null): void {
  addProjectDialog.set({ opening: ++nextAddProjectOpening, onAdded });
}

/** Adds the folder at `path`; the new project's id, or the reason it was refused. */
export async function addProject(
  path: string,
  options: { isCurrent?: () => boolean } = {},
): Promise<{ projectId: string } | { error: string }> {
  const projectId = randomUUID();
  const isCurrent = options.isCurrent ?? (() => true);
  try {
    await connection.dispatch({ type: "project.create", projectId, name: folderName(path), path });
  } catch (error) {
    if (error instanceof RequestError && error.reason === "project_path_taken") {
      if (!isCurrent()) return { error: t("projects.alreadyAdded") };
      const state = orchestration();
      const existing = findTakenProject(state.projects, state.workspaces, path, error.message, homedir());
      if (existing && hiddenProjects().has(existing.id)) {
        revealProjectInSidebar(existing.id);
        showToast(t("projects.restored", { name: existing.name }));
        return { projectId: existing.id };
      }
      return { error: t("projects.alreadyAdded") };
    }
    return { error: describeFailure(error) };
  }
  const name = orchestration().projects.get(projectId)?.name ?? folderName(path);
  showToast(t("projects.added", { name }));
  return { projectId };
}
