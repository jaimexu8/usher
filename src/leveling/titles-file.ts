import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { MilestoneTitle } from "./store.ts";

const DEFAULT_TITLES_PATH = fileURLToPath(new URL("./titles.json", import.meta.url));

export function loadDefaultTitles(path: string = DEFAULT_TITLES_PATH): MilestoneTitle[] {
  const raw = readFileSync(path, "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error(`Invalid titles file ${path}: expected JSON array`);
  }
  const titles: MilestoneTitle[] = [];
  for (const item of parsed) {
    if (
      typeof item !== "object" ||
      item === null ||
      typeof (item as Record<string, unknown>).level !== "number" ||
      !Number.isInteger((item as Record<string, unknown>).level) ||
      ((item as Record<string, unknown>).level as number) < 0 ||
      typeof (item as Record<string, unknown>).title !== "string" ||
      ((item as Record<string, unknown>).title as string).trim() === ""
    ) {
      throw new Error(`Invalid title entry in ${path}`);
    }
    const record = item as { level: number; title: string };
    titles.push({ level: record.level, title: record.title.trim() });
  }
  return titles;
}
