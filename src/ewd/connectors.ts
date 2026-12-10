import { copyFile, mkdir } from "fs/promises";
import { join } from "path";
import { nonEmptyFileExists, produceFileAtomic, tsvField } from "../api/files";
import { EwdContext, getFigure, getFile } from "./fetch";
import { attr, childText, findAll, parseXml, safeName } from "./xml";

/** One <CodedItem> of contents/connector/parts.xml. */
export interface CodedItem {
  code: string;
  /** e.g. "A"/"B" when one code has variants (B1-A, B1-B). */
  subcode?: string;
  /** conn, gp, jb, jbc, rb, sp, w2w */
  type: string;
  name: string;
  fig?: string;
  figPos?: string;
  partNo?: string;
  color?: string;
  spec?: string;
}

/**
 * Join key shared by parts.xml, sysrefs-*.xml and locrefs-*.xml: all three
 * carry code + subcode attributes on the item, e.g. ("B1", "A").
 */
export function refKey(code: string, subcode?: string): string {
  return `${code}\u0000${subcode ?? ""}`;
}

/**
 * Code as shown in the viewer and in the tree files (<note code="B1-A">):
 * "{code}-{subcode}" when there is a subcode, else the code.
 */
export function displayCode(item: { code: string; subcode?: string }): string {
  return item.subcode ? `${item.code}-${item.subcode}` : item.code;
}

export function parseParts(xml: string): CodedItem[] {
  const items: CodedItem[] = [];
  for (const n of findAll(parseXml(xml), "CodedItem")) {
    const code = attr(n, "code");
    if (!code) continue;
    items.push({
      code,
      subcode: attr(n, "subcode"),
      type: attr(n, "type") ?? "",
      name: childText(n, "name") ?? "",
      fig: childText(n, "fig"),
      figPos: childText(n, "fig-pos"),
      partNo: childText(n, "partNo"),
      color: childText(n, "color"),
      spec: childText(n, "spec"),
    });
  }
  return items;
}

/** sysrefs-{date}.xml: item key -> pin number -> system codes. */
export function parseSysRefs(xml: string): Map<string, Map<string, string[]>> {
  const out = new Map<string, Map<string, string[]>>();
  for (const c of findAll(parseXml(xml), "connector")) {
    const code = attr(c, "code");
    if (!code) continue;
    const key = refKey(code, attr(c, "subcode"));
    const pins = out.get(key) ?? new Map<string, string[]>();
    for (const pin of findAll(c, "pin")) {
      const no = attr(pin, "no");
      if (!no) continue;
      const systems = pins.get(no) ?? [];
      for (const s of findAll(pin, "system")) {
        const sc = attr(s, "code");
        if (sc && !systems.includes(sc)) systems.push(sc);
      }
      pins.set(no, systems);
    }
    out.set(key, pins);
  }
  return out;
}

/** locrefs-{date}.xml: item key -> location (routing) codes, e.g. WR003. */
export function parseLocRefs(xml: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const c of findAll(parseXml(xml), "connector")) {
    const code = attr(c, "code");
    if (!code) continue;
    const key = refKey(code, attr(c, "subcode"));
    const locs = out.get(key) ?? [];
    for (const l of findAll(c, "location")) {
      const lc = attr(l, "code");
      if (lc && !locs.includes(lc)) locs.push(lc);
    }
    out.set(key, locs);
  }
  return out;
}

/** Numeric pin order ("2" before "10"); non-numeric pins sort naturally. */
export function comparePins(a: string, b: string): number {
  return a.localeCompare(b, "en", { numeric: true });
}

/**
 * "1: Sys A, Sys B | 2: Sys C" with system codes replaced by names (the code
 * itself when no name is known). Pins listed without any system
 * (<pin no="5"/>) are left out.
 */
export function formatPins(
  pins: Map<string, string[]> | undefined,
  systemNames: Map<string, string>
): string {
  if (!pins) return "";
  return [...pins.keys()]
    .filter((no) => pins.get(no)!.length > 0)
    .sort(comparePins)
    .map((no) => {
      const names: string[] = [];
      for (const code of pins.get(no)!) {
        const name = systemNames.get(code) ?? code;
        if (!names.includes(name)) names.push(name);
      }
      return `${no}: ${names.join(", ")}`;
    })
    .join(" | ");
}

export interface ConnectorIndexData {
  /** Tree area names keyed by display code ("T4", "B1-A"). */
  areas?: Map<string, string[]>;
  /** locrefs: item key -> routing codes. */
  locations?: Map<string, string[]>;
  /** sysrefs: item key -> pin -> system codes. */
  pins?: Map<string, Map<string, string[]>>;
  /** Routing code (WR003) -> routing figure title. */
  locationNames: Map<string, string>;
  /** System code (SYS034) -> system name. */
  systemNames: Map<string, string>;
  /** fig stem -> saved path relative to the manual folder. */
  savedFigs: Map<string, string>;
}

export function buildConnectorIndexTsv(
  items: CodedItem[],
  d: ConnectorIndexData
): string {
  const rows = [
    [
      "code",
      "type",
      "name",
      "partNo",
      "color",
      "spec",
      "fig",
      "drawing",
      "areas",
      "locations",
      "pins_systems",
    ],
  ];
  for (const it of items) {
    const key = refKey(it.code, it.subcode);
    const dc = displayCode(it);
    const locations = (d.locations?.get(key) ?? []).map(
      (c) => d.locationNames.get(c) ?? c
    );
    rows.push(
      [
        dc,
        it.type,
        it.name,
        it.partNo,
        it.color,
        it.spec,
        it.fig,
        it.fig ? d.savedFigs.get(it.fig) : undefined,
        (d.areas?.get(dc) ?? []).join("; "),
        locations.join("; "),
        formatPins(d.pins?.get(key), d.systemNames),
      ].map(tsvField)
    );
  }
  return rows.map((r) => r.join("\t")).join("\n") + "\n";
}

/**
 * Download every distinct connector drawing (contents/connector/fig/{fig}.svgz)
 * into {manual}/connector/fig/. `savedFigs` (fig stem -> path relative to the
 * manual folder) is filled as files are found or saved, so callers can use
 * it even when the run stops part-way.
 */
export async function downloadConnectorFigures(
  ctx: EwdContext,
  items: CodedItem[],
  savedFigs: Map<string, string>
) {
  const figs = [
    ...new Set(items.map((i) => i.fig).filter((f): f is string => !!f)),
  ];
  console.log(`connector: ${figs.length} distinct drawings`);
  const dir = ctx.local("connector", "fig");
  for (const fig of figs) {
    const saved = await getFigure(ctx, {
      url: ctx.ewdUrl(`contents/connector/fig/${fig}.svgz`),
      dir,
      baseName: safeName(fig),
      type: "svgz",
      what: `connector drawing ${fig}`,
    });
    if (saved) savedFigs.set(fig, `connector/fig/${saved}`);
  }

  const figPos = [
    ...new Set(items.map((i) => i.figPos).filter((f): f is string => !!f)),
  ];
  if (figPos.length > 0) {
    console.log(`connector: ${figPos.length} connector position images`);
  }
  for (const pos of figPos) {
    await getFile(ctx, {
      url: ctx.ewdUrl(`contents/routing/fig-pos/${pos}.png`),
      target: ctx.local("connector", "fig-pos", `${safeName(pos)}.png`),
      what: `connector position image ${pos}`,
    });
  }
}

/** File name of a connector's copy in connector/by-code/ (without extension). */
export function byCodeBaseName(it: CodedItem): string {
  const partNo = it.partNo && it.partNo !== "-" ? ` (${it.partNo})` : "";
  const name = it.name ? ` - ${it.name}` : "";
  return safeName(`${displayCode(it)}${name}${partNo}`);
}

/**
 * Copy each connector's saved drawing to connector/by-code/
 * "{code}-{name}-({partNo}).svg", whitespace in the name replaced as by
 * safeName (local copies, no requests).
 */
export async function writeByCodeCopies(
  ctx: EwdContext,
  items: CodedItem[],
  savedFigs: Map<string, string>
): Promise<number> {
  const dir = ctx.local("connector", "by-code");
  let made = 0;
  for (const it of items) {
    const rel = it.fig ? savedFigs.get(it.fig) : undefined;
    if (!rel) continue;
    const ext = rel.slice(rel.lastIndexOf(".") + 1);
    const target = join(dir, `${byCodeBaseName(it)}.${ext}`);
    if (await nonEmptyFileExists(target)) continue;
    await mkdir(dir, { recursive: true });
    await produceFileAtomic(target, (tmp) => copyFile(ctx.local(rel), tmp));
    made++;
  }
  if (made > 0) console.log(`connector: ${made} new copies in by-code/`);
  return made;
}
