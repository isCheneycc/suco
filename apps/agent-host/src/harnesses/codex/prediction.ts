import { type CodexAppServer, RpcError } from "./appServer.ts";
import { METHOD_NOT_FOUND } from "./protocol.ts";

const PROMPT = `Predict the single brief message the human user would most likely type next. Do not answer as the assistant, continue the task or use tools.
Only suggest one obvious, low-risk step toward the user's goal, such as finishing a requested step or fixing a specific failure just reported. Respect limits like "only analyze".
Output exactly NO_PREDICTION if the request is complete, the user only wanted an explanation, the next step is optional or uncertain, or it requires a choice, missing information, new goal, permissions, destructive action or external action.
Match the human user's recent language, tone and brevity, ignoring logs and automated messages. Name the concrete action instead of saying yes or OK.
Return just one short line (about 12 words or 20 CJK characters) or NO_PREDICTION. No labels, quotes, markup or slash commands.`;

export function predictionText(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (
    text.length > 120 ||
    !/[\p{L}\p{N}]/u.test(text) ||
    /[\p{Cc}\p{Zl}\p{Zp}]|NO_PREDICTION|suco-(?:model|thread)|^\[suco|^[/`"“「]/iu.test(text)
  )
    return null;
  return text;
}

// A shared app-server can outlive individual sessions. Recheck only after the binary restarts.
const unsupported = new WeakSet<CodexAppServer>();

export async function samplePrompt(
  server: CodexAppServer,
  threadId: string,
  expectedTurnId: string,
  signal: AbortSignal,
) {
  if (unsupported.has(server) || signal.aborted) return null;
  let requestId: number | undefined;
  const cancel = () => {
    if (requestId !== undefined) void server.request("thread/sample/cancel", { requestId }).catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const result = await server.request<{ sourceTurnId: string; text: unknown }>(
      "thread/sample",
      {
        threadId,
        expectedTurnId,
        prompt: PROMPT,
        effort: "low",
        turnTrigger: "composer_predictions",
        threadSource: "composer_predictions",
        disableMcp: true,
        interruptOnCancel: true,
      },
      45000,
      (id) => {
        requestId = id;
      },
    );
    return !signal.aborted && result?.sourceTurnId === expectedTurnId ? predictionText(result.text) : null;
  } catch (error) {
    if (error instanceof RpcError && error.code === METHOD_NOT_FOUND) {
      unsupported.add(server);
      return null;
    }
    // A transport timeout drops the local waiter without confirming that Codex stopped the sample.
    if (!(error instanceof RpcError) && !signal.aborted) cancel();
    throw error;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
