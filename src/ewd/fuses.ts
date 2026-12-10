import { tsvField } from "../api/files";
import { attr, childText, findAll, parseXml, textOf } from "./xml";

/** One <Fuse> of contents/loads/ps-{date}.xml with its <Block>. */
export interface FuseRow {
  blockCode: string;
  blockName: string;
  fuseCode: string;
  fuseName: string;
  capacity: string;
  type: string;
  /** Names of the systems the fuse feeds. */
  systems: string[];
}

/**
 * Parse <LoadList><Block code><blockname/><Fuse capacity code type><name/>
 * <refs><System code>Name</System>...</refs></Fuse></Block></LoadList>.
 */
export function parseLoadList(xml: string): FuseRow[] {
  const rows: FuseRow[] = [];
  for (const block of findAll(parseXml(xml), "Block")) {
    for (const fuse of findAll(block, "Fuse")) {
      const systems: string[] = [];
      for (const s of findAll(fuse, "System")) {
        const name = textOf(s) ?? attr(s, "code");
        if (name && !systems.includes(name)) systems.push(name);
      }
      rows.push({
        blockCode: attr(block, "code") ?? "",
        blockName: childText(block, "blockname") ?? "",
        fuseCode: attr(fuse, "code") ?? "",
        fuseName: childText(fuse, "name") ?? "",
        capacity: attr(fuse, "capacity") ?? "",
        type: attr(fuse, "type") ?? "",
        systems,
      });
    }
  }
  return rows;
}

export function buildFuseTsv(rows: FuseRow[]): string {
  const out = [
    [
      "block_code",
      "block_name",
      "fuse_code",
      "fuse_name",
      "capacity",
      "type",
      "systems",
    ],
  ];
  for (const r of rows) {
    out.push(
      [
        r.blockCode,
        r.blockName,
        r.fuseCode,
        r.fuseName,
        r.capacity,
        r.type,
        r.systems.join("; "),
      ].map(tsvField)
    );
  }
  return out.map((r) => r.join("\t")).join("\n") + "\n";
}
