// Only trusted code is served on this origin. No forms, annotations, links or PDF JavaScript.
const proof = document.querySelector("meta[name=proof]").content;
const postNative = window.nsh.postMessage.bind(window.nsh);
const send = (type, fields = {}) => postNative(JSON.stringify({ proof, type, ...fields }));
const main = document.querySelector("main");
const canvas = document.querySelector("canvas");
const text = document.querySelector(".textLayer");
let page = 1,
  zoom = 100,
  busy = false,
  failed = false,
  pdf,
  library;
// Register before PDF.js loads so language changes during initial rendering apply immediately without reloading.
window.addEventListener("message", (event) => {
  if (typeof event.data !== "string") return;
  let data;
  try {
    data = JSON.parse(event.data);
  } catch {
    return;
  }
  if (data?.proof !== proof) return;
  if (data.lang === "zh-CN" || data.lang === "en") {
    document.documentElement.lang = data.lang;
    if (data.page === undefined && data.zoom === undefined) return;
  }
  if (
    busy ||
    !pdf ||
    !Number.isInteger(data.page) ||
    data.page < 1 ||
    data.page > pdf.numPages ||
    !Number.isInteger(data.zoom) ||
    data.zoom < 25 ||
    data.zoom > 400
  )
    return;
  page = data.page;
  zoom = data.zoom;
  draw().catch(failure);
});
const failure = (error) => {
  if (failed) return;
  failed = true;
  main.hidden = true;
  send("failed", { forbidden: error?.status === 403, message: String(error?.message || error).slice(0, 512) });
};
async function draw() {
  if (busy || failed) return;
  busy = true;
  send("loading");
  main.hidden = true;
  text.replaceChildren();
  const current = await pdf.getPage(page);
  const natural = current.getViewport({ scale: 1 });
  const scale = (Math.min(4, Math.max(1, document.documentElement.clientWidth - 24) / natural.width) * zoom) / 100;
  const viewport = current.getViewport({ scale });
  const { width, height } = viewport;
  if (!Number.isFinite(width + height) || Math.min(width, height) <= 0) throw Error("Invalid PDF page size");
  const ratio = Math.min(devicePixelRatio, 8192 / Math.max(width, height), Math.sqrt(12000000 / (width * height)));
  canvas.width = Math.max(1, Math.floor(width * ratio));
  canvas.height = Math.max(1, Math.floor(height * ratio));
  main.style.width = width + "px";
  main.style.height = height + "px";
  main.style.setProperty("--total-scale-factor", String(scale * current.userUnit));
  const layer = new library.TextLayer({ textContentSource: current.streamTextContent(), container: text, viewport });
  await current.render({ canvas, viewport, transform: [ratio, 0, 0, ratio, 0, 0] }).promise;
  // PDF.js may resolve an asynchronously decoded image as null even with
  // stopAtErrors. CanvasGraphics skips it, which can erase an entire scan.
  for (const objects of [current.objs, current.commonObjs]) {
    for (const [id, data] of objects) {
      if (data === null) throw Error("PDF image decoding failed: " + id);
    }
  }
  await layer.render();
  current.cleanup();
  if (failed) return;
  main.hidden = false;
  scrollTo(0, 0);
  busy = false;
  send("ready", { page, total: pdf.numPages, zoom });
}
try {
  library = await import("./pdf.mjs");
  const worker = new Worker(new URL("./pdf.worker.mjs", location.href), { type: "module" });
  // In 5.4.624 the operator stream may mark the last chunk complete before
  // rejecting the render promise. Watch StreamKind.ERROR at the port too.
  worker.addEventListener("message", ({ data }) => {
    if (data?.stream === 5) failure(data.reason);
  });
  worker.addEventListener("error", (event) => failure(event.message));
  library.GlobalWorkerOptions.workerPort = worker;
  const loading = library.getDocument({
    url: new URL("./content", location.href).href,
    httpHeaders: { Authorization: "Bearer " + proof },
    isEvalSupported: false,
    stopAtErrors: true,
    cMapUrl: new URL("./cmaps/", location.href).href,
    cMapPacked: true,
    useWorkerFetch: true,
    wasmUrl: new URL("./", location.href).href,
    useWasm: false,
    disableAutoFetch: true,
    disableStream: true,
    rangeChunkSize: 262144,
    maxImageSize: 32000000,
  });
  pdf = await loading.promise;
  if (!pdf.numPages) send("empty");
  else await draw();
} catch (error) {
  failure(error);
}
let resize,
  lastWidth = innerWidth;
window.addEventListener("resize", () => {
  if (innerWidth === lastWidth) return;
  lastWidth = innerWidth;
  clearTimeout(resize);
  resize = setTimeout(() => {
    if (pdf && !busy) draw().catch(failure);
  }, 150);
});
window.addEventListener("scroll", () => send("clear"), { passive: true });
document.addEventListener("selectionchange", () => send("clear"));
function selected() {
  const selection = getSelection();
  if (
    busy ||
    !selection?.rangeCount ||
    selection.isCollapsed ||
    !text.contains(selection.anchorNode) ||
    !text.contains(selection.focusNode)
  )
    return;
  const value = selection.toString().trim();
  if (value.length > 8000) return send("oversized", { page });
  if (!value) return;
  const rect = Array.from(selection.getRangeAt(0).getClientRects())
    .toReversed()
    .find((r) => r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth);
  if (rect)
    send("selection", {
      page,
      text: value,
      x: Math.max(0, rect.left),
      y: Math.max(0, rect.top),
      width: Math.min(rect.width, innerWidth),
      height: Math.min(rect.height, innerHeight),
    });
}
document.addEventListener("mouseup", () => setTimeout(selected, 0));
document.addEventListener("keyup", () => setTimeout(selected, 0));
