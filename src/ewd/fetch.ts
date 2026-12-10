import { mkdir, readdir, readFile, unlink } from "fs/promises";
import { dirname, join } from "path";
import { client, responseFinalUrl } from "../api/client";
import { looksLikeHtml, SessionEndedError } from "../api/session";
import { sessionEnded } from "../api/sessionDebug";
import { politePause } from "../api/pace";
import {
  nonEmptyFileExists,
  tsvField,
  writeFileAtomic,
  writeFileIfChanged,
} from "../api/files";
import { safeName } from "./xml";

/** True when the bytes start with the gzip magic number 0x1f 0x8b. */
export function isGzip(buf: Buffer): boolean {
  return buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
}

/**
 * Local file extension for a downloaded figure. Axios may transparently gunzip
 * .svgz responses (Content-Encoding: gzip), in which case the bytes are plain
 * SVG and are saved as .svg.
 */
export function saveExtension(type: string, data: Buffer): string {
  if (type === "svgz") return isGzip(data) ? "svgz" : "svg";
  return type;
}

/** Local extensions a figure of this type may have been saved under. */
export function candidateExtensions(type: string): string[] {
  return type === "svgz" ? ["svgz", "svg"] : [type];
}

/** Decode a downloaded or saved text file (UTF-8, BOM dropped). */
export function bufferToText(buf: Buffer): string {
  return buf.toString("utf-8").replace(/^﻿/, "");
}

export interface EwdFailure {
  what: string;
  url: string;
  error: string;
}

/** Per-run state for one EWD: where it goes and which items failed. */
export class EwdContext {
  readonly failures: EwdFailure[] = [];

  constructor(readonly manualId: string, readonly root: string) {}

  /** Request path (relative to the client baseURL) under ewdappu/{ID}/ewd/. */
  ewdUrl(rel: string): string {
    return `ewdappu/${this.manualId}/ewd/${rel}`;
  }

  /** Request path under ewdappu/{ID}/ (outside ewd/, e.g. xhtml/termdata.xml). */
  appUrl(rel: string): string {
    return `ewdappu/${this.manualId}/${rel}`;
  }

  /** Absolute local path under the manual folder. */
  local(...segments: string[]): string {
    return join(this.root, ...segments);
  }

  fail(what: string, url: string, error: string) {
    console.error(`Failed: ${what} (${url}): ${error}`);
    this.failures.push({ what, url, error });
  }
}

/** An error response body as bytes (axios gives a Buffer for arraybuffer requests). */
function bodyBuffer(data: unknown): Buffer | undefined {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (typeof data === "string") return Buffer.from(data, "utf-8");
  return undefined;
}

export interface FetchedFile {
  data: Buffer;
  /** HTTP status of the final response. */
  status: number;
  contentType?: string;
  /** Final URL after redirects, when the HTTP adapter reports it. */
  finalUrl?: string;
}

/**
 * GET one file as raw bytes, then pause. Returns null on HTTP 404.
 * HTTP 401/403, or an HTML body when `allowHtml` is false, throws
 * SessionEndedError; any other failure throws an Error.
 */
export async function fetchFile(
  url: string,
  what: string,
  allowHtml = false
): Promise<FetchedFile | null> {
  try {
    let res;
    try {
      res = await client({ method: "GET", url, responseType: "arraybuffer" });
    } catch (e: any) {
      const status = e?.response?.status;
      if (status === 404) return null;
      if (status === 401 || status === 403) {
        throw await sessionEnded({
          reason: `HTTP ${status}`,
          what,
          status,
          finalUrl: responseFinalUrl(e.response),
          body: bodyBuffer(e.response?.data),
        });
      }
      throw new Error(status ? `HTTP ${status}` : String(e?.message ?? e));
    }
    const data = Buffer.from(res.data);
    const contentType = res.headers?.["content-type"];
    const finalUrl = responseFinalUrl(res);
    if (!allowHtml && looksLikeHtml(data, contentType)) {
      throw await sessionEnded({
        reason: "got a web page instead of the file",
        what,
        status: res.status,
        finalUrl,
        body: data,
      });
    }
    return {
      data,
      status: res.status,
      contentType: typeof contentType === "string" ? contentType : undefined,
      finalUrl,
    };
  } finally {
    // the server was asked (whatever the answer): keep to a person's pace
    await politePause();
  }
}

export interface GetFileOptions {
  /** Request path relative to the client baseURL. */
  url: string;
  /** Absolute local path; an existing non-empty file is used instead. */
  target: string;
  /** Label for logs and failed-ewd.txt. */
  what: string;
  /**
   * 404 means "not in this manual": log and skip without recording a failure.
   * Otherwise a 404 is recorded in failed-ewd.txt.
   */
  optional?: boolean;
  /** The file is an HTML page (don't treat HTML as a lost session). */
  html?: boolean;
  /** Extra check on a fetched response, e.g. the final URL; may throw/reject. */
  check?: (f: FetchedFile) => void | Promise<void>;
}

/**
 * Resume-aware download of one data file: returns the saved bytes (read from
 * disk when already there, else fetched and written atomically), or null when
 * it isn't available. Errors other than SessionEndedError are recorded on the
 * context and give null; SessionEndedError is rethrown.
 */
export async function getFile(
  ctx: EwdContext,
  o: GetFileOptions
): Promise<Buffer | null> {
  if (await nonEmptyFileExists(o.target)) {
    const data = await readFile(o.target);
    if (o.html || !looksLikeHtml(data)) {
      console.log(`already have ${o.what}`);
      return data;
    }
    // a login page saved by an older run: fetch again
    console.log(`${o.what} on disk is an HTML page; downloading it again`);
    await unlink(o.target).catch(() => undefined);
  }

  console.log(`Downloading ${o.what}...`);
  try {
    const got = await fetchFile(o.url, o.what, o.html);
    if (!got) {
      if (o.optional) {
        console.log(`${o.what} is not available (HTTP 404), skipping`);
      } else {
        ctx.fail(o.what, o.url, "HTTP 404");
      }
      return null;
    }
    await o.check?.(got);
    await mkdir(dirname(o.target), { recursive: true });
    await writeFileAtomic(o.target, got.data);
    return got.data;
  } catch (e) {
    if (e instanceof SessionEndedError) throw e;
    ctx.fail(o.what, o.url, String(e));
    return null;
  }
}

/** getFile for a text (XML) file; returns the decoded text or null. */
export async function getText(
  ctx: EwdContext,
  o: GetFileOptions
): Promise<string | null> {
  const data = await getFile(ctx, o);
  return data ? bufferToText(data) : null;
}

export interface GetFigureOptions {
  url: string;
  /** Absolute folder the figure is saved in. */
  dir: string;
  /** Local file name without extension. */
  baseName: string;
  /** Figure type from the index, e.g. "svgz", "pdf", "png". */
  type: string;
  what: string;
  /**
   * Also count a file in `dir` whose name ends with `(${safeName(stem)}).{ext}`
   * as already downloaded (same drawing saved under another title).
   */
  stem?: string;
}

/**
 * Resume-aware figure download. Returns the local file name (in `dir`) of the
 * saved or already-present figure, or undefined if it couldn't be fetched
 * (recorded on the context). SessionEndedError is rethrown.
 */
export async function getFigure(
  ctx: EwdContext,
  o: GetFigureOptions,
  dirListing?: string[]
): Promise<string | undefined> {
  const exts = candidateExtensions(o.type);
  for (const ext of exts) {
    const candidate = `${o.baseName}.${ext}`;
    if (await nonEmptyFileExists(join(o.dir, candidate))) {
      console.log(`already have ${candidate}`);
      return candidate;
    }
  }
  if (o.stem && dirListing) {
    // saved names went through safeName, so compare with the stem as it
    // appears there (the parentheses keep it apart from the rest of the name)
    const tail = `(${safeName(o.stem)}).`;
    for (const ext of exts) {
      const found = dirListing.find((f) => f.endsWith(`${tail}${ext}`));
      if (found && (await nonEmptyFileExists(join(o.dir, found)))) {
        console.log(`already have ${found}`);
        return found;
      }
    }
  }

  console.log(`Downloading ${o.what}...`);
  try {
    const got = await fetchFile(o.url, o.what);
    if (!got) {
      ctx.fail(o.what, o.url, "HTTP 404");
      return undefined;
    }
    const fileName = `${o.baseName}.${saveExtension(o.type, got.data)}`;
    await mkdir(o.dir, { recursive: true });
    await writeFileAtomic(join(o.dir, fileName), got.data);
    return fileName;
  } catch (e) {
    if (e instanceof SessionEndedError) throw e;
    ctx.fail(o.what, o.url, String(e));
    return undefined;
  }
}

/** File names in a folder, or [] when it doesn't exist. */
export async function listDir(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

/** Write {root}/failed-ewd.txt, or remove a stale one when nothing failed. */
export async function writeFailures(ctx: EwdContext) {
  const file = ctx.local("failed-ewd.txt");
  if (ctx.failures.length === 0) {
    console.log("0 EWD items failed.");
    await unlink(file).catch(() => undefined);
    return;
  }
  console.log(
    `${ctx.failures.length} EWD item(s) failed; see ${file}. Re-run to retry them.`
  );
  const lines = ctx.failures.map((f) =>
    [f.what, f.url, f.error].map(tsvField).join("\t")
  );
  await writeFileIfChanged(
    file,
    ["item\turl\terror", ...lines].join("\n") + "\n"
  );
}
