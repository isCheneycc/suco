// Shared DIP rendering context and typed renderer contract for `UI_NODE_REGISTRY` nodes.
// Pure types only: zero runtime imports so node renderers and `uiNodeRegistry.ts` stay strictly acyclic.
import type { JSX } from "nsh";
import type {
  CompiledUiBlock,
  UiBlockCondition,
  UiBlockNode,
  UiButtonSubmitAction,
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
  /** Reactive accessor for the single unified `(doc, state)` render snapshot (scope, conditions, exprValues, templates). */
  readonly snapshot: () => UiDocumentRenderSnapshot;
  /** Alias for `snapshot()` kept for callers reading the unified render snapshot. */
  readonly renderSnapshot: () => UiDocumentRenderSnapshot;
  /** Reactive accessor for the evaluated `state + computed` scope record from `snapshot()`. */
  readonly scope: () => Readonly<UiScopeRecord>;
  /** Cumulative effective opacity inherited from ancestor containers (`1` at document root, M3). */
  readonly effectiveOpacity: number;
  /** True only while rendering an unclosed streaming `partial: true` preview (M1/S1). */
  readonly isPartial?: boolean;
  /** True when controls, state writes, file links, and submit actions must stay read-only (`isPartial || liveTruncated`, M3-R2). */
  readonly readOnly?: boolean;
  /** Updates one interactive state key and persists it when the block has a non-anonymous state key. */
  readonly setKey: (key: string, value: UiStatePrimitive) => void;
  /** Atomically applies a batch of validated interactive state key updates in one signal & persistence pass. */
  readonly setKeys: (updates: Readonly<UiStateRecord>) => void;
  /** O(1) template reader backed by `snapshot().templates` under the block's 32,768 chars output budget. */
  readonly formatText: (template: string) => string;
  /** O(1) `visibleWhen` reader backed by `snapshot()` (`conditions` for `{ expr }`, `scope` for `{ stateKey, equals }`). */
  readonly isVisible: (condition: UiBlockCondition | undefined) => boolean;
  /** Recursive node delegation back to the host registry (eliminates child -> registry import cycles). */
  readonly renderNode: (node: UiBlockNode, effectiveOpacity?: number) => JSX.Element;
  /** Optional DIP port for opening workspace files from `fileRef` nodes. */
  readonly onOpenFile?: (path: string, line?: number, endLine?: number) => void;
  /** Optional DIP port for Stage 3 direct card action submission (`button` with `action.kind === "submit"`). */
  readonly onSubmitAction?: (action: UiButtonSubmitAction, formattedMessage: string) => void;
  /** Optional reactive DIP port reporting whether a `submit` action ID has already been submitted. */
  readonly isActionSubmitted?: (actionId: string) => boolean;
  /** Optional reactive DIP port reporting whether a `submit` action ID currently has an in-flight RPC. */
  readonly isActionPending?: (actionId: string) => boolean;
}

export type UiNodeRenderer<T extends UiBlockNode = UiBlockNode> = (node: T, ctx: UiNodeRenderContext) => JSX.Element;
