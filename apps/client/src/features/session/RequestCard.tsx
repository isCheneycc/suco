// Settled request records in the conversation timeline. All pending interactive requests
// render in ComposerDock Layer 4 via `promptRegistry`; once answered/closed, `tool_approval` settles to one quiet
// line under its tool (or joins the tool's row in `conversationRows`) while other kinds render compact settled cards.
import { uiText } from "../../platform/fonts.ts";
import { Text, View } from "nsh";
import type { RuntimeRequestRecord } from "@suco/protocol/client";
import { requestPendingSurface } from "../../stores/requestSpecs.ts";
import { SettledStatus, toolDisplayText } from "./dock/ApprovalDock.tsx";
import { renderSettledPrompt } from "./dock/promptRegistry.tsx";

type Request = RuntimeRequestRecord["request"];

const requestOf = <K extends Request["kind"]>(request: Request, kind: K) =>
  request.kind === kind ? (request as Extract<Request, { kind: K }>) : null;

export function RequestCard(props: { record: RuntimeRequestRecord }) {
  const pending = () => props.record.status === "pending";
  const pendingInDock = () => pending() && requestPendingSurface(props.record) === "dock";
  const settledDock = () => (pending() ? null : renderSettledPrompt(props.record));
  const settledTool = () => (pending() ? null : requestOf(props.record.request, "tool_approval"));

  return (
    <If when={!pendingInDock()}>
      <If
        when={settledDock()}
        else={
          <If when={settledTool()}>
            {(r) => (
              // Lined up with a tool row's text (its icon and gap before it): the answer, then what it was about (cut to
              // a line), its tool's row not being the one right above.
              <View class="flex-row items-center gap-2 pl-[22px]">
                <SettledStatus record={props.record} />
                <Text class={`line-clamp-1 shrink font-mono ${uiText("xs")} text-faint`}>
                  {toolDisplayText(r()).trimStart().split("\n")[0]}
                </Text>
              </View>
            )}
          </If>
        }
      >
        {(el) => el()}
      </If>
    </If>
  );
}
