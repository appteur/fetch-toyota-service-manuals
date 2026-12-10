import { EwdContext, getText } from "./fetch";
import { attr, childText, NON_ELEMENT_KEYS, parseXml, toArray } from "./xml";

/** A `<book file="T" id="...">`: its content is in a separate tree-{id}.xml. */
export interface TreeFileRef {
  id: string;
  /** The book's own <name>, e.g. "Wire". */
  name?: string;
  /** <name> of the enclosing book, e.g. "Engine Compartment". */
  parentName?: string;
}

export interface ParsedTree {
  /** <root id="..."> entries (tree-root.xml). */
  roots: string[];
  /** Books stored in their own tree file. */
  files: TreeFileRef[];
  /** <note code="..."> entries, e.g. connectors listed in a wire tree. */
  noteCodes: string[];
}

/** Parse one EWD tree XML (tree-root.xml or tree-{id}.xml). */
export function parseTree(xml: string): ParsedTree {
  const out: ParsedTree = { roots: [], files: [], noteCodes: [] };
  const walk = (node: any, enclosingBook?: string) => {
    if (!node || typeof node !== "object") return;
    for (const key of Object.keys(node)) {
      if (NON_ELEMENT_KEYS.has(key)) continue;
      for (const child of toArray<any>(node[key])) {
        if (!child || typeof child !== "object") continue;
        let nextBook = enclosingBook;
        if (key === "root") {
          const id = attr(child, "id");
          if (id) out.roots.push(id);
        } else if (key === "book") {
          const id = attr(child, "id");
          const name = childText(child, "name");
          if (id && attr(child, "file") === "T") {
            out.files.push({ id, name, parentName: enclosingBook });
          }
          nextBook = name ?? enclosingBook;
        } else if (key === "note") {
          const code = attr(child, "code");
          if (code) out.noteCodes.push(code);
        }
        walk(child, nextBook);
      }
    }
  };
  walk(parseXml(xml));
  return out;
}

export interface TreeData {
  /**
   * Connector code as written in the trees ("T4", "B1-A") -> area names from
   * the connector list tree, e.g. ["Engine Compartment"].
   */
  connectorAreas: Map<string, string[]>;
}

interface QueuedTree {
  id: string;
  /** tree-root <root id> this file descends from, e.g. "connlist". */
  rootId: string;
  /** Area label for notes in this file. */
  area?: string;
}

/** Local path segments of a tree file. */
export function treeTarget(date: string, id: string): string[] {
  return ["tree", date, `tree-${id}.xml`];
}

/**
 * Download contents/tree/{date}/tree-root.xml and, recursively and de-duped,
 * every tree-{id}.xml it refers to (<root id> and <book file="T" id>). Raw
 * files are saved under {manual}/tree/{date}/. Returns undefined when
 * tree-root.xml isn't available (a 404 is recorded as a failure only when
 * `required`, i.e. the date was given on the command line).
 */
export async function downloadTrees(
  ctx: EwdContext,
  date: string,
  required = false
): Promise<TreeData | undefined> {
  const rootXml = await getText(ctx, {
    url: ctx.ewdUrl(`contents/tree/${date}/tree-root.xml`),
    target: ctx.local(...treeTarget(date, "root")),
    what: `tree ${date}/tree-root.xml`,
    optional: !required,
  });
  if (rootXml === null) return undefined;

  const connectorAreas = new Map<string, string[]>();
  const seen = new Set<string>(["root"]);
  const queue: QueuedTree[] = [];
  for (const id of parseTree(rootXml).roots) {
    if (seen.has(id)) continue;
    seen.add(id);
    queue.push({ id, rootId: id });
  }

  while (queue.length > 0) {
    const item = queue.shift()!;
    const xml = await getText(ctx, {
      url: ctx.ewdUrl(`contents/tree/${date}/tree-${item.id}.xml`),
      target: ctx.local(...treeTarget(date, item.id)),
      what: `tree ${date}/tree-${item.id}.xml`,
    });
    if (xml === null) continue;

    let parsed: ParsedTree;
    try {
      parsed = parseTree(xml);
    } catch (e) {
      ctx.fail(`tree ${date}/tree-${item.id}.xml`, "", `unreadable XML: ${e}`);
      continue;
    }

    for (const ref of parsed.files) {
      if (seen.has(ref.id)) continue;
      seen.add(ref.id);
      queue.push({
        id: ref.id,
        rootId: item.rootId,
        area: ref.parentName ?? ref.name ?? item.area,
      });
    }

    if (item.rootId === "connlist" && item.area) {
      for (const code of parsed.noteCodes) {
        const areas = connectorAreas.get(code) ?? [];
        if (!areas.includes(item.area)) areas.push(item.area);
        connectorAreas.set(code, areas);
      }
    }
  }

  console.log(
    `tree ${date}: ${seen.size} tree file(s) referenced, ${connectorAreas.size} connector code(s) placed in areas`
  );
  return { connectorAreas };
}
