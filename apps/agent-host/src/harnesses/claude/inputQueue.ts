import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";

/**
 * The async iterable a Claude session reads its input from (streaming input mode). The CLI process lives as
 * long as this stays open, so one Suco session is one `query()`. Anything pushed while a turn runs is steered
 * into that turn, which is why the Host only pushes when it means to.
 */
export class InputQueue implements AsyncIterable<SDKUserMessage> {
  readonly #buffered: SDKUserMessage[] = [];
  #waiting: ((result: IteratorResult<SDKUserMessage>) => void) | null = null;
  #closed = false;

  push(message: SDKUserMessage): void {
    if (this.#closed) throw new Error("the Claude session's input is closed");
    const waiting = this.#waiting;
    if (waiting) {
      this.#waiting = null;
      waiting({ value: message, done: false });
    } else {
      this.#buffered.push(message);
    }
  }

  close(): void {
    this.#closed = true;
    this.#waiting?.({ value: undefined, done: true });
    this.#waiting = null;
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const next = this.#buffered.shift();
        if (next) return Promise.resolve({ value: next, done: false });
        if (this.#closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => (this.#waiting = resolve));
      },
    };
  }
}
