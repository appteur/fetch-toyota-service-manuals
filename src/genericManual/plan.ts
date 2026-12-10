import { createHash } from "crypto";
import { posix } from "path";
import { ParsedToC, ToCPage } from "./parseToC";
import { noWhitespace, tsvField } from "../api/files";

/** Longest file or folder name we create, in UTF-8 bytes (filesystems allow 255). */
export const MAX_SEGMENT_BYTES = 150;

const PAGE_EXTENSION = ".pdf";

/** A ToC page with its display path and where it is saved on disk. */
export interface PlannedPage extends ToCPage {
  /** Folder names plus the page title, joined with " > ". */
  tocPath: string;
  /** RM…/BM… token from the href's xhtml/XXXX.html, or "". */
  docId: string;
  /** Sanitized folder names plus the .pdf file name, as saved on disk. */
  segments: string[];
  /**
   * `segments` before whitespace is replaced (see noWhitespace): the keys of
   * the accessor's toc.js, which applies that rule itself when opening a file.
   */
  tocSegments: string[];
  /** `segments` joined with "/", relative to the manual folder. */
  relPath: string;
  /**
   * Why this page is never downloaded (its ToC href is not a document link),
   * or undefined for a normal page. Skipped pages still get a path so that
   * the names of the other pages don't depend on them.
   */
  skipReason?: string;
}

export const NO_LINK_REASON = "no link in the TIS table of contents";
export const NOT_A_DOCUMENT_REASON = "not a TIS document link";

/** True for an href like /t3Portal/document/rm/RM…/xhtml/RM….html. */
export function isDocumentHref(href: string | undefined): boolean {
  const h = (href ?? "").trim();
  return h.includes("/document/") && h.endsWith(".html");
}

/** Why a page with this href can't be downloaded, or undefined if it can. */
export function skipReasonFor(href: string | undefined): string | undefined {
  if ((href ?? "").trim() === "") return NO_LINK_REASON;
  return isDocumentHref(href) ? undefined : NOT_A_DOCUMENT_REASON;
}

/** The RM…/BM… document id in an href like …/xhtml/RM1000000012345.html, or "". */
export function docIdFromHref(href: string): string {
  const m = /(?:^|\/)xhtml\/((?:RM|BM)[^/?#.]*)\.html(?:[?#]|$)/i.exec(
    href ?? ""
  );
  return m ? m[1] : "";
}

export function tocPathOf(page: { path: string[]; title: string }): string {
  return [...page.path, page.title].join(" > ");
}

function utf8Length(s: string): number {
  return Buffer.byteLength(s, "utf8");
}

/** Longest prefix of `s` that fits in `maxBytes` UTF-8 bytes, never splitting a character. */
function truncateUtf8(s: string, maxBytes: number): string {
  let out = "";
  let used = 0;
  for (const ch of s) {
    const n = utf8Length(ch);
    if (used + n > maxBytes) break;
    out += ch;
    used += n;
  }
  return out;
}

function shortHash(s: string): string {
  return createHash("sha1").update(s).digest("hex").slice(0, 8);
}

/** Replace "/" and ":" with "-", drop control characters, trim; never empty, "." or "..". */
function cleanName(name: string, fallback: string): string {
  let s = (name ?? "")
    .replace(/[\/:]/g, "-")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim();
  if (s === "") s = fallback;
  if (/^\.+$/.test(s)) s = s.replace(/\./g, "_");
  return s;
}

/** `base` + `suffix` + `ext`, with `base` cut so the whole fits in MAX_SEGMENT_BYTES. */
function fitSegment(base: string, suffix: string, ext: string): string {
  const room = MAX_SEGMENT_BYTES - utf8Length(suffix + ext);
  return truncateUtf8(base, Math.max(room, 0)).trimEnd() + suffix + ext;
}

/**
 * A file or folder name before the whitespace rule (the accessor's toc.js
 * key): "/" and ":" become "-", whitespace is trimmed, and names longer than
 * MAX_SEGMENT_BYTES (including `ext`) are cut and get " (uniqueId)" appended
 * so truncated names stay distinct.
 */
function tocSegment(name: string, uniqueId: string, ext = ""): string {
  const clean = cleanName(name, uniqueId || "untitled");
  if (utf8Length(clean + ext) <= MAX_SEGMENT_BYTES) return clean + ext;
  return fitSegment(clean, ` (${uniqueId})`, ext);
}

/**
 * A safe file or folder name as saved on disk: tocSegment, then every run of
 * whitespace (with the dashes touching it) becomes one "-". The rule only
 * shortens a name, so the MAX_SEGMENT_BYTES cap still holds.
 */
export function sanitizeSegment(
  name: string,
  uniqueId: string,
  ext = ""
): string {
  return noWhitespace(tocSegment(name, uniqueId, ext));
}

/** Key under which two paths would land on the same file on a case-insensitive disk. */
function collisionKey(relPath: string): string {
  return relPath.normalize("NFC").toLowerCase();
}

/**
 * Give every page a sanitized, unique relative path. Folder names come from
 * the ToC folders (truncated ones get the folder's doc id, or a short hash).
 * When two pages would share a file name, later ones get " (docId)" (or a
 * counter) appended. Every name then has its whitespace replaced (see
 * noWhitespace); uniqueness is checked on those final paths. Call this on
 * the full year-filtered list, before section filters, so a page's file name
 * doesn't depend on --filter/--exclude.
 * Pages without a document link are planned like any other (so the other
 * names don't change) and marked with `skipReason`.
 */
export function planFiles(pages: ToCPage[]): PlannedPage[] {
  const used = new Set<string>();
  return pages.map((page) => {
    const tocPath = tocPathOf(page);
    const docId = docIdFromHref(page.href);
    const tocFolders = page.path.map((name, idx) => {
      const href = page.ancestors[idx]?.href ?? "";
      return tocSegment(name, docIdFromHref(href) || shortHash(name));
    });
    const folders = tocFolders.map(noWhitespace);
    const pageId = docId || shortHash(tocPath);

    // collisions are checked on the on-disk path (after the whitespace rule)
    let tocFile = tocSegment(page.title, pageId, PAGE_EXTENSION);
    let fileName = noWhitespace(tocFile);
    let relPath = posix.join(...folders, fileName);
    for (let n = 1; used.has(collisionKey(relPath)); n++) {
      const suffix = n === 1 && docId ? ` (${docId})` : ` (${pageId}-${n})`;
      tocFile = fitSegment(
        cleanName(page.title, pageId),
        suffix,
        PAGE_EXTENSION
      );
      fileName = noWhitespace(tocFile);
      relPath = posix.join(...folders, fileName);
    }
    used.add(collisionKey(relPath));

    const skipReason = skipReasonFor(page.href);
    return {
      ...page,
      tocPath,
      docId,
      segments: [...folders, fileName],
      tocSegments: [...tocFolders, tocFile],
      relPath,
      ...(skipReason ? { skipReason } : {}),
    };
  });
}

function matchesAny(haystack: string, needles: string[]): boolean {
  const h = haystack.toLowerCase();
  return needles.some((n) => h.includes(n.toLowerCase()));
}

/**
 * Pages whose ToC path contains any of `filters` (all pages if none), minus
 * those containing any of `excludes`. Case-insensitive substring match.
 */
export function selectPages<T extends { path: string[]; title: string }>(
  pages: T[],
  filters: string[] = [],
  excludes: string[] = []
): T[] {
  return pages.filter((p) => {
    const tocPath = tocPathOf(p);
    if (filters.length > 0 && !matchesAny(tocPath, filters)) return false;
    if (excludes.length > 0 && matchesAny(tocPath, excludes)) return false;
    return true;
  });
}

/** Attributes other than fromyear/toyear, as "name=value;name=value". */
function otherAttributes(tocdata: Record<string, string> | undefined): string {
  if (!tocdata) return "";
  return Object.entries(tocdata)
    .filter(([k]) => k !== "fromyear" && k !== "toyear")
    .map(([k, v]) => `${k}=${v}`)
    .join(";");
}

function tocdataColumns(tocdata: Record<string, string> | undefined): string[] {
  return [tocdata?.fromyear, tocdata?.toyear, otherAttributes(tocdata)].map(
    (v) => v ?? ""
  );
}

export const MANIFEST_HEADER = [
  "toc_path",
  "saved_path",
  "href",
  "doc_id",
  "leaf_fromyear",
  "leaf_toyear",
  "leaf_tocdata_other",
  "ancestor_fromyear",
  "ancestor_toyear",
  "ancestor_tocdata_other",
];

/**
 * index.tsv content: one row per page with its ToC path, saved path (empty if
 * not downloaded), href, doc id, and the tocdata of the page and of its
 * nearest ancestor that has tocdata.
 */
export function buildManifestTsv(
  pages: PlannedPage[],
  savedPaths: string[]
): string {
  const rows = [MANIFEST_HEADER];
  pages.forEach((p, idx) => {
    const ancestor = [...p.ancestors].reverse().find((a) => a.tocdata);
    rows.push(
      [
        p.tocPath,
        savedPaths[idx] ?? "",
        p.href,
        p.docId,
        ...tocdataColumns(p.tocdata),
        ...tocdataColumns(ancestor?.tocdata),
      ].map(tsvField)
    );
  });
  return rows.map((r) => r.join("\t")).join("\n") + "\n";
}

/**
 * Nested tree for the accessor's toc.js: keys are the folder names and the
 * page file name without ".pdf" before the whitespace rule (tocSegments),
 * values are hrefs. The accessor applies the rule to each key, joins them
 * with "/" and adds ".pdf", which gives the saved file.
 */
export function buildAccessorToC(pages: PlannedPage[]): ParsedToC {
  const toc: ParsedToC = {};
  for (const p of pages) {
    let node = toc;
    for (const folder of p.tocSegments.slice(0, -1)) {
      const next = node[folder];
      if (typeof next !== "object") node[folder] = {};
      node = node[folder] as ParsedToC;
    }
    const file = p.tocSegments[p.tocSegments.length - 1];
    node[file.slice(0, -PAGE_EXTENSION.length)] = p.href;
  }
  return toc;
}
