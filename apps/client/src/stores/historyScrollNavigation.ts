// A drag and its retries share the reader's explicit seek. The list can be ready
// with the previous window while a seek is still loading, or mount after it ends.
import { isOrdinalOutsideWindow } from "./historyAnchor.ts";
import { type HistoryScrollMetrics, historyScrollTarget } from "./historyScrollbar.ts";
import type { HistoryReaderCore, WindowReaderLoad } from "./historyWindow.ts";

interface Navigation {
  reader: Pick<HistoryReaderCore, "seek" | "cancelSeek">;
  load(): WindowReaderLoad | undefined;
  active(): boolean;
  ready(): boolean;
  begin(): void;
  finish(): void;
  land(ordinal: number, atStart: boolean): void;
  jumpToEnd(): void;
  pending(metrics: HistoryScrollMetrics | null): void;
  nextFrame(run: () => void): () => void;
  interval: number;
}

interface Target {
  ordinal: number;
  atStart: boolean;
}

export function createHistoryScrollNavigation(view: Navigation) {
  let grip: { metrics: HistoryScrollMetrics; total: number; progress: number | null; released: boolean } | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancelFrame: (() => void) | undefined;
  let seeking: Target | null = null;
  let failed: { target: Target; load: Extract<WindowReaderLoad, { status: "failed" }> } | null = null;
  let waiting: Target | null = null;
  let owning = false;

  function finish() {
    clearTimeout(timer);
    timer = undefined;
    cancelFrame?.();
    cancelFrame = undefined;
    grip = null;
    waiting = null;
    if (owning) {
      owning = false;
      view.pending(null);
      view.finish();
    }
  }

  function cancel() {
    const cancelReader = seeking !== null || (failed !== null && view.load() === failed.load);
    seeking = null;
    failed = null;
    finish();
    if (cancelReader) view.reader.cancelSeek();
  }

  function begin() {
    // Taking the viewport synchronously cancels the previous owner, including us.
    view.begin();
    owning = true;
  }

  function ready() {
    const target = waiting;
    if (!target || cancelFrame || !view.ready()) return;
    cancelFrame = view.nextFrame(() => {
      cancelFrame = undefined;
      if (waiting !== target || !view.ready()) return;
      const load = view.load();
      if (!view.active() || load?.status !== "ready" || isOrdinalOutsideWindow(load.state, target.ordinal)) {
        finish();
        return;
      }
      waiting = null;
      view.land(target.ordinal, target.atStart);
      cancelFrame = view.nextFrame(finish);
    });
  }

  async function seek(target: Target, retry: boolean) {
    seeking = target;
    await view.reader.seek(target.ordinal);
    if (seeking !== target) return;
    seeking = null;
    const load = view.load();
    if (!view.active() || load?.status !== "ready" || isOrdinalOutsideWindow(load.state, target.ordinal)) {
      if (view.active() && load?.status === "failed" && !load.forbidden) failed = { target, load };
      finish();
      return;
    }
    if (retry) {
      // Either the list or the response may arrive first. Only the completed
      // request can arm a landing, and only the mounted list can consume it.
      waiting = target;
      ready();
    } else {
      // The pointer may have moved while the page was loading.
      land();
    }
  }

  function land() {
    timer = undefined;
    const current = grip;
    if (!current || current.progress === null || !view.active()) {
      cancel();
      return;
    }
    if (current.released && current.progress >= 1) {
      cancel();
      view.jumpToEnd();
      return;
    }
    const ordinal = historyScrollTarget(current.progress, current.total);
    if (seeking) {
      if (!current.released || seeking.ordinal === ordinal) return;
      seeking = null;
      view.reader.cancelSeek();
    }
    const load = view.load();
    if (load?.status !== "ready") {
      finish();
      return;
    }
    if (isOrdinalOutsideWindow(load.state, ordinal)) {
      void seek({ ordinal, atStart: current.progress <= 0 }, false);
      return;
    }
    view.land(ordinal, current.progress <= 0);
    if (current.released) cancelFrame = view.nextFrame(finish);
  }

  function update(progress: number, final: boolean) {
    const current = grip;
    if (!current || current.released) return;
    if (current.progress === null) {
      // A click without movement must not recenter the thumb or release auto-follow.
      if (progress === current.metrics.progress) {
        if (final) cancel();
        return;
      }
      begin();
      grip = current;
    }
    current.progress = progress;
    current.released = final;
    view.pending({ ...current.metrics, progress });
    if (final) {
      clearTimeout(timer);
      land();
    } else if (!seeking && timer === undefined) {
      timer = setTimeout(land, view.interval);
    }
  }

  return {
    start(metrics: HistoryScrollMetrics, total: number) {
      cancel();
      grip = { metrics, total, progress: null, released: false };
    },
    move: (progress: number) => update(progress, false),
    release: (progress: number) => update(progress, true),
    cancel,
    cancelDrag() {
      // A failed seek tears down the scrollbar even if the pointer is still down.
      if (view.load()?.status !== "failed") cancel();
    },
    retry() {
      if (!failed || !view.active() || view.load() !== failed.load) return false;
      const { target } = failed;
      failed = null;
      begin();
      void seek({ ...target }, true);
      return true;
    },
    ready,
  };
}
