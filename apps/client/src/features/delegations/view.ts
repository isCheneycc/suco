// The delegations Tab's view (search, filter, grouping, order, the groups opened), kept while the panel shows other
// conversations or the side panel covers it (going to a child and back keeps the search). The side panel's "上一条 /
// 下一条" go in the order it gives.
import { signal } from "nsh";
import type { DelegationFilter, DelegationGrouping, DelegationSort, DelegationView } from "../../stores/delegations.ts";

export const query = signal("");
export const filter = signal<DelegationFilter>("all");
export const grouping = signal<DelegationGrouping>("wave");
export const sort = signal<DelegationSort>("newest");
/** Groups opened or closed against the default; a new search, filter or grouping starts from the default again. */
export const toggled = signal<ReadonlySet<string>>(new Set());

export const setQuery = (value: string) => {
  if (value.trim() !== query().trim()) toggled.set(new Set());
  query.set(value);
};
export const setFilter = (value: DelegationFilter) => {
  toggled.set(new Set());
  filter.set(value);
};
export const setGrouping = (value: DelegationGrouping) => {
  toggled.set(new Set());
  grouping.set(value);
};
export const clearNarrowing = () => {
  toggled.set(new Set());
  query.set("");
  filter.set("all");
};
export const toggleGroup = (key: string) => {
  const next = new Set(toggled());
  if (!next.delete(key)) next.add(key);
  toggled.set(next);
};

/** The view as the Tab shows it now. */
export const delegationView = (): DelegationView => ({
  query: query(),
  filter: filter(),
  grouping: grouping(),
  sort: sort(),
  toggled: toggled(),
});
