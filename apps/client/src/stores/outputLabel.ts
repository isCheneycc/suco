import { fileCategory, fileFormatLabel } from "./filePresentation.ts";

/** The linked file determines the glyph. A custom Markdown title remains the visible label. */
export function outputLabel(title: string, path: string, mime?: string) {
  const format = fileFormatLabel(path, mime);
  const category = fileCategory(path, mime);
  let glyph: typeof category | "slide" | "audio" | "video" = category;
  if (
    ["PPT", "PPTX", "KEY", "ODP"].includes(format) ||
    mime?.includes("presentation") ||
    mime === "application/vnd.ms-powerpoint"
  )
    glyph = "slide";
  else if (category === "media") {
    if (mime?.startsWith("audio/") || /^(MP3|WAV|FLAC|M4A|OGG|AAC)$/.test(format)) glyph = "audio";
    else if (mime?.startsWith("video/") || /^(MP4|MOV|WEBM|MKV|AVI)$/.test(format)) glyph = "video";
  }
  const hasSuffix = format && title.length > format.length + 1 && title.toUpperCase().endsWith("." + format);
  const name = hasSuffix ? title.slice(0, -format.length - 1) : title;
  return { glyph, name, suffix: hasSuffix ? title.slice(name.length) : "", format: hasSuffix ? "" : format };
}
