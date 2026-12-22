// What became of a request the agent waited on the user for, in the app's words. Pure, for node:test.
import type { RuntimeRequestRecord, ToolItemStatus } from "@suco/protocol/client";
import { requestClosedLabel } from "../../stores/requestSpecs.ts";
import { tr } from "../../stores/i18n.ts";

/** How a request ended: answered (and how), withdrawn or expired. */
export function closedLabel(record: RuntimeRequestRecord): string {
  return requestClosedLabel(record);
}

/**
 * What a tool's row says of its answered approval: nothing once allowed (the tool ran, as asked), how it ended
 * otherwise (denied, expired, withdrawn); `null` while it waits.
 */
export function approvalNote(record: RuntimeRequestRecord): string | null {
  if (record.status === "pending") return null;
  if (record.status === "answered" && record.answer?.kind === "approve") return null;
  return closedLabel(record);
}

/** Match the delivery override in requestClosedLabel, including when a request was withdrawn or expired. */
export function deliveryTone(record: Pick<RuntimeRequestRecord, "status" | "deliveryStatus">): string {
  return deliveryIssueTone(record) ?? "text-faint";
}

function deliveryIssueTone(record: Pick<RuntimeRequestRecord, "status" | "deliveryStatus">) {
  if (record.status !== "answered") return null;
  if (record.deliveryStatus === "failed") return "text-destructive";
  if (record.deliveryStatus === "uncertain") return "text-warning";
  return null;
}

const TOOL_STATUS: Record<ToolItemStatus, { readonly label: string; tone: string } | null> = {
  completed: null,
  running: {
    get label() {
      return tr("session.toolStatus.running");
    },
    tone: "text-faint",
  },
  failed: {
    get label() {
      return tr("session.toolStatus.failed");
    },
    tone: "text-destructive",
  },
  // Turned down by the user: an outcome as any, not a warning.
  declined: {
    get label() {
      return tr("session.toolStatus.declined");
    },
    tone: "text-faint",
  },
  interrupted: {
    get label() {
      return tr("session.toolStatus.interrupted");
    },
    tone: "text-faint",
  },
};

/** Keep the tool result primary. An approval delivery problem remains visible even after the tool ends. */
export function toolRowStatus(status: ToolItemStatus, approval?: RuntimeRequestRecord) {
  const tool = TOOL_STATUS[status];
  if (!approval) return { primary: tool, delivery: null };
  const note = approvalNote(approval);
  const tone = deliveryIssueTone(approval);
  // While running a denial or expiry is shown immediately. Completed tools have no status of their own.
  if (note !== null && (status === "running" || !tool)) {
    return { primary: { label: note, tone: tone ?? "text-faint" }, delivery: null };
  }
  return { primary: tool, delivery: tone ? { label: closedLabel(approval), tone } : null };
}
