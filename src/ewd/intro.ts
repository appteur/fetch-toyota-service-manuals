import { mkdir, stat } from "fs/promises";
import { pathToFileURL } from "url";
import { nonEmptyFileExists, produceFileAtomic } from "../api/files";
import { SessionEndedError } from "../api/session";
import { sessionEnded } from "../api/sessionDebug";
import { ManualPage, sessionProblem } from "../genericManual";
import { bufferToText, EwdContext, getFile, getText } from "./fetch";
import { attr, childText, findAll, parseXml, safeName } from "./xml";

/** The parts of a Playwright page the intro download uses. */
export type EwdPage = Pick<
  ManualPage,
  "goto" | "url" | "evaluate" | "pdf" | "content" | "screenshot"
>;

/** One <Intro code><name/><file/></Intro> of intro/intro.xml. */
export interface IntroEntry {
  code: string;
  name: string;
  /** Page stem: the page is intro/{file}.html. */
  file: string;
}

export function parseIntroList(xml: string): IntroEntry[] {
  const out: IntroEntry[] = [];
  for (const n of findAll(parseXml(xml), "Intro")) {
    const code = attr(n, "code");
    const file = childText(n, "file");
    if (!code || !file) continue;
    out.push({ code, name: childText(n, "name") ?? code, file });
  }
  return out;
}

/** How long a printed page may take to load its (local) images. */
export const IMAGE_LOAD_TIMEOUT_MS = 30_000;

/** Decode the few character references that can appear in a URL attribute. */
function decodeAttr(v: string): string {
  return v
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/**
 * The distinct src attribute values of the <img> tags of an intro page, as
 * written (e.g. "intro/image/gl/relay3.png"), in order of first appearance.
 */
export function introImageRefs(html: string): string[] {
  const out = new Set<string>();
  const re =
    /<img\b[^>]*?\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi;
  for (const m of html.matchAll(re)) {
    const src = decodeAttr((m[1] ?? m[2] ?? m[3] ?? "").trim());
    if (src !== "") out.add(src);
  }
  return [...out];
}

/** Stand-in origin for resolving against the EWD viewer folder .../ewd/. */
const EWD_BASE = new URL("https://ewd.invalid/ewd/");

export interface IntroAsset {
  /** Path under .../ewd/ as requested, e.g. "intro/image/gl/relay3.png". */
  rel: string;
  /** Local path segments under the manual folder (each through safeName). */
  local: string[];
}

/**
 * Where an intro page's image reference points. The pages are shown by the
 * EWD viewer at .../ewdappu/{ID}/ewd/, so "intro/image/x.png" means
 * .../ewd/intro/image/x.png (not .../ewd/intro/intro/image/...). It is saved
 * at the same path under the manual folder: {manual}/intro/image/x.png.
 * Undefined for anything that doesn't resolve to a file under .../ewd/intro/
 * (data: URLs, other hosts, paths that leave the intro folder).
 */
export function resolveIntroAsset(src: string): IntroAsset | undefined {
  let u: URL;
  try {
    u = new URL(src, EWD_BASE);
  } catch {
    return undefined;
  }
  if (u.origin !== EWD_BASE.origin) return undefined;
  if (!u.pathname.startsWith("/ewd/intro/")) return undefined;
  const rel = u.pathname.slice("/ewd/".length);
  const local: string[] = [];
  for (const seg of rel.split("/")) {
    let name: string;
    try {
      name = safeName(decodeURIComponent(seg));
    } catch {
      return undefined;
    }
    if (name === "" || name === "." || name === "..") return undefined;
    local.push(name);
  }
  return { rel, local };
}

/** Modification time in ms, or undefined when the file isn't there. */
async function mtimeMs(file: string): Promise<number | undefined> {
  try {
    return (await stat(file)).mtimeMs;
  } catch {
    return undefined;
  }
}

/**
 * An intro PDF counts as done when it is there (non-empty), every image its
 * page references is saved locally, and it is not older than any of those
 * images (a PDF printed before its images were saved shows them broken).
 */
export async function introPdfDone(
  pdf: string,
  images: string[]
): Promise<boolean> {
  if (!(await nonEmptyFileExists(pdf))) return false;
  const pdfTime = (await mtimeMs(pdf)) ?? 0;
  for (const img of images) {
    if (!(await nonEmptyFileExists(img))) return false;
    if (((await mtimeMs(img)) ?? Infinity) > pdfTime) return false;
  }
  return true;
}

/**
 * Runs in the browser: point each <img> whose src attribute is a key of `map`
 * at the mapped URL, wait (at most `timeoutMs`) for every image to load, and
 * return the src attributes of the images that didn't.
 */
async function fixImagesInPage({
  map,
  timeoutMs,
}: {
  map: Record<string, string>;
  timeoutMs: number;
}): Promise<string[]> {
  const imgs = Array.from(document.images);
  // the attributes as written in the page (setting img.src changes them)
  const written = imgs.map((img) => img.getAttribute("src") ?? "");
  imgs.forEach((img, i) => {
    if (Object.prototype.hasOwnProperty.call(map, written[i])) {
      img.src = map[written[i]];
    }
  });
  await Promise.race([
    Promise.all(imgs.map((img) => img.decode().catch(() => undefined))),
    new Promise((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
  return written.filter(
    (_, i) => !imgs[i].complete || imgs[i].naturalWidth === 0
  );
}

/**
 * intro/intro.xml (saved raw), then for each entry the raw intro/{file}.html
 * and the images it shows (via axios) into {manual}/intro/, and a PDF print of
 * the saved page with those images (via the Playwright page, from the local
 * files: no extra requests). Without a page the PDF prints are skipped.
 */
export async function downloadIntro(ctx: EwdContext, page?: EwdPage) {
  const xml = await getText(ctx, {
    url: ctx.ewdUrl("intro/intro.xml"),
    target: ctx.local("intro", "intro.xml"),
    what: "intro/intro.xml",
  });
  if (xml === null) return;

  let entries: IntroEntry[];
  try {
    entries = parseIntroList(xml);
  } catch (e) {
    ctx.fail("intro/intro.xml", "", `unreadable XML: ${e}`);
    return;
  }
  console.log(`intro: ${entries.length} pages`);
  if (!page) {
    console.log("intro: no browser page, so the PDF prints are skipped");
  }

  // images shared by several pages are fetched (or found on disk) once
  const imageSaved = new Map<string, boolean>();

  for (const entry of entries) {
    const rel = `intro/${entry.file}.html`;
    const what = `intro page ${entry.code} (${rel})`;
    const htmlPath = ctx.local("intro", `${safeName(entry.file)}.html`);

    // raw HTML; an HTML body is expected, so only check where it ended up
    const html = await getFile(ctx, {
      url: ctx.ewdUrl(rel),
      target: htmlPath,
      what: `${what} HTML`,
      html: true,
      check: async (got) => {
        if (!got.finalUrl) return;
        const reason = sessionProblem(got.status, got.finalUrl);
        if (reason) {
          throw await sessionEnded({
            reason,
            what,
            status: got.status,
            finalUrl: got.finalUrl,
            body: got.data,
          });
        }
      },
    });
    if (html === null) continue; // recorded by getFile

    // the images the page shows, saved under the path the page names them by
    const refs = introImageRefs(bufferToText(html));
    const fileUrls: Record<string, string> = {};
    const imagePaths: string[] = [];
    const missing: string[] = [];
    for (const src of refs) {
      if (/^data:/i.test(src)) continue; // inline: nothing to fetch
      const asset = resolveIntroAsset(src);
      if (!asset) {
        ctx.fail(`${what} image ${src}`, src, "not a file under ewd/intro/");
        missing.push(src);
        continue;
      }
      const target = ctx.local(...asset.local);
      if (!imageSaved.has(asset.rel)) {
        const got = await getFile(ctx, {
          url: ctx.ewdUrl(asset.rel),
          target,
          what: `intro image ${asset.rel}`,
        });
        imageSaved.set(asset.rel, got !== null);
      }
      if (!imageSaved.get(asset.rel)) missing.push(src);
      imagePaths.push(target);
      fileUrls[src] = pathToFileURL(target).href;
    }
    if (refs.length > 0) {
      console.log(
        `intro ${entry.code}: ${refs.length - missing.length}/${
          refs.length
        } images saved`
      );
    }

    if (!page) continue;
    const target = ctx.local(
      "intro",
      `${safeName(`${entry.code} - ${entry.name}`)}.pdf`
    );
    if (await introPdfDone(target, imagePaths)) {
      console.log(`already have intro PDF ${entry.code}`);
      continue;
    }
    const pageUrl = pathToFileURL(htmlPath).href;
    if (missing.length > 0) {
      // printing now would show broken images; a re-run retries them
      ctx.fail(
        `${what} PDF`,
        pageUrl,
        `not printed: ${missing.length} image(s) missing: ${missing.join(", ")}`
      );
      continue;
    }

    console.log(`Printing ${what} to PDF...`);
    try {
      await mkdir(ctx.local("intro"), { recursive: true });
      // the saved page, with its images pointed at the saved copies (relative
      // to the page they'd resolve to intro/intro/image/...)
      await page.goto(pageUrl, { waitUntil: "load" });
      const broken = [
        ...new Set(
          await page.evaluate(fixImagesInPage, {
            map: fileUrls,
            timeoutMs: IMAGE_LOAD_TIMEOUT_MS,
          })
        ),
      ];
      if (broken.length > 0) {
        ctx.fail(
          `${what} PDF`,
          pageUrl,
          `not printed: ${broken.length} image(s) did not load: ${broken.join(
            ", "
          )}`
        );
      } else {
        await produceFileAtomic(target, (tmp) =>
          page.pdf({
            path: tmp,
            margin: { top: 1, right: 1, bottom: 1, left: 1 },
          })
        );
      }
    } catch (e) {
      if (e instanceof SessionEndedError) throw e;
      ctx.fail(`${what} PDF`, pageUrl, String(e));
    }
  }
}
