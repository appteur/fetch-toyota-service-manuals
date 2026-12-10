import { readFile, rename, stat, unlink, writeFile } from "fs/promises";

/** True when the path is a regular file with at least one byte. */
export async function nonEmptyFileExists(filePath: string): Promise<boolean> {
  try {
    const s = await stat(filePath);
    return s.isFile() && s.size > 0;
  } catch {
    return false;
  }
}

/**
 * Let `produce` write `{filePath}.part`, then rename it into place, so an
 * interrupted write never looks finished. On failure the .part is deleted and
 * the error is rethrown.
 */
export async function produceFileAtomic(
  filePath: string,
  produce: (tmpPath: string) => Promise<unknown>
): Promise<void> {
  const tmp = `${filePath}.part`;
  try {
    await produce(tmp);
    await rename(tmp, filePath);
  } catch (e) {
    await unlink(tmp).catch(() => undefined);
    throw e;
  }
}

/** Write via a temp file + rename so an interrupted write never looks finished. */
export async function writeFileAtomic(filePath: string, data: Buffer | string) {
  await produceFileAtomic(filePath, (tmp) => writeFile(tmp, data));
}

/**
 * writeFileAtomic, unless the file already holds exactly these bytes (then it
 * is left untouched, timestamps included). Strings are written as UTF-8.
 * Returns whether the file was written.
 */
export async function writeFileIfChanged(
  filePath: string,
  data: Buffer | string
): Promise<boolean> {
  const bytes = typeof data === "string" ? Buffer.from(data, "utf-8") : data;
  const current = await readFile(filePath).catch(() => undefined);
  if (current && current.equals(bytes)) return false;
  await writeFileAtomic(filePath, bytes);
  return true;
}

/**
 * A file or folder name without whitespace: each run of whitespace (any
 * Unicode whitespace, including the no-break spaces TIS uses), together with
 * any "-" touching it, becomes a single "-". Dashes not touching whitespace
 * are kept, e.g. "A - B (--1)" -> "A-B-(--1)". Apply it last, to the complete
 * name (base, suffix and extension), so names match the existing backup.
 */
export function noWhitespace(name: string): string {
  return name.replace(/[\s-]*\s[\s-]*/g, "-");
}

/** Strip characters that would break a TSV row. */
export function tsvField(v: string | undefined): string {
  return (v ?? "").replace(/[\t\r\n]+/g, " ");
}
