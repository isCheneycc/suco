// Shared DIP rendering context and typed renderer contract for `UI_NODE_REGISTRY` nodes.
// Pure types only: zero runtime imports so node renderers and `uiNodeRegistry.ts` stay strictly acyclic.
import type { JSX } from "nsh";
import type {
  CompiledUiBlock,
  UiBlockCondition,
  UiBlockNode,
  UiDocumentRenderSnapshot,
  UiScopeRecord,
  UiStatePrimitive,
  UiStateRecord,
} from "@suco/shared";

export interface UiNodeRenderContext {
  /** Reactive accessor for the active compiled document. */
  readonly doc: () => CompiledUiBlock;
  /** Reactive accessor for the block's mutable interactive state record. */
  readonly state: () => Readonly<UiStateRecord>;
  /** Reactive accessor for the single unified `(doc, state)` render snapshot (scope, conditions, templates). */
  readonly renderSnapshot: () => UiDocumentRenderSnapshot;
  /** Reactive accessor for the evaluated `state + computed` scope record from `renderSnapshot()`. */
  readonly scope: () => Readonly<UiScopeRecord>;
  /** Updates one interactive state key and persists it when the block has a non-anonymous state key. */
  readonly setKey: (key: string, value: UiStatePrimitive) => void;
  /** O(1) template reader backed by `renderSnapshot().templates` under the block's 32,768 chars output budget. */
  readonly formatText: (template: string) => string;
  /** O(1) `visibleWhen` reader backed by `renderSnapshot()` (`conditions` for `{ expr }`, `scope` for `{ stateKey, equals }`). */
  readonly isVisible: (condition: UiBlockCondition | undefined) => boolean;
  /** Recursive node delegation back to the host registry (eliminates child -> registry import cycles). */
  readonly renderNode: (node: UiBlockNode) => JSX.Element;
}

export type UiNodeRenderer<T extends UiBlockNode = UiBlockNode> = (node: T, ctx: UiNodeRenderContext) => JSX.Element;
