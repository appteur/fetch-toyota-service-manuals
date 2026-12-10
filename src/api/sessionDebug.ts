import { mkdir, writeFile } from "fs/promises";
import { basename, join } from "path";
import { SessionEndedError } from "./session";

/**
 * Folder that evidence of a lost session is saved in. Unset (the default)
 * saves nothing; the entry point sets it to manuals/_session-debug.
 */
let debugDir: string | undefined;

export function setSessionDebugDir(dir: string | undefined): void {
  debugDir = dir;
}

/** What came back when a request or navigation showed the session was gone. */
export interface SessionFailure {
  /** Why the session looks lost, e.g. "HTTP 403" or "redirected to …". */
  reason: string;
  /** What was being fetched or opened (for the message). */
  what: string;
  /** HTTP status of the final response; null when there was none. */
  status: number | null;
  /** URL the request or navigation ended at, when known. */
  finalUrl?: string;
  /** The body that came back, saved verbatim as {timestamp}.html. */
  body?: Buffer | string;
  /** Screenshot of the browser page (navigations only), saved as {timestamp}.png. */
  screenshot?: () => Promise<Buffer>;
}

const TITLE_MAX = 120;

/** The text of the first <title> of an HTML document, whitespace collapsed. */
export function htmlTitle(
  body: Buffer | string | undefined
): string | undefined {
  if (body === undefined) return undefined;
  const text = typeof body === "string" ? body : body.toString("utf-8");
  const m = text.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (!m) return undefined;
  const title = m[1]
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim();
  if (title === "") return undefined;
  return title.length > TITLE_MAX ? `${title.slice(0, TITLE_MAX)}…` : title;
}

/** A file-name-safe timestamp, e.g. 2026-12-09T10-22-33-123Z. */
function stamp(now: Date): string {
  return now.toISOString().replace(/[:.]/g, "-");
}

/** Write without overwriting: {base}{ext}, else {base}-2{ext}, … */
async function writeNew(
  dir: string,
  base: string,
  ext: string,
  data: Buffer | string
): Promise<string> {
  for (let n = 1; ; n++) {
    const file = join(dir, `${n === 1 ? base : `${base}-${n}`}${ext}`);
    try {
      await writeFile(file, data, { flag: "wx" });
      return file;
    } catch (e: any) {
      if (e?.code !== "EEXIST") throw e;
    }
  }
}

/**
 * Save what came back (only the response body and, for a page, a screenshot;
 * never cookies or request headers) and return the diagnostic text.
 */
async function saveEvidence(f: SessionFailure): Promise<string> {
  if (!debugDir) return "";
  const saved: string[] = [];
  try {
    await mkdir(debugDir, { recursive: true });
    const html = await writeNew(
      debugDir,
      stamp(new Date()),
      ".html",
      f.body ?? ""
    );
    saved.push(html);
    if (f.screenshot) {
      try {
        const png = await f.screenshot();
        // same name as the .html, so the two are easy to pair
        saved.push(
          await writeNew(debugDir, basename(html, ".html"), ".png", png)
        );
      } catch (e: any) {
        saved.push(`no screenshot: ${firstLine(e)}`);
      }
    }
  } catch (e: any) {
    saved.push(`could not save the response: ${firstLine(e)}`);
  }
  return `; saved ${saved.join(", ")}`;
}

function firstLine(e: any): string {
  return String(e?.message ?? e).split("\n")[0];
}

/**
 * Build the SessionEndedError for a lost session: the message names the
 * reason, HTTP status, final URL and page title, and what came back is saved
 * under the debug folder.
 */
export async function sessionEnded(
  f: SessionFailure
): Promise<SessionEndedError> {
  const title = htmlTitle(f.body);
  const facts = [
    `HTTP ${f.status ?? "none"}`,
    `final URL ${f.finalUrl ?? "unknown"}`,
    title ? `title "${title}"` : "no title",
  ].join(", ");
  const saved = await saveEvidence(f);
  return new SessionEndedError(
    `${f.reason} while opening ${f.what} [${facts}${saved}]`
  );
}
