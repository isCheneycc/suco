import { SucoMcpToolOutput } from "../harnesses/visualDelivery.ts";
import type { ProviderId } from "@suco/protocol";
import type { FastifyInstance } from "fastify";
import { type SucoTools, ToolError } from "../delegation/tools.ts";
import { PRODUCT_VERSION } from "../version.ts";

// The Suco MCP endpoint: Streamable HTTP with JSON responses only (no SSE), one for the whole
// Host. The bearer token names the calling thread and session provider. Loopback only, behind the Host/Origin check every route has.

export const SUCO_MCP_PATH = "/mcp";
const PROTOCOL_VERSION = "2025-06-18";
/** A task text is at most 64 KiB; JSON escaping can grow it several times. */
const BODY_LIMIT = 1024 * 1024;
const ANNOTATIONS = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: { name?: unknown; arguments?: unknown; protocolVersion?: unknown };
}

export function registerSucoMcp(app: FastifyInstance, tools: SucoTools): void {
  app.post(SUCO_MCP_PATH, { bodyLimit: BODY_LIMIT }, async (req, reply) => {
    const auth = req.headers.authorization ?? "";
    const identity = auth.startsWith("Bearer ") ? tools.identityOf(auth.slice(7)) : null;
    if (!identity) return reply.code(401).send({ code: "bad_token", message: "unknown Suco MCP token" });
    const body = req.body as JsonRpcMessage | JsonRpcMessage[];
    const messages = Array.isArray(body) ? body : [body];
    const answers = (
      await Promise.all(messages.map((m) => handle(tools, identity.threadId, identity.provider, m)))
    ).filter((a) => a !== null);
    // Only notifications: nothing to answer (MCP: 202 Accepted).
    if (answers.length === 0) return reply.code(202).send();
    return reply.send(Array.isArray(body) ? answers : answers[0]);
  });
  // No server-initiated stream: clients fall back to plain request/response.
  app.get(SUCO_MCP_PATH, async (_req, reply) => reply.code(405).header("allow", "POST").send());
}

async function handle(
  tools: SucoTools,
  threadId: string,
  provider: ProviderId | null,
  message: JsonRpcMessage,
): Promise<object | null> {
  if (!message || typeof message !== "object") return rpcError(null, -32600, "invalid request");
  if (message.id === undefined || message.id === null) return null;
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id: message.id, result });
  switch (message.method) {
    case "initialize": {
      const asked = message.params?.protocolVersion;
      return ok({
        protocolVersion: typeof asked === "string" ? asked : PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "suco", version: PRODUCT_VERSION },
      });
    }
    case "ping":
      return ok({});
    case "tools/list":
      return ok({
        tools: tools.list(threadId, provider).map((t) => ({
          ...t,
          annotations: {
            ...ANNOTATIONS,
            readOnlyHint: t.name === "turn_assets" || t.name === "view_resource" || t.name === "suco_ui_reference",
          },
        })),
      });
    case "tools/call": {
      const name = message.params?.name;
      if (typeof name !== "string") return rpcError(message.id, -32602, "tools/call needs a tool name");
      try {
        const value = await tools.call(threadId, name, message.params?.arguments, provider);
        if (value instanceof SucoMcpToolOutput) return ok({ content: value.content });
        return ok({ content: [{ type: "text", text: JSON.stringify(value, null, 2) }] });
      } catch (error) {
        if (!(error instanceof ToolError)) tools.log(`suco tool ${name} failed`, error);
        const text = error instanceof Error ? error.message : String(error);
        return ok({ content: [{ type: "text", text: `error: ${text}` }], isError: true });
      }
    }
    default:
      return rpcError(message.id, -32601, `unknown method ${String(message.method)}`);
  }
}

function rpcError(id: JsonRpcMessage["id"], code: number, message: string) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}
