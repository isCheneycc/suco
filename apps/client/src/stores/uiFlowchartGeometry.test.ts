import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  computeFlowchartBend,
  FLOWCHART_CHEVRON_SIZE,
  insetFlowchartArrowTip,
  trimPolylineForOpenChevron,
} from "./uiFlowchartGeometry.ts";

describe("client static flowchart canvas stroke shaping", () => {
  test("consecutive bends share short segments and never turn into the arrowhead", () => {
    const points = [
      { x: 0, y: 0 },
      { x: 0, y: 20 },
      { x: 5, y: 20 },
      { x: 5, y: 30 },
    ];
    const first = computeFlowchartBend(points, 1);
    const last = computeFlowchartBend(points, 2);
    assert.ok(first && last);
    assert.ok(first.exit.x <= last.entry.x);
    assert.ok(last.exit.y <= 30 - FLOWCHART_CHEVRON_SIZE);
    assert.equal(computeFlowchartBend(insetFlowchartArrowTip(points), 2), null);
    const scaled = points.map(({ x, y }) => ({ x, y: y + 232.1 }));
    assert.equal(computeFlowchartBend(insetFlowchartArrowTip(scaled), 2), null);
    assert.equal(computeFlowchartBend([points[0]!, points[0]!, points[1]!], 1), null);
  });

  test("micro-trim retracts only the terminal point cleanly for open V chevrons", () => {
    assert.deepEqual(
      trimPolylineForOpenChevron(
        [
          { x: 20, y: 50 },
          { x: 100, y: 50 },
        ],
        1.25,
      ),
      [
        { x: 20, y: 50 },
        { x: 99.25, y: 50 },
      ],
    );
    assert.deepEqual(
      trimPolylineForOpenChevron(
        [
          { x: 20, y: 50 },
          { x: 22, y: 50 },
        ],
        1.25,
      ),
      [
        { x: 20, y: 50 },
        { x: 21.5, y: 50 },
      ],
    );
  });
});
