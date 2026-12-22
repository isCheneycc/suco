import { cleanup } from "nsh";
import { addProtectedConversations, scheduleConversationPrune } from "../../stores/conversations.ts";

const mounted = new Map<string, object>();
addProtectedConversations(() => mounted.keys(), "hot");

export function registerMainList(id: string) {
  const instance = {};
  mounted.set(id, instance);
  cleanup(() => {
    if (mounted.get(id) === instance) {
      mounted.delete(id);
      scheduleConversationPrune();
    }
  });
}

export const hasMainList = (id: string) => mounted.has(id);
