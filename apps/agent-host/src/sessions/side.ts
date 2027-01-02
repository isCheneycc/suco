// Side chats ("旁聊", `/side`): what a side chat's session is told before its first message. Pure.
import { cutText, cutTextTail, toWellFormedText } from "@suco/protocol";

/** How much of the main turn's request and of its reply so far go along. */
const PROMPT_CHARS = 1000;
const PARTIAL_CHARS = 2000;

const head = (text: string, limit: number) => (text.length > limit ? `${cutText(text, limit)}…` : text);
const tail = (text: string, limit: number) => (text.length > limit ? `…${cutTextTail(text, limit)}` : text);

/**
 * The preface of a side chat's first message in a new session: what a side chat is, read-only while it is, and while
 * the main conversation's turn runs, that it does (a fork shows tool calls in progress as interrupted)
 * with what it was asked and has replied so far (no fork holds a reply still being written).
 */
export function sidePreface(input: {
  readOnly: boolean;
  running: { prompt: string | null; partial: string } | null;
}): string {
  const lines = [
    "=== Suco side chat (旁聊) ===",
    "The user opened this side chat from their main conversation to ask something on the side. What is said here " +
      "stays here: the main conversation does not see it.",
  ];
  if (input.readOnly) {
    lines.push(
      "It is read-only: do not change files or run anything that changes something; answer from what you know.",
    );
  }
  const running = input.running;
  if (running) {
    const prompt = running.prompt === null ? "" : toWellFormedText(running.prompt).trim();
    const asked = prompt ? ` (the user asked: """${head(prompt, PROMPT_CHARS)}""")` : "";
    lines.push(
      `The main conversation's turn was still running when this side chat opened${asked}. Tool calls in progress ` +
        'there may show here as interrupted, with no result or "No response requested."; they were not interrupted, ' +
        "they went on running in the main conversation.",
    );
    const partial = toWellFormedText(running.partial).trim();
    if (partial !== "") {
      lines.push(`What it had replied by then (still being written):\n"""\n${tail(partial, PARTIAL_CHARS)}\n"""`);
    }
  }
  return lines.join("\n");
}
