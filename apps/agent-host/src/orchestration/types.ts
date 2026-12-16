import type { Command, CommandRejectionCode, OrchestrationEvent } from "@suco/protocol";

/** An event before the store numbers it. */
export type EventDraft = {
  [T in OrchestrationEvent["type"]]: { type: T; payload: Extract<OrchestrationEvent, { type: T }>["payload"] };
}[OrchestrationEvent["type"]];

/** A side effect to run after the transaction commits. */
export interface EffectDraft {
  kind: string;
  payload: unknown;
  availableAt?: number;
}

/** Maps a committed event to the side effects it needs. Pure: no I/O. */
export type Reactor = (event: OrchestrationEvent) => EffectDraft[];

export class CommandRejected extends Error {
  readonly code: CommandRejectionCode;

  constructor(code: CommandRejectionCode, message: string) {
    super(message);
    this.name = "CommandRejected";
    this.code = code;
  }
}

export type { Command };
