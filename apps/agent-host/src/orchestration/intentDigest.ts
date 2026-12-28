import { createHash } from "node:crypto";

// JSON object order is immaterial. Array order (messages, choices, etc.) is significant.
function canonical(_key: string, value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .toSorted()
      .map((key) => [key, (value as Record<string, unknown>)[key]]),
  );
}

/** Canonical JSON for command receipts and short-lived queue undo records. Callers supply the identity fields. */
export function intentDigest(intent: object): string {
  return createHash("sha256").update(JSON.stringify(intent, canonical)).digest("hex");
}
