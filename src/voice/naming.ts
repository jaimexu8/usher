import { localDateParts } from "../leveling/config.ts";

const PREVIEW_CHARS = 40;

export const RECORDED_SOUNDS_DIR = "recorded";

export function cleanTranscript(text: string): string {
  const clean = text
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return /[\p{L}\p{N}]/u.test(clean) ? clean : "";
}

export function transcriptPreview(text: string, maxChars = PREVIEW_CHARS): string {
  const clean = text
    .replace(/[/\\\p{Cc}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (clean.length <= maxChars) return clean.replace(/[.,!?;:\s]+$/, "");
  const cut = clean.slice(0, maxChars + 1);
  const lastSpace = cut.lastIndexOf(" ");
  const words = (
    lastSpace > maxChars / 2 ? cut.slice(0, lastSpace) : clean.slice(0, maxChars)
  ).replace(/[.,!?;:\s]+$/, "");
  return `${words}...`;
}

export function soundBaseName(
  username: string,
  startedAtMs: number,
  transcript: string | undefined,
  timeZone: string,
): string {
  const local = localDateParts(startedAtMs, timeZone);
  const pad = (value: number) => String(value).padStart(2, "0");
  const date = `${pad(local.day)}-${pad(local.month)}-${pad(local.year % 100)}`;
  const time = `${pad(local.hour)}.${pad(local.minute)}`;
  const safeUser = username.replace(/[/\\\p{Cc}]/gu, "_").replace(/^\./, "_");
  const preview = transcript === undefined ? "" : transcriptPreview(transcript);
  return preview === ""
    ? `${safeUser} - ${date} ${time}`
    : `${safeUser} - ${date} ${time} - ${preview}`;
}
