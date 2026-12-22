import { z } from "zod";
import { isWellFormedText, PREVIEW_MESSAGE_MAX_BYTES } from "@suco/protocol/client";

const proof = z.string().length(43);
const page = z.int().positive();
const coordinate = z.number().min(0).max(65536);
const message = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("oversized"), proof, page }),
  z.strictObject({ type: z.literal("ready"), proof, page, total: page, zoom: z.int().min(25).max(400) }),
  z.strictObject({ type: z.literal("failed"), proof, forbidden: z.boolean(), message: z.string().max(512) }),
  z.strictObject({ type: z.enum(["loading", "clear", "empty"]), proof }),
  z.strictObject({
    type: z.literal("selection"),
    proof,
    page,
    text: z
      .string()
      .trim()
      .min(1)
      .refine((value) => value.length <= 8000 && isWellFormedText(value)),
    x: coordinate,
    y: coordinate,
    width: coordinate,
    height: coordinate,
  }),
]);

// A WebView reports only data, never a trustworthy source URL. This proof is
// delivered to its one authorized page, not in the URL or a navigation event.
export function pdfMessage(data: string, nonce: string, currentPage: number | null) {
  if (data.length > PREVIEW_MESSAGE_MAX_BYTES || new TextEncoder().encode(data).length > PREVIEW_MESSAGE_MAX_BYTES)
    return null;
  try {
    const parsed = message.safeParse(JSON.parse(data));
    if (!parsed.success || parsed.data.proof !== nonce) return null;
    const m = parsed.data;
    if (m.type === "ready" && m.page > m.total) return null;
    if ((m.type === "selection" || m.type === "oversized") && m.page !== currentPage) return null;
    if (m.type === "selection" && (!m.width || !m.height)) return null;
    return m;
  } catch {
    return null;
  }
}
