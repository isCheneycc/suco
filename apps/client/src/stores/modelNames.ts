// Each model's name as the providers last listed it, remembered across launches (Storage, per device): a provider's
// catalog comes seconds after a start, and until then labels show the name a model had, not its id.
import { effect, signal, Storage, untracked } from "nsh";
import type { ModelSelection, Task } from "@suco/protocol/client";
import { CLIENT_STORAGE, readModelNamesStorage, serializeModelNames } from "./clientStorage.ts";
import { taskSelection } from "./delegations.ts";
import { orchestration, providers } from "./host.ts";
import { isProviderRebindPending, providerDisplayName } from "./providerMeta.ts";

const KEY = CLIENT_STORAGE.modelNames.key;
const remembered = signal<Record<string, string>>({});
let storageBlocked = false;
const keyOf = (s: Pick<ModelSelection, "provider" | "model">) => `${s.provider}/${s.model}`;

/** Reads the names remembered last time, then keeps them up to date with each catalog. Call once at start. */
export async function loadModelNames(): Promise<void> {
  const { names, blocked } = await readModelNamesStorage(Storage);
  storageBlocked = blocked;
  remembered.set(names);
  effect(() => {
    const list = providers();
    if (!list) return;
    const next = { ...untracked(remembered) };
    let changed = false;
    for (const p of list) {
      for (const m of p.models ?? []) {
        const key = keyOf({ provider: p.provider, model: m.id });
        if (next[key] !== m.label) {
          next[key] = m.label;
          changed = true;
        }
      }
    }
    if (!changed) return;
    remembered.set(next);
    if (!storageBlocked) {
      Storage.setItem(KEY, serializeModelNames(next)).catch(() => {});
    }
  });
}

/** The provider's model list is still on its way: no snapshot yet, or it is checking or discovering. */
function catalogPending(provider: ModelSelection["provider"]): boolean {
  const list = providers();
  if (!list) return true;
  const snapshot = list.find((p) => p.provider === provider);
  if (!snapshot || snapshot.models || isProviderRebindPending(snapshot)) return false;
  return (
    snapshot.status.state === "checking" || (snapshot.status.state === "ready" && snapshot.discoveryError === null)
  );
}

/** A model's name: the catalog's once it has come (its id when the catalog does not list it, as the model menu shows
 * it); until then, or when it cannot be read, the name remembered from an earlier catalog, else the id. */
export function modelDisplayName(selection: Pick<ModelSelection, "provider" | "model">): string {
  const models = providers()?.find((p) => p.provider === selection.provider)?.models;
  if (models) return models.find((m) => m.id === selection.model)?.label ?? selection.model;
  return remembered()[keyOf(selection)] ?? selection.model;
}

/** No name to show yet: the catalog is still coming and none was remembered (a first launch), so a label waits for it
 * rather than flashing the id. */
export function modelNamePending(selection: Pick<ModelSelection, "provider" | "model">): boolean {
  return catalogPending(selection.provider) && remembered()[keyOf(selection)] === undefined;
}

/** A model's name as its provider lists it (remembered from an earlier start until the catalog comes; its id when neither has it). */
export function modelLabelOf(selection: ModelSelection): string {
  return modelDisplayName(selection);
}

/** A model's name after its provider's. */
export function modelName(selection: ModelSelection): string {
  return `${providerDisplayName(selection.provider, providers())} ${modelLabelOf(selection)}`;
}

/** The active/executed model selection for a delegated task. */
export function taskModel(task: Task): ModelSelection {
  return taskSelection(orchestration(), task);
}

/** The task's model, after its provider. */
export function taskModelLabel(task: Task): string {
  return modelName(taskModel(task));
}
