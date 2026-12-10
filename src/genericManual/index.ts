import { AxiosResponse } from "axios";
import { client, responseFinalUrl } from "../api/client";
import { mkdir, unlink, writeFile } from "fs/promises";
import { dirname, join } from "path";
import { buildToCTree, parseToCPages } from "./parseToC";
import { Page } from "playwright";
import { Manual } from "..";
import { looksLikeHtml, SessionEndedError } from "../api/session";
import { sessionEnded } from "../api/sessionDebug";
import { politePause } from "../api/pace";
import {
  nonEmptyFileExists,
  produceFileAtomic,
  tsvField,
} from "../api/files";
import {
  buildAccessorToC,
  buildManifestTsv,
  planFiles,
  PlannedPage,
  selectPages,
} from "./plan";

/** The parts of a Playwright page this module uses. */
export type ManualPage = Pick<
  Page,
  "goto" | "url" | "evaluate" | "pdf" | "content" | "screenshot"
>;

export interface GenericManualOptions {
  /** Keep pages whose ToC path contains any of these (case-insensitive). */
  filters?: string[];
  /** Then drop pages whose ToC path contains any of these. */
  excludes?: string[];
  /** Only list the pages that would be downloaded; never open them. */
  list?: boolean;
}

const TIS_ORIGIN = "https://techinfo.toyota.com";
const PORTAL_PREFIX = `${TIS_ORIGIN}/t3Portal/`;
/** Every manual page lives under here; anything else (e.g. the portal home) is never opened. */
export const DOCUMENT_PREFIX = `${PORTAL_PREFIX}document/`;

/** "N pages" or, when some have no link, "N of M pages (K have no link)". */
function pageCount(pages: PlannedPage[]): string {
  const skipped = pages.filter((p) => p.skipReason).length;
  if (skipped === 0) return `${pages.length} pages`;
  const toGet = pages.length - skipped;
  return `${toGet} of ${pages.length} pages (${skipped} have no link)`;
}

function logSkipped(planned: PlannedPage) {
  console.log(`${planned.skipReason}; skipped: ${planned.tocPath}`);
}

export default async function downloadGenericManual(
  page: ManualPage | undefined,
  manualData: Manual,
  path: string,
  options: GenericManualOptions = {}
) {
  const filters = options.filters ?? [];
  const excludes = options.excludes ?? [];

  const tocXml = await fetchToCXml(manualData);
  // names are assigned before the section filters so they don't depend on them
  const allPages = planFiles(parseToCPages(tocXml, manualData.year));
  const pages = selectPages(allPages, filters, excludes);
  if (filters.length > 0 || excludes.length > 0) {
    console.log(
      `${pages.length} of ${allPages.length} pages match the filters`
    );
  }

  await writeFile(join(path, "toc-full.xml"), tocXml);

  if (options.list) {
    const lines = pages.filter((p) => !p.skipReason).map((p) => p.tocPath);
    lines.forEach((l) => console.log(l));
    pages.filter((p) => p.skipReason).forEach(logSkipped);
    console.log(`${pageCount(pages)} planned for ${manualData.raw}`);
    await writeFile(
      join(path, "planned-pages.txt"),
      lines.map((l) => `${l}\n`).join("")
    );
    await writeSkippedPages(path, pages);
    return;
  }

  if (!page) {
    throw new Error("A browser page is required to download manual pages.");
  }

  // write to disk
  console.log("Saving table of contents...");
  await Promise.all([
    writeFile(
      join(path, "toc-downloaded.json"),
      JSON.stringify(buildToCTree(pages), null, 2)
    ),
    writeFile(
      join(path, "toc.js"),
      `document.toc = ${JSON.stringify(buildAccessorToC(pages))};\n`
    ),
  ]);

  console.log(`Downloading ${pageCount(pages)}...`);
  await downloadPages(page, pages, path);
}

/** GET {rm|bm}/{ID}/toc.xml; a login page instead of XML means the session ended. */
async function fetchToCXml(manualData: Manual): Promise<string> {
  let tocReq: AxiosResponse;
  try {
    console.log("Downloading table of contents...");
    tocReq = await client({
      method: "GET",
      url: `${manualData.type}/${manualData.id}/toc.xml`,
      // we don't want axios to parse this
      responseType: "text",
    });
  } catch (e: any) {
    const status = e.response?.status;
    if (status === 404) {
      throw new Error(
        `Manual ${manualData.id} doesn't appear to exist-- are you sure the ID is right?`
      );
    }
    if (status === 401 || status === 403) {
      throw await sessionEnded({
        reason: `HTTP ${status}`,
        what: `${manualData.raw} toc.xml`,
        status,
        finalUrl: responseFinalUrl(e.response),
        body:
          typeof e.response?.data === "string" ? e.response.data : undefined,
      });
    }

    throw new Error(
      `Unknown error getting title XML for manual ${manualData.raw}: ${e}`
    );
  }

  const xml: string =
    typeof tocReq.data === "string"
      ? tocReq.data
      : Buffer.isBuffer(tocReq.data)
      ? tocReq.data.toString("utf-8")
      : String(tocReq.data);

  if (looksLikeHtml(xml, tocReq.headers["content-type"])) {
    throw await sessionEnded({
      reason: "got a web page instead of the table of contents",
      what: `${manualData.raw} toc.xml`,
      status: tocReq.status,
      finalUrl: responseFinalUrl(tocReq),
      body: xml,
    });
  }
  return xml;
}

/**
 * Why a navigation that ended at `finalUrl` with `status` shows the session is
 * gone, or undefined if it landed on a TIS portal page: no response, HTTP
 * 401/403, or a final URL outside /t3Portal/ or on a login (login /
 * idm.toyota.com / openam) page.
 */
export function sessionProblem(
  status: number | null,
  finalUrl: string
): string | undefined {
  if (status === null) return "no response";
  if (status === 401 || status === 403) return `HTTP ${status}`;
  if (!finalUrl.startsWith(PORTAL_PREFIX)) return `redirected to ${finalUrl}`;
  if (/login|idm\.toyota\.com|openam/i.test(finalUrl)) {
    return `redirected to ${finalUrl}`;
  }
  return undefined;
}

/** Throws SessionEndedError when sessionProblem finds one. */
export function checkSession(
  status: number | null,
  finalUrl: string,
  what: string
): void {
  const reason = sessionProblem(status, finalUrl);
  if (reason) {
    throw new SessionEndedError(`${reason} while opening ${what}`);
  }
}

/** The parts of a Playwright page checkPageSession reads. */
export type SessionCheckedPage = Pick<Page, "url" | "content" | "screenshot">;

/**
 * checkSession for a browser navigation. On failure the error message names
 * the HTTP status, final URL and page title, and the page's HTML and a
 * screenshot are saved to the session debug folder (best effort: the page may
 * already be unusable).
 */
export async function checkPageSession(
  page: SessionCheckedPage,
  resp: { status(): number } | null,
  what: string
): Promise<void> {
  const status = resp ? resp.status() : null;
  const finalUrl = page.url();
  const reason = sessionProblem(status, finalUrl);
  if (!reason) return;
  let body: string | undefined;
  try {
    body = await page.content();
  } catch {
    body = undefined;
  }
  throw await sessionEnded({
    reason,
    what,
    status,
    finalUrl,
    body,
    screenshot: () => page.screenshot({ fullPage: true, timeout: 10_000 }),
  });
}

/**
 * The absolute URL for a ToC href. Throws (a per-page error, not a session
 * end) unless it is under /t3Portal/document/, both as written and once the
 * browser has resolved any "." / ".." segments: an empty href would open the
 * portal home, which ends the run and can trip TIS's concurrent-login check.
 */
export function manualPageUrl(href: string): string {
  const url = `${TIS_ORIGIN}${href ?? ""}`;
  let resolved = "";
  try {
    resolved = new URL(url).href;
  } catch {
    resolved = "";
  }
  if (
    !url.startsWith(DOCUMENT_PREFIX) ||
    !resolved.startsWith(DOCUMENT_PREFIX)
  ) {
    throw new Error(
      `refusing to open ${JSON.stringify(url)}: not under ${DOCUMENT_PREFIX}`
    );
  }
  return url;
}

/** Open one page in the browser and print it to `target` (via a .part file). */
async function savePagePdf(
  page: ManualPage,
  planned: PlannedPage,
  target: string
) {
  const url = manualPageUrl(planned.href);
  const resp = await page.goto(url, { waitUntil: "load" });
  await checkPageSession(page, resp, planned.tocPath);
  const status = resp!.status();
  if (status >= 400) {
    throw new Error(`HTTP ${status} for ${url}`);
  }

  // not every page has a footer
  await page.evaluate(() => {
    document.querySelector(".footer")?.remove();
  });

  await produceFileAtomic(target, (tmp) =>
    page.pdf({
      path: tmp,
      margin: {
        top: 1,
        right: 1,
        bottom: 1,
        left: 1,
      },
    })
  );
}

interface FailedPage {
  page: PlannedPage;
  error: string;
}

/**
 * Download every page not already on disk, pausing after each one opened.
 * Pages with a skipReason (no document link) are never opened; they are
 * listed in skipped-pages.txt. Per-page errors are recorded and the run
 * continues; SessionEndedError stops it. index.tsv, failed-pages.txt and
 * skipped-pages.txt are written even when the run stops.
 */
export async function downloadPages(
  page: ManualPage,
  pages: PlannedPage[],
  path: string
) {
  const savedPaths: string[] = pages.map(() => "");
  const failures: FailedPage[] = [];

  try {
    for (let idx = 0; idx < pages.length; idx++) {
      const planned = pages[idx];
      if (planned.skipReason) {
        logSkipped(planned);
        continue;
      }
      const target = join(path, ...planned.segments);

      // resume: skip anything already downloaded
      if (await nonEmptyFileExists(target)) {
        console.log(`already have ${planned.relPath}`);
        savedPaths[idx] = planned.relPath;
        continue;
      }

      console.log(
        `Downloading page ${idx + 1}/${pages.length}: ${planned.tocPath}...`
      );
      try {
        await mkdir(dirname(target), { recursive: true });
        await savePagePdf(page, planned, target);
        savedPaths[idx] = planned.relPath;
      } catch (e) {
        if (e instanceof SessionEndedError) throw e;
        console.error(`Error saving page ${planned.tocPath}: ${e}`);
        failures.push({ page: planned, error: String(e) });
      }

      // the page was requested (saved or not): keep to a person's pace
      await politePause();
    }
  } finally {
    await writeFile(
      join(path, "index.tsv"),
      buildManifestTsv(pages, savedPaths)
    );
    await writeFailedPages(path, failures);
    await writeSkippedPages(path, pages);
  }
}

/** skipped-pages.txt (path, href, reason) for pages that are never downloaded; removed if none. */
async function writeSkippedPages(path: string, pages: PlannedPage[]) {
  const file = join(path, "skipped-pages.txt");
  const skipped = pages.filter((p) => p.skipReason);
  if (skipped.length === 0) {
    await unlink(file).catch(() => undefined);
    return;
  }
  const lines = skipped.map((p) =>
    [p.tocPath, p.href, p.skipReason].map(tsvField).join("\t")
  );
  await writeFile(file, ["path\thref\treason", ...lines].join("\n") + "\n");
}

async function writeFailedPages(path: string, failures: FailedPage[]) {
  const file = join(path, "failed-pages.txt");
  if (failures.length === 0) {
    console.log("0 pages failed.");
    // don't leave a list from an earlier run behind
    await unlink(file).catch(() => undefined);
    return;
  }

  console.log(
    `${failures.length} page(s) failed; see ${file}. Re-run to retry them.`
  );
  const lines = failures.map((f) =>
    [f.page.tocPath, f.page.href, f.error].map(tsvField).join("\t")
  );
  await writeFile(file, ["path\thref\terror", ...lines].join("\n") + "\n");
}
