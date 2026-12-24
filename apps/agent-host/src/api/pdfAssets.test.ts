import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { test } from "node:test";
import { statSync } from "node:fs";
import { normalizePdfViewerLang, pdfAsset, pdfFiles, pdfPath } from "./pdfAssets.ts";

test("source, bundled Host and relocated macOS application use the same minimal PDF asset set", () => {
  for (const name of pdfFiles().keys()) {
    assert.ok(statSync(pdfPath(name)).isFile());
    assert.equal(pdfPath(name, new URL("./pdfAssets.ts?no-cache=test", import.meta.url).href).href, pdfPath(name).href);
    for (const dir of [
      "file:///build/dist/",
      "file:///Applications/Suco%20Verify.app/Contents/Resources/nsh/assets/.nsh/host/",
    ]) {
      assert.equal(pdfPath(name, dir + "host.mjs").href, dir + "pdf/" + name);
      assert.equal(pdfPath(name, dir + "daemon.mjs").href, dir + "pdf/" + name);
    }
  }
});

test("PDF assets include packed Chinese character maps and the JS JPEG 2000 decoder with licenses", () => {
  for (const name of [
    "cmaps/GBK-EUC-H.bcmap",
    "cmaps/Adobe-GB1-UCS2.bcmap",
    "cmaps/LICENSE",
    "openjpeg_nowasm_fallback.js",
    "LICENSE_OPENJPEG",
    "LICENSE_PDFJS_OPENJPEG",
  ]) {
    assert.ok(pdfFiles().has(name), name);
  }
});

test("PDF viewer HTML injects allowlisted lang attribute and falls back to en", () => {
  assert.equal(normalizePdfViewerLang("zh-CN"), "zh-CN");
  assert.equal(normalizePdfViewerLang("en"), "en");
  assert.equal(normalizePdfViewerLang("fr"), "en");
  assert.equal(normalizePdfViewerLang('"><script>alert(1)</script>'), "en");
  assert.equal(normalizePdfViewerLang(null), "en");

  const zhHtml = pdfAsset("viewer.html", "nonce-zh", "zh-CN")!.bytes.toString();
  assert.ok(zhHtml.includes('<html lang="zh-CN">'));
  assert.ok(zhHtml.includes('content="nonce-zh"'));

  const enHtml = pdfAsset("viewer.html", "nonce-en", "en")!.bytes.toString();
  assert.ok(enHtml.includes('<html lang="en">'));
  assert.ok(enHtml.includes('content="nonce-en"'));

  // Regression: viewer.mjs must register its message listener before awaiting pdf.mjs so lang updates during load are not dropped.
  const viewerJs = pdfAsset("viewer.mjs", "nonce-en", "en")!.bytes.toString();
  const listenerIdx = viewerJs.indexOf('window.addEventListener("message"');
  const importIdx = viewerJs.indexOf('await import("./pdf.mjs")');
  assert.ok(listenerIdx > 0 && importIdx > 0 && listenerIdx < importIdx);
});

// Exercise the pinned parser's worker protocol without a browser, renderer or UI.
function samplePdf(content: string) {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 500 500] /Resources << /Font << /F1 5 0 R >> /XObject << /X0 7 0 R >> >> /Contents 4 0 R >>",
    "<< /Length " + content.length + " >>\nstream\n" + content + "\nendstream",
    "<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /GBK-EUC-H /DescendantFonts [6 0 R] >>",
    "<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /FontDescriptor << /Type /FontDescriptor /FontName /STSong-Light /Flags 6 /FontBBox [0 -200 1000 900] /ItalicAngle 0 /Ascent 900 /Descent -200 /CapHeight 700 /StemV 80 >> /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 2 >> >>",
    "<< /Type /XObject /Subtype /Image /Width 8000 /Height 5000 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length 1 >>\nstream\nx\nendstream",
  ];
  let pdf = "%PDF-1.6\n";
  let xref = "xref\n0 " + (objects.length + 1) + "\n0000000000 65535 f \n";
  for (const [index, body] of objects.entries()) {
    xref += String(pdf.length).padStart(10, "0") + " 00000 n \n";
    pdf += index + 1 + " 0 obj\n" + body + "\nendobj\n";
  }
  return new TextEncoder().encode(
    pdf + xref + "trailer\n<< /Size " + (objects.length + 1) + " /Root 1 0 R >>\nstartxref\n" + pdf.length + "\n%%EOF",
  );
}

test("offline PDF worker extracts GBK text and reports rejected 40 MP scans on the operator stream", async () => {
  const { PDFWorker, GlobalWorkerOptions, getDocument } = await import(pdfPath("pdf.mjs").href);
  GlobalWorkerOptions.workerSrc = pdfPath("pdf.worker.mjs").href;
  for (const [content, expected] of [
    ["BT /F1 12 Tf 100 100 Td <C4E3BAC3> Tj ET", "你好"],
    ["q 100 0 0 100 0 0 cm /X0 Do Q", null],
  ] as const) {
    const worker = new PDFWorker();
    await worker.promise;
    const errors: string[] = [];
    worker.port.addEventListener("message", ({ data }: { data: { stream?: number; reason?: Error } }) => {
      if (data.stream === 5 && data.reason) errors.push(data.reason.message);
    });
    const task = getDocument({
      worker,
      data: samplePdf(content),
      useWasm: false,
      useSystemFonts: true,
      isEvalSupported: false,
      cMapUrl: fileURLToPath(new URL(".", pdfPath("cmaps/LICENSE"))),
      cMapPacked: true,
      stopAtErrors: true,
      maxImageSize: 32000000,
    });
    try {
      const page = await (await task.promise).getPage(1);
      if (expected) {
        const { items } = await page.getTextContent();
        assert.equal(items.map((item: { str?: string }) => item.str).join(""), expected);
        assert.deepEqual(errors, []);
      } else {
        await page.getOperatorList();
        assert.match(errors.join(" "), /maximum allowed size/);
      }
    } finally {
      await task.destroy();
      worker.destroy();
    }
  }
});
