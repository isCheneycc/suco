import type { StructuredTextParams } from "@suco/protocol";

/**
 * Error carrying a stable machine-readable `reason` (and optional interpolation `reasonParams`)
 * alongside a human-readable fallback `message`, so WebSocket RPC responses can forward structured
 * diagnostics for client-side localization while preserving raw context for older clients and logs.
 */
export class StructuredHostError extends Error {
  readonly reason: string;
  readonly reasonParams: StructuredTextParams | undefined;

  constructor(reason: string, message: string, reasonParams?: StructuredTextParams) {
    super(message);
    this.name = "StructuredHostError";
    this.reason = reason;
    this.reasonParams = reasonParams;
  }
}
