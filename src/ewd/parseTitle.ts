import {
  attr,
  NON_ELEMENT_KEYS,
  parseXml,
  safeName,
  textOf,
  toArray,
} from "./xml";

/**
 * One downloadable figure listed in an EWD section's title.xml.
 *
 * The file lives at
 * https://techinfo.toyota.com/t3Portal/external/en/ewdappu/{manual ID}/ewd/contents/{part}/pdf/{fig}.pdf
 * when type is "pdf", and at .../contents/{part}/fig/{fig}.{type} for every other type.
 */
export interface TitleEntry {
  /** XML element the entry came from, e.g. "System", "Routing". */
  element: string;
  /** File stem from <fig>, e.g. "TMCMadeHBM20AFKS-B-P1" or "55". */
  fig: string;
  /** File type from <fig type="...">, e.g. "pdf", "svgz". */
  type: string;
  /** Code from <name code="...">, when present. */
  code?: string;
  /**
   * Grouping attribute of the element: `section` (e.g. <Routing section="EG">,
   * an area such as engine compartment) or `sc` (e.g. <System sc="AS">, a
   * system group); for <Relay> entries, which have neither, its `type`
   * (location / object / inner). Used as a file name prefix so same-named
   * entries in different areas stay distinct.
   */
  group?: string;
  /**
   * Title text (or fallback) before sanitising into a file name. For <Relay>
   * entries a <spec> (e.g. "Double Cab") is appended in parentheses.
   */
  name: string;
}

/**
 * ParsedTitle maps a filesystem-safe document title (used as the local file
 * name, without extension) to the figure it refers to.
 */
export interface ParsedTitle {
  [documentTitle: string]: TitleEntry;
}

/**
 * Readable title of an entry, "{group} - {name} ({fig})" (or
 * "({fig} {type})" when `withType`) with "/" and ":" replaced by "-". Its
 * safeName is the entry's ParsedTitle key (and file name).
 */
export function entryDisplayTitle(
  entry: Pick<TitleEntry, "group" | "name" | "fig" | "type">,
  withType = false
): string {
  const prefix = entry.group ? `${entry.group} - ` : "";
  const fig = withType ? `${entry.fig} ${entry.type}` : entry.fig;
  return `${prefix}${entry.name} (${fig})`.replace(/[\/:]/g, "-");
}

/**
 * Readable title for a ParsedTitle key: the entryDisplayTitle whose safeName
 * is `key` (the "({fig} {type})" form for a second format of the same figure).
 */
export function displayTitleForKey(key: string, entry: TitleEntry): string {
  const plain = entryDisplayTitle(entry);
  return safeName(plain) === key ? plain : entryDisplayTitle(entry, true);
}

/**
 * Parses an EWD title.xml. Every child element of <TitleList> is considered,
 * whatever its tag (System, Routing, Overall, Relay, ...);
 * entries without a <fig> text are ignored. Any fig type is accepted.
 *
 * @param titleXml raw title.xml text
 * @param label used in the summary log line, e.g. the section name
 */
export default async function parseTitle(
  titleXml: string,
  label = "title"
): Promise<ParsedTitle> {
  const xmlobj: any = parseXml(titleXml);

  const titleList = xmlobj && xmlobj.TitleList;
  if (!titleList || typeof titleList !== "object") {
    throw new Error(`${label}: title.xml has no <TitleList> root element`);
  }

  const parsedTitle: ParsedTitle = {};
  const byType: { [type: string]: number } = {};
  const byElement: { [element: string]: number } = {};
  let skippedNoType = 0;

  for (const element of Object.keys(titleList)) {
    if (NON_ELEMENT_KEYS.has(element)) continue;

    for (const d of toArray<any>(titleList[element])) {
      if (!d || typeof d !== "object") continue;

      // Relay entries (relay/title.xml) have no section/sc: group them by
      // type (location / object / inner) and keep <spec> (e.g. "Double Cab")
      // in the name, since several share a name such as "Body".
      const isRelay = element === "Relay";
      const attrs = d._attributes || {};
      // same rule as before relay support, so existing file names don't change
      const groupRaw = isRelay ? attrs.type : attrs.section ?? attrs.sc;
      const group: string | undefined =
        groupRaw !== undefined && String(groupRaw).trim() !== ""
          ? String(groupRaw).trim()
          : undefined;
      const spec = isRelay ? textOf(toArray<any>(d.spec)[0]) : undefined;

      const name = toArray<any>(d.name)[0];
      const code: string | undefined =
        name && name._attributes && name._attributes.code
          ? String(name._attributes.code)
          : undefined;

      for (const fig of toArray<any>(d.fig)) {
        const figText = textOf(fig);
        if (!figText) continue;

        const type =
          fig._attributes && fig._attributes.type
            ? String(fig._attributes.type).trim()
            : "";
        if (!type) {
          skippedNoType++;
          console.log(
            `${label}: skipping ${element} figure ${figText} because it has no type attribute`
          );
          continue;
        }

        const baseTitle = textOf(name) ?? code ?? figText;
        const title = spec ? `${baseTitle} (${spec})` : baseTitle;
        // include the fig name in case of duplicate names, which seem common
        const parts = { group, name: title, fig: figText, type };
        let key = safeName(entryDisplayTitle(parts));
        if (parsedTitle[key] && parsedTitle[key].type !== type) {
          // same title and stem, different format: keep both
          key = safeName(entryDisplayTitle(parts, true));
        }

        parsedTitle[key] = {
          element,
          fig: figText,
          type,
          code,
          group,
          name: title,
        };
        byType[type] = (byType[type] ?? 0) + 1;
        byElement[element] = (byElement[element] ?? 0) + 1;
      }
    }
  }

  const fmt = (o: { [k: string]: number }) =>
    Object.entries(o)
      .map(([k, n]) => `${k}: ${n}`)
      .join(", ");
  const total = Object.keys(parsedTitle).length;
  console.log(
    `${label}: ${total} entries` +
      (total > 0 ? ` (${fmt(byType)}) [elements: ${fmt(byElement)}]` : "") +
      (skippedNoType > 0 ? `, ${skippedNoType} skipped without a type` : "")
  );

  return parsedTitle;
}

function titleListEntries(titleXml: string): any[] {
  const titleList = parseXml(titleXml)?.TitleList;
  if (!titleList || typeof titleList !== "object") return [];
  const out: any[] = [];
  for (const element of Object.keys(titleList)) {
    if (NON_ELEMENT_KEYS.has(element)) continue;
    for (const d of toArray<any>(titleList[element])) {
      if (d && typeof d === "object") out.push(d);
    }
  }
  return out;
}

/**
 * Map of <name code="..."> to its text for every entry in a title.xml, e.g.
 * "SYS034" -> "Multi Mode 4WD". Entries without a figure are included.
 */
export function titleNameCodes(titleXml: string): Map<string, string> {
  const names = new Map<string, string>();
  for (const d of titleListEntries(titleXml)) {
    for (const name of toArray<any>(d.name)) {
      const code = attr(name, "code");
      const text = textOf(name);
      if (code && text && !names.has(code)) names.set(code, text);
    }
  }
  return names;
}

/** Distinct <term from="YYYYMM"> values in a title.xml (production dates). */
export function titleTermDates(titleXml: string): string[] {
  const dates = new Set<string>();
  for (const d of titleListEntries(titleXml)) {
    for (const term of toArray<any>(d.term)) {
      const from = attr(term, "from");
      if (from && /^\d{6}$/.test(from)) dates.add(from);
    }
  }
  return [...dates].sort();
}
