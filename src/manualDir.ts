import { join, resolve } from "path";
import type { Manual } from ".";
import { writeFileIfChanged } from "./api/files";

/**
 * Folder a manual is saved in: {outDir}/{ID} (or {outDir}/{ID@YEAR} for an
 * RM/BM with a year). An EWD production date only picks per-date files, which
 * are named by date, so it keeps using the manual's folder (and earlier
 * downloads).
 */
export function manualDir(outDir: string, m: Manual): string {
  return resolve(join(outDir, m.prodDate ? m.id : m.raw));
}

/**
 * Copy the accessor page to {dir}/index.html, leaving the file untouched when
 * it already has exactly this content.
 */
export async function copyAccessor(dir: string, accessorHTML: string) {
  const target = join(dir, "index.html");
  if (await writeFileIfChanged(target, accessorHTML)) {
    console.log(`Wrote ${target}`);
  }
}
