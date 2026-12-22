// Pure DIP application command bus: decouples platform shells (native menus, tray, updater) from feature dialogs
// and actions. Composition root (`App.tsx`) registers concrete feature handlers at startup; zero NSH imports.
import type { SettingsSectionId } from "./commandPalette.ts";

export interface AppCommandMap {
  openSettings: (section?: SettingsSectionId) => void;
  openPalette: () => void;
  openAddProject: (onAdded?: ((projectId: string) => void) | null) => void;
  openNewGroup: (moveThreadId?: string | null) => void;
  newChat: () => void;
  openOnboarding: (mode?: "replay" | "connect") => void;
}

export type AppCommandId = keyof AppCommandMap;

type AnyHandler = (...args: never[]) => void;

export interface CommandBus<M extends { [K in keyof M]: AnyHandler }> {
  register<K extends keyof M>(id: K, handler: M[K]): () => void;
  registerMany(handlers: Partial<M>): () => void;
  dispatch<K extends keyof M>(id: K, ...args: Parameters<M[K]>): boolean;
  has(id: keyof M): boolean;
  clear(): void;
}

export function createCommandBus<M extends { [K in keyof M]: AnyHandler }>(): CommandBus<M> {
  const handlers = new Map<keyof M, AnyHandler>();

  const register = <K extends keyof M>(id: K, handler: M[K]): (() => void) => {
    handlers.set(id, handler);
    return () => {
      if (handlers.get(id) === handler) handlers.delete(id);
    };
  };

  return {
    register,
    registerMany(batch) {
      const cleanups: (() => void)[] = [];
      for (const id of Object.keys(batch) as (keyof M)[]) {
        const fn = batch[id];
        if (fn) cleanups.push(register(id, fn));
      }
      return () => {
        for (const dispose of cleanups) dispose();
      };
    },
    dispatch<K extends keyof M>(id: K, ...args: Parameters<M[K]>): boolean {
      const handler = handlers.get(id) as ((...a: Parameters<M[K]>) => void) | undefined;
      if (!handler) return false;
      handler(...args);
      return true;
    },
    has(id) {
      return handlers.has(id);
    },
    clear() {
      handlers.clear();
    },
  };
}

const defaultBus = createCommandBus<AppCommandMap>();

export const registerCommand = <K extends AppCommandId>(id: K, handler: AppCommandMap[K]): (() => void) =>
  defaultBus.register(id, handler);
export const registerCommands = (handlers: Partial<AppCommandMap>): (() => void) => defaultBus.registerMany(handlers);
export const dispatchCommand = <K extends AppCommandId>(id: K, ...args: Parameters<AppCommandMap[K]>): boolean =>
  defaultBus.dispatch(id, ...args);
export const hasCommand = (id: AppCommandId): boolean => defaultBus.has(id);
export const clearCommands = (): void => defaultGovernorClear();

function defaultGovernorClear(): void {
  defaultBus.clear();
}
