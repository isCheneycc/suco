// Search and grouping belong to the owner, including while inspecting a child or switching tabs.
import { createWorkbench } from "../../stores/workbench.ts";
import { updateWorkbench, workbench } from "../../stores/workbenchState.ts";
import type { DelegationFilter, DelegationGrouping, DelegationSort, DelegationView } from "../../stores/delegations.ts";

const defaults = createWorkbench("").delegations;
export const delegationView = () => workbench()?.delegations ?? defaults;
const patch = (change: Partial<DelegationView>) =>
  updateWorkbench((s) => ({ ...s, delegations: { ...s.delegations, ...change } }));
export const query = () => delegationView().query;
export const filter = () => delegationView().filter;
export const grouping = () => delegationView().grouping;
export const sort = () => delegationView().sort;
export const setSort = (value: DelegationSort) => patch({ sort: value });
export const setQuery = (value: string) =>
  patch({ query: value, toggled: value.trim() === query().trim() ? delegationView().toggled : new Set() });
export const setFilter = (value: DelegationFilter) => patch({ filter: value, toggled: new Set() });
export const setGrouping = (value: DelegationGrouping) => patch({ grouping: value, toggled: new Set() });
export const clearNarrowing = () => patch({ query: "", filter: "all", toggled: new Set() });
export const toggleGroup = (key: string) => {
  const next = new Set(delegationView().toggled);
  if (!next.delete(key)) next.add(key);
  patch({ toggled: next });
};
