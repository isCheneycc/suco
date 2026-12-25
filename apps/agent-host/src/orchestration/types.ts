import type { Command, CommandRejectionCode, OrchestrationEvent } from "@suco/protocol";
import type { ResolvedMessageQuestionAnswer } from "./messageQuestions.ts";

/** An event before the store numbers it. Host-local fields sit outside `payload` and never enter SQLite or WS. */
export type EventDraft = {
  [T in OrchestrationEvent["type"]]: T extends "queue.steerRequested"
    ? {
        type: T;
        payload: Extract<OrchestrationEvent, { type: T }>["payload"];
        /** Host-local resolved answers passed to post-commit listeners for this batch only (never persisted or broadcast). */
        questionAnswers?: readonly ResolvedMessageQuestionAnswer[];
      }
    : { type: T; payload: Extract<OrchestrationEvent, { type: T }>["payload"] };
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
