export interface Quote {
  text: string;
  page?: number;
  start: number | null;
  end: number | null;
}

const ticks = (value: string, min: number) =>
  "`".repeat((value.match(/`+/g) ?? []).reduce((n, v) => Math.max(n, v.length + 1), min));
const clean = (s: string) => s.replace(/[\s*_~`#>|]/g, "");
export function formatQuote(path: string, selection: Quote) {
  const { text, start, end } = selection;
  const range = selection.page
    ? " p." + selection.page
    : start === null || end === null
      ? ""
      : ":" + start + (start === end ? "" : "-" + end);
  const inline = ticks(path, 1);
  const fence = ticks(text, 3);
  return [inline + path + range + inline, fence, text, fence].join("\n");
}

// Even a unique source match can be wrong when inline code looks like a link.
// Require the rendered selection and the complete normalized source to agree.
export function markdownQuote(source: string, text: string, offset?: number, copied = source): Quote {
  const unknown = { text, start: null, end: null };
  const needle = clean(text);
  if (
    !needle ||
    offset === undefined ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !copied.startsWith(text, offset)
  )
    return unknown;
  const starts: number[] = [];
  let flat = "";
  for (const row of source.split("\n")) {
    starts.push(flat.length);
    flat += clean(row.replace(/\]\([^)]*\)/g, "]").replace(/[[\]]/g, ""));
  }
  if (clean(copied) !== flat) return unknown;
  const pos = clean(copied.slice(0, offset)).length;
  if (!flat.startsWith(needle, pos)) return unknown;
  const line = (i: number) => starts.findLastIndex((start) => start <= i) + 1;
  return { text, start: line(pos), end: line(pos + needle.length - 1) };
}
