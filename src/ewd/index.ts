import { join } from "path";
import parseTitle, {
  displayTitleForKey,
  ParsedTitle,
  TitleEntry,
  titleNameCodes,
  titleTermDates,
} from "./parseTitle";
import { Manual } from "..";
import { nonEmptyFileExists, tsvField, writeFileIfChanged } from "../api/files";
import {
  candidateExtensions,
  EwdContext,
  getFigure,
  getFile,
  getText,
  listDir,
  writeFailures,
} from "./fetch";
import { downloadTrees } from "./tree";
import {
  buildConnectorIndexTsv,
  CodedItem,
  downloadConnectorFigures,
  parseLocRefs,
  parseParts,
  parseSysRefs,
  writeByCodeCopies,
} from "./connectors";
import { buildFuseTsv, parseLoadList } from "./fuses";
import { downloadIntro, EwdPage } from "./intro";
import { safeName } from "./xml";

// Re-exported so existing importers of these helpers keep working.
export {
  SESSION_ENDED_MESSAGE,
  SessionEndedError,
  looksLikeHtml,
} from "../api/session";
export { politePause } from "../api/pace";
export { isGzip, saveExtension } from "./fetch";
export type { EwdPage } from "./intro";

/**
 * Sections indexed by contents/{part}/title.xml, with figures under
 * contents/{part}/fig/ or contents/{part}/pdf/.
 */
export const TITLE_PARTS = ["system", "routing", "overall", "relay"];

/** Optional extra indexes of the system section (power source / ground). */
const SYSTEM_EXTRA_TITLES = ["title-ps", "title-gp"];

/** Small reference files saved raw to {manual}/defs/ (404 = skip). */
const DEFS_FILES = [
  "defs/area.xml",
  "defs/sc.xml",
  "defs/indexList.xml",
  "defs/common-id.xml",
  "contents/routing/wire.xml",
];

function figureUrl(ctx: EwdContext, part: string, entry: TitleEntry): string {
  const base = `contents/${part}`;
  return ctx.ewdUrl(
    entry.type === "pdf"
      ? `${base}/pdf/${entry.fig}.pdf`
      : `${base}/fig/${entry.fig}.${entry.type}`
  );
}

/**
 * Builds index.tsv content: one row per title entry with its group (area or
 * system code), name code, name, fig stem, type and the local file name it was
 * saved under (empty if not downloaded yet).
 */
export function buildIndexTsv(
  files: { [fileName: string]: TitleEntry },
  savedNames: { [fileName: string]: string }
): string {
  const rows = [["group", "code", "name", "fig", "type", "saved_filename"]];
  for (const fileName in files) {
    const e = files[fileName];
    rows.push(
      [e.group, e.code, e.name, e.fig, e.type, savedNames[fileName]].map(
        tsvField
      )
    );
  }
  return rows.map((r) => r.join("\t")).join("\n") + "\n";
}

interface TitleSection {
  xml: string;
  entries: ParsedTitle;
}

interface TitleSectionSpec {
  part: string;
  /** "title" for contents/{part}/title.xml, or e.g. "title-ps". */
  title: string;
  /** Index file written next to the figures. */
  indexFile: string;
  /** Write title.json (the main section indexes always had one). */
  json: boolean;
  /**
   * Skip an entry when a file ending in "({fig}).{ext}" already exists in the
   * folder (extra indexes that reuse figures of the main section).
   */
  skipByStem: boolean;
}

/**
 * Get one title.xml (from disk when present), save it, and download every
 * figure it lists into {manual}/{part}/. Returns undefined when the index
 * doesn't exist (404) or couldn't be read (recorded on the context).
 */
async function downloadTitleSection(
  ctx: EwdContext,
  spec: TitleSectionSpec
): Promise<TitleSection | undefined> {
  const { part, title } = spec;
  const xml = await getText(ctx, {
    url: ctx.ewdUrl(`contents/${part}/${title}.xml`),
    target: ctx.local(part, `${title}.xml`),
    what: `${part}/${title}.xml`,
    optional: true,
  });
  if (xml === null) return undefined;

  let entries: ParsedTitle;
  try {
    entries = await parseTitle(
      xml,
      title === "title" ? part : `${part}/${title}`
    );
  } catch (e) {
    ctx.fail(`${part}/${title}.xml`, "", String(e));
    return undefined;
  }

  const partPath = ctx.local(part);
  if (spec.json) {
    await writeFileIfChanged(
      join(partPath, "title.json"),
      JSON.stringify(entries, null, 2)
    );
  }

  const listing = spec.skipByStem ? await listDir(partPath) : undefined;
  // local file name per entry, for the index; written even if the run stops
  const savedNames: { [fileName: string]: string } = {};
  try {
    for (const fileName in entries) {
      const entry = entries[fileName];
      const saved = await getFigure(
        ctx,
        {
          url: figureUrl(ctx, part, entry),
          dir: partPath,
          baseName: fileName,
          type: entry.type,
          what: `${ctx.manualId} ${part} ${fileName} as ${entry.type}`,
          stem: spec.skipByStem ? entry.fig : undefined,
        },
        listing
      );
      if (saved) {
        savedNames[fileName] = saved;
        listing?.push(saved);
      }
    }
  } finally {
    await writeFileIfChanged(
      join(partPath, spec.indexFile),
      buildIndexTsv(entries, savedNames)
    );
  }
  return { xml, entries };
}

/** Production dates (YYYYMM) to fetch per-date files for. */
async function selectDates(
  ctx: EwdContext,
  manual: Manual,
  titleXmls: string[]
): Promise<string[]> {
  if (manual.prodDate) {
    console.log(
      `Using production date ${manual.prodDate} from the command line`
    );
    return [manual.prodDate];
  }

  const candidates = [
    ...new Set(titleXmls.flatMap((x) => titleTermDates(x))),
  ].sort();
  console.log(
    `Production dates in the title indexes: ${
      candidates.join(", ") || "none"
    }; checking which have data...`
  );
  const found: string[] = [];
  for (const date of candidates) {
    const root = await getFile(ctx, {
      url: ctx.ewdUrl(`contents/tree/${date}/tree-root.xml`),
      target: ctx.local("tree", date, "tree-root.xml"),
      what: `tree ${date}/tree-root.xml`,
      optional: true,
    });
    if (root) found.push(date);
  }
  if (found.length > 0) {
    console.log(`Production dates with data: ${found.join(", ")}`);
  } else {
    console.log(
      `No production-date folders found. Pass one with -m ${manual.id}@YYYYMM (the date shown in the TIS EWD viewer).`
    );
  }
  return found;
}

interface DateData {
  date: string;
  areas?: Map<string, string[]>;
  pins?: Map<string, Map<string, string[]>>;
  locations?: Map<string, string[]>;
}

const MODELS_HINT =
  "(the TIS viewer may also look under .../models/{car type}/, which this tool can't determine)";

/** Parse a downloaded file, recording a failure instead of throwing. */
function tryParse<T>(
  ctx: EwdContext,
  what: string,
  xml: string | null,
  parse: (xml: string) => T
): T | undefined {
  if (xml === null) return undefined;
  try {
    return parse(xml);
  } catch (e) {
    ctx.fail(what, "", `unreadable XML: ${e}`);
    return undefined;
  }
}

/** Trees, sysrefs, locrefs and fuse list for one production date. */
async function downloadDateData(
  ctx: EwdContext,
  date: string,
  required: boolean
): Promise<DateData> {
  const trees = await downloadTrees(ctx, date, required);

  const perDateXml = async (rel: string, localDir: string) => {
    const name = rel.slice(rel.lastIndexOf("/") + 1);
    const xml = await getText(ctx, {
      url: ctx.ewdUrl(rel),
      target: ctx.local(localDir, name),
      what: `${localDir}/${name}`,
    });
    if (xml === null) console.log(`${rel} unavailable ${MODELS_HINT}`);
    return xml;
  };

  const sysrefs = await perDateXml(
    `contents/connector/sysrefs-${date}.xml`,
    "connector"
  );
  const locrefs = await perDateXml(
    `contents/connector/locrefs-${date}.xml`,
    "connector"
  );
  const ps = await perDateXml(`contents/loads/ps-${date}.xml`, "fuselist");

  const fuses = tryParse(ctx, `fuselist/ps-${date}.xml`, ps, parseLoadList);
  if (fuses) {
    await writeFileIfChanged(
      ctx.local("fuselist", `fuses-${date}.tsv`),
      buildFuseTsv(fuses)
    );
    console.log(`fuselist ${date}: ${fuses.length} fuses`);
  }

  return {
    date,
    areas: trees?.connectorAreas,
    pins: tryParse(ctx, `connector/sysrefs-${date}.xml`, sysrefs, parseSysRefs),
    locations: tryParse(
      ctx,
      `connector/locrefs-${date}.xml`,
      locrefs,
      parseLocRefs
    ),
  };
}

/** Fill `savedFigs` with connector drawings already on disk. */
async function scanSavedConnectorFigures(
  ctx: EwdContext,
  items: CodedItem[],
  savedFigs: Map<string, string>
) {
  for (const it of items) {
    if (!it.fig || savedFigs.has(it.fig)) continue;
    for (const ext of candidateExtensions("svgz")) {
      const name = `${safeName(it.fig)}.${ext}`;
      if (await nonEmptyFileExists(ctx.local("connector", "fig", name))) {
        savedFigs.set(it.fig, `connector/fig/${name}`);
        break;
      }
    }
  }
}

export default async function downloadEWD(
  manualData: Manual,
  path: string,
  page?: EwdPage
) {
  const ctx = new EwdContext(manualData.id, path);
  try {
    await runEWD(ctx, manualData, page);
  } finally {
    await writeFailures(ctx);
  }
}

async function runEWD(ctx: EwdContext, manualData: Manual, page?: EwdPage) {
  // 1. title-indexed sections and their figures
  const sections: { [part: string]: TitleSection } = {};
  for (const part of TITLE_PARTS) {
    const failuresBefore = ctx.failures.length;
    const section = await downloadTitleSection(ctx, {
      part,
      title: "title",
      indexFile: "index.tsv",
      json: true,
      skipByStem: false,
    });
    if (section) {
      sections[part] = section;
    } else if (ctx.failures.length === failuresBefore) {
      console.log(`Section ${part} not in this manual, skipping`);
    }
  }
  if (Object.keys(sections).length === 0) {
    throw new Error(
      ctx.failures.length === 0
        ? `EWD ${manualData.id} doesn't appear to exist-- are you sure the ID is right?`
        : `Couldn't read any section index of EWD ${manualData.id}: ${ctx.failures[0].error}`
    );
  }

  const systemExtras: string[] = [];
  if (sections.system) {
    for (const title of SYSTEM_EXTRA_TITLES) {
      const extra = await downloadTitleSection(ctx, {
        part: "system",
        title,
        indexFile: `index-${title.replace(/^title-/, "")}.tsv`,
        json: false,
        skipByStem: true,
      });
      if (extra) systemExtras.push(extra.xml);
    }
  }

  // 2. small reference files
  for (const rel of DEFS_FILES) {
    const name = rel.slice(rel.lastIndexOf("/") + 1);
    await getFile(ctx, {
      url: ctx.ewdUrl(rel),
      target: ctx.local("defs", name),
      what: `defs/${name}`,
      optional: true,
    });
  }
  await getFile(ctx, {
    url: ctx.appUrl("xhtml/termdata.xml"),
    target: ctx.local("defs", "termdata.xml"),
    what: "defs/termdata.xml",
    optional: true,
  });

  // 3. connector list (date-independent) and per-date data
  const partsXml = await getText(ctx, {
    url: ctx.ewdUrl("contents/connector/parts.xml"),
    target: ctx.local("connector", "parts.xml"),
    what: "connector/parts.xml",
  });
  await getFile(ctx, {
    url: ctx.ewdUrl("contents/connector/connlist.xml"),
    target: ctx.local("connector", "connlist.xml"),
    what: "connector/connlist.xml",
  });
  const items = tryParse(ctx, "connector/parts.xml", partsXml, parseParts);

  const dates = await selectDates(
    ctx,
    manualData,
    Object.values(sections).map((s) => s.xml)
  );
  const dateData: DateData[] = [];
  for (const date of dates) {
    dateData.push(await downloadDateData(ctx, date, !!manualData.prodDate));
  }

  // 4. connector drawings; indexes and by-code copies even if the run stops
  if (items) {
    const systemNames = new Map<string, string>();
    for (const xml of [sections.system?.xml, ...systemExtras]) {
      if (!xml) continue;
      titleNameCodes(xml).forEach((name, code) => {
        if (!systemNames.has(code)) systemNames.set(code, name);
      });
    }
    // routing code (WR003) -> readable routing figure title, e.g.
    // "EG - Position of Parts (2GR-FKS) (2GRFKSL-P3)" (its file name without
    // the whitespace rule)
    const locationNames = new Map<string, string>();
    for (const [key, entry] of Object.entries(
      sections.routing?.entries ?? {}
    )) {
      if (entry.code && !locationNames.has(entry.code)) {
        locationNames.set(entry.code, displayTitleForKey(key, entry));
      }
    }

    const savedFigs = new Map<string, string>();
    await scanSavedConnectorFigures(ctx, items, savedFigs);
    try {
      await downloadConnectorFigures(ctx, items, savedFigs);
    } finally {
      const indexes =
        dateData.length > 0 ? dateData : [{ date: "" } as DateData];
      for (const d of indexes) {
        const file = d.date ? `index-${d.date}.tsv` : "index.tsv";
        await writeFileIfChanged(
          ctx.local("connector", file),
          buildConnectorIndexTsv(items, {
            areas: d.areas,
            locations: d.locations,
            pins: d.pins,
            locationNames,
            systemNames,
            savedFigs,
          })
        );
        console.log(`connector: wrote ${file} (${items.length} items)`);
      }
      await writeByCodeCopies(ctx, items, savedFigs);
    }
  }

  // 5. introduction pages
  await downloadIntro(ctx, page);
}
