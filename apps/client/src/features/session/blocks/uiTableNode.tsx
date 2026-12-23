// Table node renderer for `UI_NODE_REGISTRY` (`table`).
import { type JSX, Scroll, Text, View } from "nsh";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "nsh/base";
import type { UiTableNode } from "@suco/shared";
import { RADIUS } from "../../../components/index.ts";
import { uiText } from "../../../platform/fonts.ts";
import { t } from "../../../platform/i18n.ts";
import { formatUiTableCell } from "../../../stores/uiBlockRuntime.ts";
import type { UiNodeRenderContext } from "./uiNodeContext.ts";

function UiTableView(props: { node: UiTableNode; ctx: UiNodeRenderContext }) {
  const formatCell = (cell: UiTableNode["rows"][number][number] | undefined): string => {
    if (cell === undefined) return "—";
    if (typeof cell === "string") return props.ctx.formatText(cell);
    return formatUiTableCell(cell);
  };
  return (
    <Scroll horizontal class={`w-full ${RADIUS.lg} border border-border bg-background/60`}>
      <Table accessibilityLabel={t("uiBlock.tableA11y")} class="min-w-full">
        <TableHeader class="border-b border-border bg-muted/60">
          <TableRow class="flex-row">
            <Each of={props.node.columns}>
              {(col) => (
                <TableHead class="min-w-[96px] flex-1 px-3 py-2">
                  <Text class={`${uiText("xs", 600)} text-muted-foreground`}>{props.ctx.formatText(col())}</Text>
                </TableHead>
              )}
            </Each>
          </TableRow>
        </TableHeader>
        <TableBody>
          <Each of={props.node.rows}>
            {(row, idx) => (
              <TableRow
                class={`flex-row border-b border-border/60 last:border-b-0 ${idx() % 2 === 1 ? "bg-muted/25" : ""}`}
              >
                <Each of={props.node.columns}>
                  {(_col, colIdx) => (
                    <TableCell class="min-w-[96px] flex-1 px-3 py-2">
                      <View selectable>
                        <Text class={`${uiText(13, 400, 18)} tabular-nums text-foreground`}>
                          {formatCell(row()[colIdx()])}
                        </Text>
                      </View>
                    </TableCell>
                  )}
                </Each>
              </TableRow>
            )}
          </Each>
        </TableBody>
      </Table>
    </Scroll>
  );
}

export function renderUiTableNode(node: UiTableNode, ctx: UiNodeRenderContext): JSX.Element {
  return <UiTableView node={node} ctx={ctx} />;
}
