/** RFC 4180 and its tab-separated variant. A partial last record (byte-limited preview)
 * can end inside a quoted field. Keep what was available and report the truncation. */
export function parseCsv(text: string, separator: "," | "\t" = ",", maxRows = 2000, maxColumns = 64) {
  const records: string[][] = [];
  let row: string[] = [],
    field = "",
    quoted = false,
    truncated = false;
  const finishField = () => {
    if (row.length < maxColumns) row.push(field);
    else truncated = true;
    field = "";
  };
  const finishRow = () => {
    finishField();
    records.push(row);
    row = [];
  };
  for (let i = text.startsWith("\ufeff") ? 1 : 0; i < text.length; i++) {
    if (records.length > maxRows) {
      truncated = true;
      break;
    }
    const c = text[i]!;
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') {
        field += '"';
        i++;
      } else quoted = false;
    } else if (c === '"' && field === "") quoted = true;
    else if (c === separator) finishField();
    else if (c === "\r" || c === "\n") {
      finishRow();
      if (c === "\r" && text[i + 1] === "\n") i++;
    } else field += c;
  }
  if (row.length || field || (text.endsWith('"') && records.length <= maxRows)) finishRow();
  const [header = [], ...rows] = records;
  const columns = rows.reduce((n, data) => Math.max(n, data.length), header.length);
  return {
    headers: Array.from({ length: columns }, (_, i) => header[i] || String(i + 1)),
    rows,
    truncated: truncated || quoted,
  };
}
