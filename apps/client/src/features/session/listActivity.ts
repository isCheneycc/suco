import { cleanup } from "nsh";

const mounted = new Map<string, object>();
export function registerMainList(id: string) {
  const instance = {};
  mounted.set(id, instance);
  cleanup(() => {
    if (mounted.get(id) === instance) mounted.delete(id);
  });
}

export const hasMainList = (id: string) => mounted.has(id);
