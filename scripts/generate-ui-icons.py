#!/usr/bin/env python3
"""Generate Suco's original dual-master UI icons (12pt and 16pt) with parameterized stroke width.

Visual language:
- Two optical masters drawn at display size: 16x16 (used for 16pt and 20pt) and 12x12 (used for 12pt).
- Default stroke width: 1.25pt, pure black (#000) template SVGs tinted via NSH `tint-current`.
- Unified geometry: 45-degree diagonals, 90-degree arrow wings, consistent corner radii, round caps and joins.

Usage:
  python3 scripts/generate-ui-icons.py
  python3 scripts/generate-ui-icons.py --stroke 1.25 --out apps/client/assets/icons/ui
"""

from __future__ import annotations

import argparse
import math
from pathlib import Path


def rrect(x: float, y: float, w: float, h: float, r: float) -> str:
    return (
        f"M{x + r:g} {y:g}H{x + w - r:g}"
        f"A{r:g} {r:g} 0 0 1 {x + w:g} {y + r:g}V{y + h - r:g}"
        f"A{r:g} {r:g} 0 0 1 {x + w - r:g} {y + h:g}H{x + r:g}"
        f"A{r:g} {r:g} 0 0 1 {x:g} {y + h - r:g}V{y + r:g}"
        f"A{r:g} {r:g} 0 0 1 {x + r:g} {y:g}Z"
    )


def arc_pt(cx: float, cy: float, r: float, deg: float) -> tuple[float, float]:
    a = math.radians(deg)
    return cx + r * math.cos(a), cy + r * math.sin(a)


def gear_path(cx: float, cy: float, r_out: float, r_in: float, teeth: int, frac: float = 0.42) -> str:
    pts: list[tuple[float, float]] = []
    step = 2 * math.pi / teeth
    h = step * frac / 2
    for i in range(teeth):
        a = i * step - math.pi / 2
        for ang, r in (
            (a - h * 1.28, r_in),
            (a - h, r_out),
            (a + h, r_out),
            (a + h * 1.28, r_in),
        ):
            pts.append((cx + r * math.cos(ang), cy + r * math.sin(ang)))
    return "M" + " L".join(f"{x:.2f} {y:.2f}" for x, y in pts) + " Z"


def star_path(cx: float, cy: float, ro: float, ri: float) -> str:
    pts: list[tuple[float, float]] = []
    for i in range(10):
        r = ro if i % 2 == 0 else ri
        a = math.radians(-90 + i * 36)
        pts.append((cx + r * math.cos(a), cy + r * math.sin(a)))
    return "M" + " L".join(f"{x:.2f} {y:.2f}" for x, y in pts) + " Z"


def sun_rays(cx: float, cy: float, r1: float, r2: float, count: int = 8) -> list[str]:
    rays: list[str] = []
    for i in range(count):
        deg = i * (360 / count)
        x1, y1 = arc_pt(cx, cy, r1, deg)
        x2, y2 = arc_pt(cx, cy, r2, deg)
        rays.append(f"M{x1:.2f} {y1:.2f}L{x2:.2f} {y2:.2f}")
    return rays


# Refresh / undo arc endpoints (16pt and 12pt)
RX16, RY16 = arc_pt(8, 8, 5.25, -45)
UX16, UY16 = arc_pt(8, 8, 5.25, -135)
RX12, RY12 = arc_pt(6, 6, 4.0, -45)
UX12, UY12 = arc_pt(6, 6, 4.0, -135)

# Gauge arc endpoints (16pt and 12pt): radius matches the 12.5pt / 9.5pt optical footprint of sidebar & edit.
GX16A, GY16A = arc_pt(8, 8.95, 6.25, 135)
GX16B, GY16B = arc_pt(8, 8.95, 6.25, 45)
GX12A, GY12A = arc_pt(6, 6.7, 4.75, 135)
GX12B, GY12B = arc_pt(6, 6.7, 4.75, 45)


# Part syntax:
# - "<d>"               : stroked path
# - "CIRCLE cx cy r"    : stroked circle
# - "DOT cx cy [r]"     : filled circle (optional explicit radius)
# - "FILL <d>"          : filled + light-stroked path (preserves rounded corners without bloating)
# - "FLAT <d>"          : filled-only path (no stroke; crisp edges and exact inner gaps)
# - "SOLID <d>"         : filled + full-stroked path (for bold solid blocks like stop/star-filled)

ICONS_16: dict[str, list[str]] = {
    # 1. Navigation & Structure (15)
    "arrow-up": ["M8 13.25V2.75", "M3.75 7L8 2.75L12.25 7"],
    "arrow-down": ["M8 2.75V13.25", "M3.75 9L8 13.25L12.25 9"],
    "external-link": ["M4.5 11.5L11.5 4.5", "M6 4.5H11.5V10"],
    "back": ["M13 3V6.5A3 3 0 0 1 10 9.5H3", "M6 6.5L3 9.5L6 12.5"],
    "chevron-down": ["M3.5 5.75L8 10.25L12.5 5.75"],
    "chevron-left": ["M10.25 3.5L5.75 8L10.25 12.5"],
    "chevron-right": ["M5.75 3.5L10.25 8L5.75 12.5"],
    "close": ["M3.75 3.75L12.25 12.25", "M12.25 3.75L3.75 12.25"],
    "close-others": [
        "M7.5 2.5H3.75A2 2 0 0 0 1.75 4.5V11.5A2 2 0 0 0 3.75 13.5H12.25A2 2 0 0 0 14.25 11.5V8.75",
        "M1.75 6.25H7.5V2.5",
        "M10.25 2.25L14.25 6.25",
        "M14.25 2.25L10.25 6.25",
    ],
    "plus": ["M8 2.75V13.25", "M2.75 8H13.25"],
    "maximize": [
        "M9.75 2.5H13.5V6.25",
        "M13.5 2.5L9.5 6.5",
        "M6.25 13.5H2.5V9.75",
        "M2.5 13.5L6.5 9.5",
    ],
    "restore": [
        "M13.25 6.5H9.5V2.75",
        "M9.5 6.5L13.5 2.5",
        "M2.75 9.5H6.5V13.25",
        "M6.5 9.5L2.5 13.5",
    ],
    "sidebar": [rrect(1.75, 2.5, 12.5, 11, 2), "M6 2.5V13.5"],
    "right-panel": [rrect(1.75, 2.5, 12.5, 11, 2), "M10 2.5V13.5"],
    "sidebar-in": [
        "M1.75 4.5A2 2 0 0 1 3.75 2.5H12.25A2 2 0 0 1 14.25 4.5V11.5A2 2 0 0 1 12.25 13.5H3.75A2 2 0 0 1 1.75 11.5",
        "M7.25 2.5V13.5",
        "M3.5 6.25V9.75",
        "M1.75 8H5.25",
    ],
    "sidebar-out": [
        "M1.75 4.5A2 2 0 0 1 3.75 2.5H12.25A2 2 0 0 1 14.25 4.5V11.5A2 2 0 0 1 12.25 13.5H3.75A2 2 0 0 1 1.75 11.5",
        "M7.25 2.5V13.5",
        "M1.75 8H5.25",
    ],
    "more": ["DOT 3.5 8 1.0", "DOT 8 8 1.0", "DOT 12.5 8 1.0"],
    "cube": ["M8 1.45 13.85 4.72V11.28L8 14.55 2.15 11.28V4.72Z M2.15 4.72 8 8 13.85 4.72 M8 8V14.55"],
    "list": ["DOT 3 4 0.9", "DOT 3 8 0.9", "DOT 3 12 0.9", "M6 4H13.25", "M6 8H13.25", "M6 12H13.25"],
    "search": ["CIRCLE 7 7 4.5", "M10.2 10.2L13.75 13.75"],
    "refresh": [
        f"M13.25 8A5.25 5.25 0 1 1 {RX16:.2f} {RY16:.2f}",
        f"M{RX16:.2f} {RY16 - 2.35:.2f}V{RY16:.2f}H{RX16 - 2.35:.2f}",
    ],
    # 2. Conversation & Collaboration
    "chat": [
        "M3.5 2.25H12.5A2 2 0 0 1 14.5 4.25V9A2 2 0 0 1 12.5 11H8.25L5.25 13.75V11H3.5A2 2 0 0 1 1.5 9V4.25A2 2 0 0 1 3.5 2.25Z",
        "M5 5.5H11",
        "M5 8H8.75",
    ],
    "context-compact": ["M5.5 1.5 8 4l2.5-2.5M2 6.5h12M2 9.5h12M5.5 14.5 8 12l2.5 2.5"],
    "session-link": [
        "M1.5 5.8c0-2.5 2.15-4.2 5.05-4.2s5.05 1.7 5.05 4.2S9.45 10 6.55 10c-.57 0-1.08-.06-1.6-.2L2 10.9l.85-2.25A3.85 3.85 0 0 1 1.5 5.8Z",
        "M13.55 6.9a3.55 3.55 0 0 1-.22 5.05l.77 2.42-2.82-1.04a5.43 5.43 0 0 1-4.92-1.05",
    ],
    "reply": [
        "M5.12 12.98A5.75 5.75 0 1 0 3.29 11.3L2.4 13.6Z",
        "DOT 5.6 8 0.8",
        "DOT 8 8 0.8",
        "DOT 10.4 8 0.8",
    ],
    # Capsule robot head with top antenna ball, vertical line eyes, side ear nubs, and 3 top-right dispatch rays
    "delegate": [
        rrect(2.25, 7.0, 9.0, 6.5, 3.0),
        "M1.5 9.4V11.1",
        "M12 9.4V11.1",
        "M6.75 7.0V4.5",
        "DOT 6.75 3.6 1.15",
        "M5.15 9.5V11.0",
        "M8.35 9.5V11.0",
        "M10.07 3.71L10.48 2.06",
        "M11.75 4.65L12.95 3.45",
        "M12.69 6.33L14.34 5.92",
    ],
    # Parent node deriving a child sub-agent node (distinct from Suco's cross-model `delegate` robot)
    "subagent": [
        "CIRCLE 5 4.75 2.5",
        "M5 7.25V9.5A2 2 0 0 0 7 11.5H9.15",
        "CIRCLE 11.5 11.5 2.25",
        "DOT 11.5 11.5 0.7",
    ],
    "bring-back": [
        "M13.25 12.5A5.5 5.5 0 0 0 7.75 7H2.75",
        "M6.25 3.5L2.75 7L6.25 10.5",
    ],
    "steer": ["M3 3V6.5A3 3 0 0 0 6 9.5H13", "M10 6.5L13 9.5L10 12.5"],
    "sub-thread": [
        "M2.25 3.75H13.5",
        "M4 3.75C6.25 3.75 6.25 10.25 8.5 10.25H13.75",
        "M11.25 7.75L13.75 10.25L11.25 12.75",
    ],
    "branch": [
        "CIRCLE 4.5 3.75 1.65",
        "CIRCLE 4.5 12.25 1.65",
        "CIRCLE 11.5 5.25 1.65",
        "M4.5 5.4V10.6",
        "M11.5 6.9A1.9 1.9 0 0 1 9.6 8.8H6.3A1.8 1.8 0 0 0 4.5 10.6",
    ],
    "send": ["M8 13V3", "M3.75 7.25L8 3L12.25 7.25"],
    "stop": ["SOLID " + rrect(4.25, 4.25, 7.5, 7.5, 1.5)],
    "at": [
        "CIRCLE 8 8 2.5",
        "M10.5 8V9.25A1.75 1.75 0 0 0 13.75 9.25V8A5.75 5.75 0 1 0 11.1 12.85",
    ],
    "attach": [
        "M13 7.5L7.5 13A3.25 3.25 0 0 1 2.9 8.4L8.95 2.35A2.1 2.1 0 0 1 11.9 5.3L6.3 10.9A0.95 0.95 0 0 1 4.95 9.55L9.4 5.1"
    ],
    # 45-degree soft cushion pushpin (continuous rounded silhouette, short needle)
    "pin": [
        "M11.92 4.08L13.08 5.24Q14.19 6.36 13 7.39C12.2 8.06 11.37 8.07 10.5 8.94C9.44 10.01 10.55 12.07 9.6 13.01Q8.83 13.78 7.93 12.89L5.53 10.47L3.11 8.07Q2.22 7.17 2.99 6.4C3.93 5.45 5.99 6.56 7.06 5.5C7.93 4.63 7.94 3.8 8.61 3Q9.64 1.81 10.76 2.92L11.92 4.08Z",
        "M5.53 10.47L2.34 13.66",
    ],
    # 45-degree soft cushion pushpin with orthogonal NW->SE diagonal slash and optical waist breaks
    "pin-off": [
        "M7.8 4.6C8.06 4.09 8.18 3.52 8.61 3Q9.64 1.81 10.76 2.92L11.92 4.08L13.08 5.24Q14.19 6.36 13 7.39C12.48 7.82 11.91 7.94 11.4 8.2",
        "M2.84 6.59Q2.39 7.35 3.11 8.07L5.53 10.47L7.93 12.89Q8.65 13.61 9.41 13.16",
        "M5.53 10.47L2.34 13.66",
        "M2.71 2.71L13.29 13.29",
    ],
    "bell": [
        "M4 10.5V6.75A4 4 0 0 1 12 6.75V10.5L13.5 12H2.5Z",
        "M6.5 13.75A1.75 1.75 0 0 0 9.5 13.75",
    ],
    # 3. Objects & Tools (11)
    "archive": [
        rrect(1.75, 2.25, 12.5, 3.25, 1),
        "M3 5.5V12A1.5 1.5 0 0 0 4.5 13.5H11.5A1.5 1.5 0 0 0 13 12V5.5",
        "M6.25 8.75H9.75",
    ],
    "stash-tray": [
        "M3.25 8.75V3A1.25 1.25 0 0 1 4.5 1.75H11.5A1.25 1.25 0 0 1 12.75 3V8.75",
        "M5.75 4.25H10.25",
        "M5.75 6.75H8.5",
        "M1.25 9.25H5.25L6.15 11H9.85L10.75 9.25H14.75V12.75A1.5 1.5 0 0 1 13.25 14.25H2.75A1.5 1.5 0 0 1 1.25 12.75Z",
    ],
    "copy": [
        "M10.25 4.25V3.5A1.5 1.5 0 0 0 8.75 2H3.5A1.5 1.5 0 0 0 2 3.5V8.75A1.5 1.5 0 0 0 3.5 10.25H4.25",
        rrect(5.75, 5.75, 8.25, 8.25, 1.75),
    ],
    "diff": [
        rrect(1.75, 1.75, 12.5, 12.5, 2),
        "M8 4.25V8.25",
        "M6 6.25H10",
        "M6 11H10",
    ],
    "edit": [
        "M7.25 3.75H4.25A2 2 0 0 0 2.25 5.75V11.75A2 2 0 0 0 4.25 13.75H10.25A2 2 0 0 0 12.25 11.75V8.75",
        "M11.6 2.4A1.42 1.42 0 0 1 13.6 4.4L8.4 9.6L5.75 10.25L6.4 7.6Z",
    ],
    # Distinct outer silhouettes for file categories: folded sheet, code brackets, lined doc, sliders, cylinder, photo frame.
    "file": [
        "M9.25 1.75H4A1.5 1.5 0 0 0 2.5 3.25V12.75A1.5 1.5 0 0 0 4 14.25H12A1.5 1.5 0 0 0 13.5 12.75V6Z",
        "M9.25 1.75V6H13.5",
    ],
    "file-code": [
        "M5.25 4.5L1.75 8L5.25 11.5",
        "M10.75 4.5L14.25 8L10.75 11.5",
        "M9.25 3L6.75 13",
    ],
    "file-json": [
        "M6 2.25H5.55C4.2 2.25 3.85 3.18 3.85 4.25V6C3.85 7.25 3.12 8 1.8 8C3.12 8 3.85 8.75 3.85 10V11.75C3.85 12.82 4.2 13.75 5.55 13.75H6",
        "M10 2.25H10.45C11.8 2.25 12.15 3.18 12.15 4.25V6C12.15 7.25 12.88 8 14.2 8C12.88 8 12.15 8.75 12.15 10V11.75C12.15 12.82 11.8 13.75 10.45 13.75H10",
    ],
    "file-config": [
        "M2.25 5H4.15",
        "CIRCLE 6 5 1.85",
        "M7.85 5H13.75",
        "M2.25 11H8.15",
        "CIRCLE 10 11 1.85",
        "M11.85 11H13.75",
    ],
    "file-data": [
        "M3 4.25A5 1.85 0 1 0 13 4.25A5 1.85 0 1 0 3 4.25Z",
        "M3 4.25V11.75A5 1.85 0 0 0 13 11.75V4.25",
        "M3 8A5 1.85 0 0 0 13 8",
    ],
    "file-media": [
        rrect(1.75, 2.5, 12.5, 11, 2),
        "DOT 5.5 6 1.0",
        "M2.5 11.75L6.25 8L9 10.75L11 8.75L13.75 11.5",
    ],
    "file-text": [
        rrect(2.5, 1.75, 11, 12.5, 1.75),
        "M5.25 5.5H10.75",
        "M5.25 8.25H10.75",
        "M5.25 11H8.25",
    ],
    "finder": [
        "M6 13H3.5A2 2 0 0 1 1.5 11V4.5A2 2 0 0 1 3.5 2.5H6L7.6 4.25H12A2 2 0 0 1 14 6.25V7",
        "CIRCLE 10.25 10.25 2.45",
        "M12 12L14.5 14.5",
    ],
    "folder": [
        "M1.75 4.5A2 2 0 0 1 3.75 2.5H6.25L7.75 4.25H12.25A2 2 0 0 1 14.25 6.25V11.5A2 2 0 0 1 12.25 13.5H3.75A2 2 0 0 1 1.75 11.5Z"
    ],
    "folder-open": [
        "M1.55 11.9V4.15Q1.55 2.55 3.15 2.55H6.2L7.95 4.3H11.7Q13.1 4.3 13.1 5.7V6.9 M1.6 11.65L3.25 7.83Q3.66 6.9 4.7 6.9H13.55Q15.1 6.9 14.48 8.37L12.9 12.2Q12.45 13.35 11.1 13.35H3Q1.12 13.35 1.6 11.65Z",
    ],
    "eye": [
        "M1.2 8S3.55 3.25 8 3.25 14.8 8 14.8 8 12.45 12.75 8 12.75 1.2 8 1.2 8Z",
        "CIRCLE 8 8 2.25",
    ],
    # Same almond silhouette as `eye` with NW->SE 45-degree slash, optical breaks, and lower-left pupil arc
    "eye-off": [
        "M6.48 3.44C6.96 3.32 7.46 3.25 8 3.25C12.45 3.25 14.8 8 14.8 8C14.8 8 14.27 9.07 13.24 10.2",
        "M9.52 12.56C9.04 12.68 8.54 12.75 8 12.75C3.55 12.75 1.2 8 1.2 8C1.2 8 1.73 6.93 2.76 5.8",
        "M6.41 6.41A2.25 2.25 0 0 0 9.59 9.59",
        "M2.71 2.71L13.29 13.29",
    ],
    "folder-plus": [
        "M1.75 4.5A2 2 0 0 1 3.75 2.5H6.25L7.75 4.25H12.25A2 2 0 0 1 14.25 6.25V11.5A2 2 0 0 1 12.25 13.5H3.75A2 2 0 0 1 1.75 11.5Z",
        "M8 7V10.8",
        "M6.1 8.9H9.9",
    ],
    "folder-write": [
        "M6 13.5H3.75A2 2 0 0 1 1.75 11.5V4.25A2 2 0 0 1 3.75 2.25H6.25L7.75 4H12.25A2 2 0 0 1 14.25 6V6.25",
        "M12.35 7.85A1.27 1.27 0 0 1 14.15 9.65L10.75 13.05L8.3 13.7L8.95 11.25Z",
    ],
    "pencil": [
        "M10.85 2.75A1.7 1.7 0 0 1 13.25 5.15L5.75 12.65L2.25 13.75L3.35 10.25Z",
        "M9.55 4.05L11.95 6.45",
    ],
    "rules": [
        "M9.25 1.75H4A1.5 1.5 0 0 0 2.5 3.25V12.75A1.5 1.5 0 0 0 4 14.25H12A1.5 1.5 0 0 0 13.5 12.75V6Z",
        "M9.25 1.75V6H13.5",
        "M5.25 8.75H10.5",
        "M5.25 11.25H8.5",
    ],
    "terminal": ["M2.75 4L6.75 8L2.75 12", "M8.25 12H13.25"],
    # 45-degree wrench with open jaw and solid geometric handle
    "tool": [
        "M13.55 4.65A3.35 3.35 0 0 1 9.0 7.75L4.55 12.2A1.45 1.45 0 0 1 2.5 10.15L6.95 5.7A3.35 3.35 0 0 1 11.35 2.45L9.75 4.05L11.95 6.25Z"
    ],
    "trash": [
        "M2.5 4.25H13.5",
        "M5.75 4.25V3A1 1 0 0 1 6.75 2H9.25A1 1 0 0 1 10.25 3V4.25",
        "M3.75 4.25L4.5 12.5A1.5 1.5 0 0 0 6 14H10A1.5 1.5 0 0 0 11.5 12.5L12.25 4.25",
        "M6.5 7V11.25",
        "M9.5 7V11.25",
    ],
    "undo": [
        f"M2.75 8A5.25 5.25 0 1 0 {UX16:.2f} {UY16:.2f}",
        f"M{UX16:.2f} {UY16 - 2.35:.2f}V{UY16:.2f}H{UX16 + 2.35:.2f}",
    ],
    "update": [
        "M2.5 10.25V12A1.5 1.5 0 0 0 4 13.5H12A1.5 1.5 0 0 0 13.5 12V10.25",
        "M8 2.5V9.75",
        "M4.75 6.5L8 9.75L11.25 6.5",
    ],
    "open-external": [
        "M6.75 3H4.25A2 2 0 0 0 2.25 5V11.75A2 2 0 0 0 4.25 13.75H11A2 2 0 0 0 13 11.75V9.25",
        "M7 9L13.75 2.25",
        "M9.25 2.25H13.75V6.75",
    ],
    "provider-update": [
        "M7 3.5H4.25A2 2 0 0 0 2.25 5.5V11.25A2 2 0 0 0 4.25 13.25H11.75A2 2 0 0 0 13.75 11.25V8.25",
        "M4.65 6.65L6.55 8.55L4.65 10.45",
        "M8.4 10.45H10.15",
        "M11.25 7.25V2",
        "M8.75 4.5L11.25 2L13.75 4.5",
    ],
    # Suco juice-cup update states (same cup body anchored at y=5..14 so transitions stay rock-steady)
    "juice-available": [
        "M3 5H4.5",
        "M11.5 5H13",
        "M3.75 5V11.8A2.2 2.2 0 0 0 5.95 14H10.05A2.2 2.2 0 0 0 12.25 11.8V5",
        "M8 1.85V8.5",
        "M5.75 6.25L8 8.5L10.25 6.25",
    ],
    "juice-cup": [
        "M3 5H13",
        "M3.75 5V11.8A2.2 2.2 0 0 0 5.95 14H10.05A2.2 2.2 0 0 0 12.25 11.8V5",
        "DOT 8 2.4 0.95",
    ],
    "juice-failed": [
        "M3 5H13",
        "M3.75 5V11.8A2.2 2.2 0 0 0 5.95 14H10.05A2.2 2.2 0 0 0 12.25 11.8V5",
        "M8 7.4V10.0",
        "DOT 8 12.0 0.82",
    ],
    "juice-ready": [
        "FILL M4.4 6.8H11.6V11.8A1.6 1.6 0 0 1 10.0 13.4H6.0A1.6 1.6 0 0 1 4.4 11.8Z",
        "M3 5H13",
        "M3.75 5V11.8A2.2 2.2 0 0 0 5.95 14H10.05A2.2 2.2 0 0 0 12.25 11.8V5",
        "M9 5L10.5 2H13",
    ],
    # 4. State & Measure (11)
    "check": ["M3 8.25L6.5 11.75L13 4.75"],
    "check-circle": ["CIRCLE 8 8 6", "M5.5 8.15L7.25 9.9L10.75 6.3"],
    "info": ["CIRCLE 8 8 6", "M8 7.5V11", "DOT 8 5.1 0.85"],
    "alert-circle": ["CIRCLE 8 8 6", "M8 5V8.5", "DOT 8 10.9 0.85"],
    "warning": [
        "M7.13 2.5A1 1 0 0 1 8.87 2.5L14.25 12.25A1 1 0 0 1 13.38 13.75H2.62A1 1 0 0 1 1.75 12.25Z",
        "M8 6.25V9.25",
        "DOT 8 11.5 0.85",
    ],
    "clock": ["CIRCLE 8 8 6", "M8 4.75V8L10.25 9.75"],
    "in-progress": ["CIRCLE 8 8 6", "FLAT M8 4.15A3.85 3.85 0 0 1 8 11.85Z"],
    "lock": [
        rrect(2.75, 7, 10.5, 7, 2),
        "M5.25 7V5A2.75 2.75 0 0 1 10.75 5V7",
        "M8 9.75V11.25",
    ],
    "shield": [
        "M8 2L2.75 4.1V8.1C2.75 11.35 5.1 13.15 8 14C10.9 13.15 13.25 11.35 13.25 8.1V4.1Z",
    ],
    "gauge": [
        f"M{GX16A:.2f} {GY16A:.2f}A6.25 6.25 0 1 1 {GX16B:.2f} {GY16B:.2f}",
        "M8 8.95L11 5.95",
        "DOT 8 8.95 0.95",
    ],
    "star": [star_path(8, 8.35, 6.25, 2.75)],
    "star-filled": ["SOLID " + star_path(8, 8.35, 6.25, 2.75)],
    "bolt": ["FILL M9.2 1.75L3.4 9.1H7.6L6.8 14.25L12.6 6.9H8.4Z"],
    "bolts": [
        "FILL M5.9 1.75L1.6 8.15H4.45L3.85 12.6L8.15 6.2H5.3Z",
        "FILL M12.15 3.4L7.85 9.8H10.7L10.1 14.25L14.4 7.85H11.55Z",
    ],
    # Citrus-slice skill mark (A-edition, 4/3 exact scale of the 12x12 master)
    "skill": [
        "FLAT M1.11 11.80Q0.64 7.12 3.85 2.77Q4.43 2.03 5.11 2.71L8.04 5.64Q8.67 6.27 8.04 6.89L2.51 12.43Q1.24 13.60 1.11 11.80Z",
        "FLAT M4.20 14.89Q8.88 15.36 13.23 12.15Q13.97 11.57 13.29 10.89L10.36 7.96Q9.73 7.33 9.11 7.96L3.57 13.49Q2.40 14.76 4.20 14.89Z",
        "FLAT M10.11 4.84C10.47 3.16 10.95 1.84 11.91 1.32A2.01 2.01 0 0 1 14.69 4.05C14.19 5.07 12.77 5.45 10.99 5.80Q9.91 5.97 10.11 4.84Z",
    ],
    # 5. System & Appearance (7)
    "gear": [gear_path(8, 8, 6.25, 4.75, 6), "CIRCLE 8 8 2.1"],
    "globe": [
        "CIRCLE 8 8 6",
        "M2 8H14",
        "M8 2C5.25 4.75 5.25 11.25 8 14",
        "M8 2C10.75 4.75 10.75 11.25 8 14",
    ],
    "keyboard": [
        rrect(1.5, 3.25, 13, 9.5, 2),
        "DOT 4.75 6.25 0.8",
        "DOT 8 6.25 0.8",
        "DOT 11.25 6.25 0.8",
        "M5 9.75H11",
    ],
    "laptop": [
        rrect(2.75, 2.75, 10.5, 7.75, 1.5),
        "M1.5 13H14.5",
    ],
    "palette": [
        "M8 2A6 6 0 1 0 8 14C9.1 14 9.5 13.15 9.1 12.3C8.75 11.55 9.1 10.5 10.1 10.5H11.5A2.5 2.5 0 0 0 14 8A6 6 0 0 0 8 2Z",
        "DOT 5.25 7.25 0.85",
        "DOT 7.5 4.9 0.85",
        "DOT 10.6 5.9 0.85",
    ],
    "sun": ["CIRCLE 8 8 2.6", *sun_rays(8, 8, 5.0, 6.35, 8)],
    "moon": ["M13.6 9.55A5.6 5.6 0 1 1 6.45 2.4A4.6 4.6 0 0 0 13.6 9.55Z"],
}

# 12pt optical master: drawn explicitly on the 12x12 grid so 1.25pt strokes stay airy and legible.
ICONS_12: dict[str, list[str]] = {
    # 1. Navigation & Structure
    "arrow-up": ["M6 10V2", "M2.75 5.25L6 2L9.25 5.25"],
    "arrow-down": ["M6 2V10", "M2.75 6.75L6 10L9.25 6.75"],
    "external-link": ["M3.25 8.75L8.75 3.25", "M4.5 3.25H8.75V7.5"],
    "back": ["M9.75 2.25V5A2.25 2.25 0 0 1 7.5 7.25H2.25", "M4.5 5L2.25 7.25L4.5 9.5"],
    "chevron-down": ["M2.75 4.35L6 7.65L9.25 4.35"],
    "chevron-left": ["M7.65 2.75L4.35 6L7.65 9.25"],
    "chevron-right": ["M4.35 2.75L7.65 6L4.35 9.25"],
    "close": ["M2.75 2.75L9.25 9.25", "M9.25 2.75L2.75 9.25"],
    "close-others": [
        "M5.5 2H2.75A1.5 1.5 0 0 0 1.25 3.5V8.5A1.5 1.5 0 0 0 2.75 10H9.25A1.5 1.5 0 0 0 10.75 8.5V6.75",
        "M1.25 4.75H5.5V2",
        "M7.75 1.75L10.65 4.65",
        "M10.65 1.75L7.75 4.65",
    ],
    "plus": ["M6 2V10", "M2 6H10"],
    "maximize": [
        "M7.5 1.75H10.25V4.5",
        "M10.25 1.75L7.35 4.65",
        "M4.5 10.25H1.75V7.5",
        "M1.75 10.25L4.65 7.35",
    ],
    "restore": [
        "M10.25 4.65H7.5V1.9",
        "M7.5 4.65L10.25 1.9",
        "M1.75 7.35H4.5V10.1",
        "M4.5 7.35L1.75 10.1",
    ],
    "sidebar": [rrect(1.25, 2, 9.5, 8, 1.5), "M4.5 2V10"],
    "right-panel": [rrect(1.25, 2, 9.5, 8, 1.5), "M7.5 2V10"],
    "sidebar-in": [
        "M1.25 3.5A1.5 1.5 0 0 1 2.75 2H9.25A1.5 1.5 0 0 1 10.75 3.5V8.5A1.5 1.5 0 0 1 9.25 10H2.75A1.5 1.5 0 0 1 1.25 8.5",
        "M5.65 2V10",
        "M2.6 4.7V7.3",
        "M1.3 6H3.9",
    ],
    "sidebar-out": [
        "M1.25 3.5A1.5 1.5 0 0 1 2.75 2H9.25A1.5 1.5 0 0 1 10.75 3.5V8.5A1.5 1.5 0 0 1 9.25 10H2.75A1.5 1.5 0 0 1 1.25 8.5",
        "M5.65 2V10",
        "M1.3 6H3.9",
    ],
    "more": ["DOT 2.5 6 0.85", "DOT 6 6 0.85", "DOT 9.5 6 0.85"],
    "cube": ["M6 1 10.5 3.5V8.5L6 11 1.5 8.5V3.5Z M1.5 3.5 6 6 10.5 3.5 M6 6V11"],
    "list": ["DOT 2.25 3 0.78", "DOT 2.25 6 0.78", "DOT 2.25 9 0.78", "M4.75 3H10", "M4.75 6H10", "M4.75 9H10"],
    "search": ["CIRCLE 5.25 5.25 3.35", "M7.7 7.7L10.25 10.25"],
    "refresh": [
        f"M10 6A4 4 0 1 1 {RX12:.2f} {RY12:.2f}",
        f"M{RX12:.2f} {RY12 - 1.9:.2f}V{RY12:.2f}H{RX12 - 1.9:.2f}",
    ],
    # 2. Conversation & Collaboration
    "chat": [
        "M2.75 1.75H9.25A1.5 1.5 0 0 1 10.75 3.25V7A1.5 1.5 0 0 1 9.25 8.5H6.25L4 10.5V8.5H2.75A1.5 1.5 0 0 1 1.25 7V3.25A1.5 1.5 0 0 1 2.75 1.75Z"
    ],
    "context-compact": ["M4.25 1 6 2.75 7.75 1M1.5 4.875h9M1.5 7.125h9M4.25 11 6 9.25 7.75 11"],
    "session-link": [
        "M1 4.35c0-1.9 1.66-3.2 3.85-3.2s3.85 1.3 3.85 3.2-1.66 3.2-3.85 3.2c-.43 0-.82-.04-1.22-.15L1.4 8.2l.63-1.68A2.93 2.93 0 0 1 1 4.35Z",
        "M10.24 5.15a2.68 2.68 0 0 1-.17 3.82l.59 1.83-2.13-.79a4.1 4.1 0 0 1-3.72-.79",
    ],
    "reply": [
        "M3.82 9.77A4.35 4.35 0 1 0 2.44 8.5L1.75 10.25Z",
        "DOT 4.25 6 0.6",
        "DOT 6 6 0.6",
        "DOT 7.75 6 0.6",
    ],
    # 12pt optical master: capsule robot head + antenna ball + vertical eyes + 3 clear top-right rays (ear nubs omitted)
    "delegate": [
        rrect(1.5, 5.25, 7.0, 5.0, 2.25),
        "M5 5.25V3.4",
        "DOT 5 2.75 0.95",
        "M3.85 7.25V8.25",
        "M6.15 7.25V8.25",
        "M7.43 2.42L7.66 1.34",
        "M8.96 3.24L9.73 2.47",
        "M9.78 4.77L10.86 4.54",
    ],
    # 12pt optical master: parent node deriving a child sub-agent node
    "subagent": [
        "CIRCLE 3.75 3.5 2",
        "M3.75 5.5V7.25A1.5 1.5 0 0 0 5.25 8.75H6.85",
        "CIRCLE 8.75 8.75 1.75",
        "DOT 8.75 8.75 0.55",
    ],
    "bring-back": [
        "M10 9.5A4.25 4.25 0 0 0 5.75 5.25H2",
        "M4.6 2.65L2 5.25L4.6 7.85",
    ],
    "steer": ["M2.25 2.25V5A2.25 2.25 0 0 0 4.5 7.25H9.75", "M7.5 5L9.75 7.25L7.5 9.5"],
    "sub-thread": [
        "M1.75 2.75H10",
        "M3 2.75C4.65 2.75 4.65 7.75 6.3 7.75H10.25",
        "M8.5 6L10.25 7.75L8.5 9.5",
    ],
    "branch": [
        "DOT 3.5 2.75 1.1",
        "DOT 3.5 9.25 1.1",
        "DOT 8.75 4 1.1",
        "M3.5 3.5V8.5",
        "M8.75 4.75V5A1.75 1.75 0 0 1 7 6.75H5.25A1.75 1.75 0 0 0 3.5 8.5",
    ],
    "send": ["M6 9.75V2.25", "M2.75 5.5L6 2.25L9.25 5.5"],
    "stop": ["SOLID " + rrect(3.25, 3.25, 5.5, 5.5, 1.1)],
    "at": [
        "CIRCLE 6 6 1.75",
        "M7.75 6V6.85A1.4 1.4 0 0 0 10.5 6.85V6A4.5 4.5 0 1 0 8.5 9.75",
    ],
    "attach": [
        "M10 5.65L5.7 9.95A2.5 2.5 0 0 1 2.15 6.4L6.65 1.9A1.65 1.65 0 0 1 9 4.25L4.85 8.4"
    ],
    "pin": [
        "M9 3L9.83 3.82Q10.78 4.78 9.79 5.61C9.16 6.11 8.55 6.1 7.89 6.75C7.07 7.57 7.96 9.17 7.22 9.91Q6.65 10.48 5.96 9.78L4.09 7.91L2.22 6.04Q1.52 5.35 2.09 4.78C2.83 4.04 4.43 4.93 5.25 4.11C5.9 3.45 5.89 2.84 6.39 2.21Q7.22 1.22 8.18 2.17L9 3Z",
        "M4.09 7.91L1.61 10.39",
    ],
    "pin-off": [
        "M5.94 2.89L6.39 2.21Q7.22 1.22 8.18 2.17L9 3L9.83 3.82Q10.78 4.78 9.79 5.61L9.11 6.06",
        "M1.97 4.99Q1.7 5.52 2.22 6.04L4.09 7.91L5.96 9.78Q6.48 10.3 7.01 10.03",
        "M4.09 7.91L1.61 10.39",
        "M1.75 1.75L10.25 10.25",
    ],
    "bell": [
        "M3 7.9V5A3 3 0 0 1 9 5V7.9L10.25 9.15H1.75Z",
        "M4.85 10.4A1.3 1.3 0 0 0 7.15 10.4",
    ],
    # 3. Objects & Tools
    "archive": [
        rrect(1.25, 1.75, 9.5, 2.5, 0.8),
        "M2.25 4.25V9A1.25 1.25 0 0 0 3.5 10.25H8.5A1.25 1.25 0 0 0 9.75 9V4.25",
        "M4.75 6.75H7.25",
    ],
    "stash-tray": [
        "M2.5 6.5V2.25A1 1 0 0 1 3.5 1.25H8.5A1 1 0 0 1 9.5 2.25V6.5",
        "M4.35 3.35H7.65",
        "M4.35 5.15H6.45",
        "M1 7H3.95L4.65 8.25H7.35L8.05 7H11V9.6A1.15 1.15 0 0 1 9.85 10.75H2.15A1.15 1.15 0 0 1 1 9.6Z",
    ],
    "copy": [
        "M7.75 3.25V2.75A1.25 1.25 0 0 0 6.5 1.5H2.75A1.25 1.25 0 0 0 1.5 2.75V6.5A1.25 1.25 0 0 0 2.75 7.75H3.25",
        rrect(4.25, 4.25, 6.25, 6.25, 1.25),
    ],
    "diff": [
        rrect(1.25, 1.25, 9.5, 9.5, 1.5),
        "M6 3.25V6.25",
        "M4.5 4.75H7.5",
        "M4.5 8.35H7.5",
    ],
    "edit": [
        "M5 2.75H3.25A1.5 1.5 0 0 0 1.75 4.25V8.75A1.5 1.5 0 0 0 3.25 10.25H7.75A1.5 1.5 0 0 0 9.25 8.75V7",
        "M8.7 1.7A1.13 1.13 0 0 1 10.3 3.3L6.2 7.4L4.25 7.75L4.6 5.8Z",
    ],
    "file": [
        "M7 1.25H3A1.25 1.25 0 0 0 1.75 2.5V9.5A1.25 1.25 0 0 0 3 10.75H9A1.25 1.25 0 0 0 10.25 9.5V4.5Z",
        "M7 1.25V4.5H10.25",
    ],
    "file-code": [
        "M4 3.25L1.5 6L4 8.75",
        "M8 3.25L10.5 6L8 8.75",
        "M7 2.25L5 9.75",
    ],
    "file-json": [
        "M4.5 1.75H4.15Q2.9 1.75 2.9 3.1V4.5Q2.9 6 1.45 6Q2.9 6 2.9 7.5V8.9Q2.9 10.25 4.15 10.25H4.5",
        "M7.5 1.75H7.85Q9.1 1.75 9.1 3.1V4.5Q9.1 6 10.55 6Q9.1 6 9.1 7.5V8.9Q9.1 10.25 7.85 10.25H7.5",
    ],
    "file-config": [
        "M1.75 3.75H3.1",
        "CIRCLE 4.5 3.75 1.4",
        "M5.9 3.75H10.25",
        "M1.75 8.25H6.1",
        "CIRCLE 7.5 8.25 1.4",
        "M8.9 8.25H10.25",
    ],
    "file-data": [
        "M2.25 3.25A3.75 1.45 0 1 0 9.75 3.25A3.75 1.45 0 1 0 2.25 3.25Z",
        "M2.25 3.25V8.75A3.75 1.45 0 0 0 9.75 8.75V3.25",
        "M2.25 6A3.75 1.45 0 0 0 9.75 6",
    ],
    "file-media": [
        rrect(1.25, 2, 9.5, 8, 1.5),
        "DOT 4.25 4.5 0.8",
        "M2 8.75L5 5.75L7 7.75L8.25 6.5L10.25 8.5",
    ],
    "file-text": [
        rrect(2, 1.25, 8, 9.5, 1.35),
        "M4 4.75H8",
        "M4 7.25H6.75",
    ],
    "finder": [
        "M4.25 9.75H2.75A1.5 1.5 0 0 1 1.25 8.25V3.4A1.5 1.5 0 0 1 2.75 1.9H4.75L5.85 3.25H9A1.5 1.5 0 0 1 10.5 4.75V5",
        "CIRCLE 7.75 7.75 1.85",
        "M9.05 9.05L10.85 10.85",
    ],
    "folder": [
        "M1.25 3.4A1.5 1.5 0 0 1 2.75 1.9H4.75L5.85 3.25H9.25A1.5 1.5 0 0 1 10.75 4.75V8.6A1.5 1.5 0 0 1 9.25 10.1H2.75A1.5 1.5 0 0 1 1.25 8.6Z"
    ],
    "folder-open": [
        "M1.2 8.8V3.2Q1.2 2 2.4 2H4.6L5.9 3.3H8.65Q9.75 3.3 9.75 4.35V5.35 M1.25 8.65L2.4 6.05Q2.7 5.35 3.5 5.35H10Q11.25 5.35 10.75 6.5L9.6 9.25Q9.25 10.1 8.25 10.1H2.35Q.8 10.1 1.25 8.65Z",
    ],
    "eye": [
        "M1 6S2.75 2.45 6 2.45 11 6 11 6 9.25 9.55 6 9.55 1 6 1 6Z",
        "CIRCLE 6 6 1.6",
    ],
    # 12pt optical master: same almond silhouette with NW->SE 45-degree slash and optical breaks (pupil omitted)
    "eye-off": [
        "M5.09 2.55C5.38 2.48 5.68 2.45 6 2.45C9.25 2.45 11 6 11 6C11 6 10.66 6.69 10 7.46",
        "M6.91 9.45C6.62 9.52 6.32 9.55 6 9.55C2.75 9.55 1 6 1 6C1 6 1.34 5.31 2 4.54",
        "M1.75 1.75L10.25 10.25",
    ],
    "folder-plus": [
        "M1.25 3.4A1.5 1.5 0 0 1 2.75 1.9H4.75L5.85 3.25H9.25A1.5 1.5 0 0 1 10.75 4.75V8.6A1.5 1.5 0 0 1 9.25 10.1H2.75A1.5 1.5 0 0 1 1.25 8.6Z",
        "M6 5.4V8",
        "M4.7 6.7H7.3",
    ],
    "folder-write": [
        "M4.25 10.1H2.75A1.5 1.5 0 0 1 1.25 8.6V3.25A1.5 1.5 0 0 1 2.75 1.75H4.75L5.85 3.1H9.25A1.5 1.5 0 0 1 10.75 4.6",
        "M8.95 6.1A1.06 1.06 0 0 1 10.45 7.6L8.2 9.85L6.3 10.25L6.7 8.35Z",
    ],
    "pencil": [
        "M8 2A1.42 1.42 0 0 1 10 4L4.6 9.4L1.6 10.4L2.6 7.4Z",
    ],
    "rules": [
        "M7 1.25H3A1.25 1.25 0 0 0 1.75 2.5V9.5A1.25 1.25 0 0 0 3 10.75H9A1.25 1.25 0 0 0 10.25 9.5V4.5Z",
        "M7 1.25V4.5H10.25",
    ],
    "terminal": ["M2 3L5 6L2 9", "M6.25 9H10"],
    "tool": [
        "M10.25 3.7A2.65 2.65 0 0 1 6.55 6.1L3.35 9.3A1 1 0 0 1 1.95 7.9L5.15 4.7A2.65 2.65 0 0 1 8.3 1.75L7.1 2.95L9.05 4.9Z"
    ],
    "trash": [
        "M2 3.25H10",
        "M4.35 3.25V2.25A0.75 0.75 0 0 1 5.1 1.5H6.9A0.75 0.75 0 0 1 7.65 2.25V3.25",
        "M2.9 3.25L3.5 9.35A1.2 1.2 0 0 0 4.7 10.5H7.3A1.2 1.2 0 0 0 8.5 9.35L9.1 3.25",
    ],
    "undo": [
        f"M2 6A4 4 0 1 0 {UX12:.2f} {UY12:.2f}",
        f"M{UX12:.2f} {UY12 - 1.9:.2f}V{UY12:.2f}H{UX12 + 1.9:.2f}",
    ],
    "update": [
        "M1.9 7.75V9A1.25 1.25 0 0 0 3.15 10.25H8.85A1.25 1.25 0 0 0 10.1 9V7.75",
        "M6 1.85V7.25",
        "M3.6 4.85L6 7.25L8.4 4.85",
    ],
    "open-external": [
        "M4.75 2.25H3.25A1.5 1.5 0 0 0 1.75 3.75V8.75A1.5 1.5 0 0 0 3.25 10.25H8.25A1.5 1.5 0 0 0 9.75 8.75V7.25",
        "M5.25 6.75L10.25 1.75",
        "M7 1.75H10.25V5",
    ],
    "provider-update": [
        "M5.25 2.75H3.25A1.5 1.5 0 0 0 1.75 4.25V8.5A1.5 1.5 0 0 0 3.25 10H8.75A1.5 1.5 0 0 0 10.25 8.5V6.25",
        "M3.5 5L4.95 6.45L3.5 7.9",
        "M6.3 7.9H7.65",
        "M8.5 5.45V1.5",
        "M6.65 3.35L8.5 1.5L10.35 3.35",
    ],
    "juice-available": [
        "M2.25 3.75H3.35",
        "M8.65 3.75H9.75",
        "M2.8 3.75V8.85A1.65 1.65 0 0 0 4.45 10.5H7.55A1.65 1.65 0 0 0 9.2 8.85V3.75",
        "M6 1.4V6.4",
        "M4.3 4.7L6 6.4L7.7 4.7",
    ],
    "juice-cup": [
        "M2.25 3.75H9.75",
        "M2.8 3.75V8.85A1.65 1.65 0 0 0 4.45 10.5H7.55A1.65 1.65 0 0 0 9.2 8.85V3.75",
        "DOT 6 1.8 0.78",
    ],
    "juice-failed": [
        "M2.25 3.75H9.75",
        "M2.8 3.75V8.85A1.65 1.65 0 0 0 4.45 10.5H7.55A1.65 1.65 0 0 0 9.2 8.85V3.75",
        "M6 5.55V7.5",
        "DOT 6 9.0 0.7",
    ],
    "juice-ready": [
        "FILL M3.3 5.1H8.7V8.85A1.2 1.2 0 0 1 7.5 10.05H4.5A1.2 1.2 0 0 1 3.3 8.85Z",
        "M2.25 3.75H9.75",
        "M2.8 3.75V8.85A1.65 1.65 0 0 0 4.45 10.5H7.55A1.65 1.65 0 0 0 9.2 8.85V3.75",
        "M6.75 3.75L7.9 1.5H9.75",
    ],
    # 4. State & Measure
    "check": ["M2.25 6.2L4.85 8.8L9.75 3.5"],
    "check-circle": ["CIRCLE 6 6 4.6", "M4.1 6.15L5.4 7.45L8.05 4.7"],
    "info": ["CIRCLE 6 6 4.6", "M6 5.85V8.35", "DOT 6 3.85 0.78"],
    "alert-circle": ["CIRCLE 6 6 4.6", "M6 3.65V6.15", "DOT 6 8.15 0.78"],
    "warning": [
        "M5.25 1.9A0.85 0.85 0 0 1 6.75 1.9L10.7 9.15A0.85 0.85 0 0 1 9.95 10.4H2.05A0.85 0.85 0 0 1 1.3 9.15Z",
        "M6 4.65V6.75",
        "DOT 6 8.55 0.72",
    ],
    "clock": ["CIRCLE 6 6 4.6", "M6 3.5V6L7.75 7.25"],
    "in-progress": ["CIRCLE 6 6 4.6", "FLAT M6 3.15A2.85 2.85 0 0 1 6 8.85Z"],
    "lock": [
        rrect(2, 5.25, 8, 5.25, 1.5),
        "M3.9 5.25V3.75A2.1 2.1 0 0 1 8.1 3.75V5.25",
    ],
    "shield": [
        "M6 1.5L2 3.1V6.1C2 8.6 3.8 10 6 10.65C8.2 10 10 8.6 10 6.1V3.1Z",
    ],
    "gauge": [
        f"M{GX12A:.2f} {GY12A:.2f}A4.75 4.75 0 1 1 {GX12B:.2f} {GY12B:.2f}",
        "M6 6.7L8.3 4.4",
        "DOT 6 6.7 0.82",
    ],
    "star": [star_path(6, 6.25, 4.75, 2.1)],
    "star-filled": ["SOLID " + star_path(6, 6.25, 4.75, 2.1)],
    "bolt": ["FILL M6.9 1.25L2.4 6.85H5.7L5.1 10.75L9.6 5.15H6.3Z"],
    "bolts": [
        "FILL M4.45 1.15L1.15 6.2H3.4L2.9 9.6L6.2 4.55H3.95Z",
        "FILL M9.1 2.4L5.8 7.45H8.05L7.55 10.85L10.85 5.8H8.6Z",
    ],
    # Citrus-slice skill mark (A-edition, verbatim 12x12 master paths)
    "skill": [
        "FLAT M.83 8.85Q.48 5.34 2.89 2.08Q3.32 1.52 3.83 2.03L6.03 4.23Q6.5 4.7 6.03 5.17L1.88 9.32Q.93 10.2 .83 8.85Z",
        "FLAT M3.15 11.17Q6.66 11.52 9.92 9.11Q10.48 8.68 9.97 8.17L7.77 5.97Q7.3 5.5 6.83 5.97L2.68 10.12Q1.8 11.07 3.15 11.17Z",
        "FLAT M7.58 3.63C7.85 2.37 8.21 1.38 8.93.99A1.51 1.51 0 0 1 11.02 3.04C10.64 3.8 9.58 4.09 8.24 4.35Q7.43 4.48 7.58 3.63Z",
    ],
    # 5. System & Appearance
    "gear": [gear_path(6, 6, 4.75, 3.6, 6), "CIRCLE 6 6 1.4"],
    "globe": [
        "CIRCLE 6 6 4.6",
        "M1.4 6H10.6",
        "M6 1.4C4.4 3.5 4.4 8.5 6 10.6",
        "M6 1.4C7.6 3.5 7.6 8.5 6 10.6",
    ],
    "keyboard": [
        rrect(1.25, 2.5, 9.5, 7, 1.5),
        "DOT 4.25 4.75 0.72",
        "DOT 7.75 4.75 0.72",
        "M3.75 7.25H8.25",
    ],
    "laptop": [
        rrect(2.25, 2, 7.5, 5.75, 1.1),
        "M1.25 9.85H10.75",
    ],
    "palette": [
        "M6 1.4A4.6 4.6 0 1 0 6 10.6C6.85 10.6 7.15 10 6.85 9.35C6.6 8.8 6.85 8 7.6 8H8.65A1.95 1.95 0 0 0 10.6 6.05A4.6 4.6 0 0 0 6 1.4Z",
        "DOT 4 5.45 0.75",
        "DOT 6.55 3.9 0.75",
    ],
    "sun": ["CIRCLE 6 6 1.85", *sun_rays(6, 6, 3.85, 4.75, 8)],
    "moon": ["M10.2 7.15A4.25 4.25 0 1 1 4.85 1.8A3.5 3.5 0 0 0 10.2 7.15Z"],
}


# Downloads and application updates share the tray-and-arrow masters.
ICONS_16["download"] = ICONS_16["update"]
ICONS_12["download"] = ICONS_12["update"]

# Dedicated 14pt optical masters (used when rendered at 14pt inside a 16pt alignment slot).
ICONS_14: dict[str, list[str]] = {
    "stash-tray": [
        "M2.75 7.6V2.5c0-.7.45-1.15 1.15-1.15h6.2c.7 0 1.15.45 1.15 1.15v5.1M5 3.75h4M5 5.9h2.5",
        "M1 8.2h3.55l.8 1.45h3.3l.8-1.45H13v3.15c0 .7-.6 1.3-1.3 1.3H2.3c-.7 0-1.3-.6-1.3-1.3z",
    ],
}


def render_svg(size: int, parts: list[str], stroke_width: float) -> str:
    w_str = f"{stroke_width:g}"
    light_w = f"{min(0.55, stroke_width * 0.45):g}"
    attrs = f'stroke="#000" stroke-width="{w_str}" stroke-linecap="round" stroke-linejoin="round"'
    fill_attrs = f'fill="#000" stroke="#000" stroke-width="{light_w}" stroke-linecap="round" stroke-linejoin="round"'
    solid_attrs = f'fill="#000" {attrs}'
    default_dot_r = max(0.85 if size == 16 else 0.76, stroke_width * 0.65)
    body: list[str] = []
    for part in parts:
        if part.startswith("CIRCLE "):
            _, cx, cy, r = part.split()
            body.append(f'<circle cx="{cx}" cy="{cy}" r="{r}" {attrs}/>')
        elif part.startswith("DOT "):
            bits = part.split()
            cx, cy = bits[1], bits[2]
            r = float(bits[3]) if len(bits) > 3 else default_dot_r
            body.append(f'<circle cx="{cx}" cy="{cy}" r="{r:g}" fill="#000"/>')
        elif part.startswith("SOLID "):
            body.append(f'<path d="{part[6:]}" {solid_attrs}/>')
        elif part.startswith("FILL "):
            body.append(f'<path d="{part[5:]}" {fill_attrs}/>')
        elif part.startswith("FLAT "):
            body.append(f'<path d="{part[5:]}" fill="#000"/>')
        else:
            body.append(f'<path d="{part}" {attrs}/>')
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{size}" height="{size}" '
        f'viewBox="0 0 {size} {size}" fill="none">{"".join(body)}</svg>\n'
    )


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate Suco dual-master UI icons.")
    parser.add_argument("--stroke", type=float, default=1.25, help="Stroke width in pt (default: 1.25)")
    parser.add_argument(
        "--out",
        type=Path,
        default=Path(__file__).resolve().parent.parent / "apps/client/assets/icons/ui",
        help="Output directory (will write <out>/12/*.svg and <out>/16/*.svg)",
    )
    args = parser.parse_args()
    if not math.isfinite(args.stroke) or args.stroke <= 0:
        parser.error("--stroke must be a finite positive number")

    keys16 = set(ICONS_16.keys())
    keys12 = set(ICONS_12.keys())
    if keys16 != keys12:
        raise SystemExit(f"Master mismatch: only16={keys16 - keys12}, only12={keys12 - keys16}")

    for size, table in ((12, ICONS_12), (14, ICONS_14), (16, ICONS_16)):
        out_dir = args.out / str(size)
        out_dir.mkdir(parents=True, exist_ok=True)
        for name, parts in sorted(table.items()):
            (out_dir / f"{name}.svg").write_text(render_svg(size, parts, args.stroke), encoding="utf-8")

    print(
        f"Generated {len(ICONS_16)} dual-master icons (12pt & 16pt) + {len(ICONS_14)} 14pt master(s) "
        f"(stroke={args.stroke:g}pt) -> {args.out}"
    )


if __name__ == "__main__":
    main()
