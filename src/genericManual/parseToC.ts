import { xml2js } from "xml-js";

export interface ParsedToC {
  [itemOrFolderName: string]: ParsedToC | string;
}

/**
 * A <tocdata> element as parsed by xml-js (compact mode). Known attributes are
 * fromyear/toyear; any other attribute present is kept as-is.
 */
export interface ToCData {
  _attributes?: {
    fromyear?: string;
    toyear?: string;
    [attribute: string]: string | undefined;
  };
}

interface ItemElement {
  item?: ItemElement | ItemElement[];
  tocdata?: ToCData | ToCData[];
  name?: {
    _text?: string;
    _cdata?: string;
  };
  _attributes?: {
    href?: string;
  };
}

/** One folder above a page in the ToC. */
export interface ToCAncestor {
  name: string;
  href: string;
  /** Attributes of this folder's tocdata, if it has any. */
  tocdata?: Record<string, string>;
}

/** One downloadable page (leaf) of the ToC. */
export interface ToCPage {
  /** Folder names from the top of the book down to the page's parent. */
  path: string[];
  title: string;
  href: string;
  /** Folder chain matching `path`, with hrefs and tocdata. */
  ancestors: ToCAncestor[];
  /** Attributes of the page's own tocdata, if it has any. */
  tocdata?: Record<string, string>;
}

function parseBook(tocXml: string): ItemElement[] {
  const xmlobj = xml2js(tocXml, {
    compact: true,
    trim: true,
    ignoreDoctype: true,
    ignoreDeclaration: true,
  });

  // @ts-ignore - compact xml parsing doesn't seem to be typed
  const xmltoc = xmlobj.xmltoc;
  if (!xmltoc) {
    throw new Error("toc.xml has no <xmltoc> root element");
  }

  const bookItems: ItemElement | ItemElement[] | undefined = xmltoc.item;
  if (!bookItems) return [];
  return Array.isArray(bookItems) ? bookItems : [bookItems];
}

/**
 * Every page in the ToC, in document order, after the optional model-year
 * filter. Pages are not de-duplicated.
 */
export function parseToCPages(tocXml: string, modelYear?: number): ToCPage[] {
  const pages: ToCPage[] = [];
  for (const item of parseBook(tocXml)) {
    pages.push(...getItemPages(item, [], modelYear));
  }
  return pages;
}

/** Nested { folder: { page: href } } tree of the given pages (last duplicate wins). */
export function buildToCTree(
  pages: { path: string[]; title: string; href: string }[]
): ParsedToC {
  const toc: ParsedToC = {};
  for (const p of pages) {
    const itemDest = recursivelyAccessObject(p.path, toc);
    itemDest[p.title] = p.href;
  }
  return toc;
}

export default function parseToC(
  tocXml: string,
  modelYear?: number
): ParsedToC {
  return buildToCTree(parseToCPages(tocXml, modelYear));
}

function tocdataIsApplicable(tocdata: ToCData, year: number): boolean {
  if (!tocdata) {
    return true;
  }

  const fromYear = parseInt(tocdata._attributes?.fromyear as string);
  const toYear = parseInt(tocdata._attributes?.toyear as string);

  return year >= fromYear && year <= toYear;
}

function itemName(item: ItemElement): string {
  return item.name?._text ?? item.name?._cdata ?? "";
}

/** tocdata attributes as a plain record, or undefined if there are none. */
function tocdataAttributes(
  tocdata: ToCData | undefined
): Record<string, string> | undefined {
  const attrs = tocdata?._attributes;
  if (!attrs) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined) out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * An item's own tocdata. When an item has several <tocdata> elements, the
 * first one describes the item itself (see the year filter below).
 */
function ownToCData(item: ItemElement): ToCData | undefined {
  if (!item.tocdata) return undefined;
  return Array.isArray(item.tocdata) ? item.tocdata[0] : item.tocdata;
}

/**
 * tocdata a parent hands to its idx-th child: when the parent carries one
 * <tocdata> for itself plus exactly one per child, tocdata[idx + 1] is the
 * child's (the same mapping the year filter uses).
 */
function childToCData(
  parent: ItemElement,
  childCount: number,
  idx: number
): ToCData | undefined {
  if (!Array.isArray(parent.tocdata)) return undefined;
  if (parent.tocdata.length - 1 !== childCount) return undefined;
  return parent.tocdata[idx + 1];
}

function getItemPages(
  item: ItemElement,
  ancestors: ToCAncestor[],
  year?: number,
  assignedToCData?: ToCData
): ToCPage[] {
  const children: ItemElement[] =
    item.item === undefined
      ? []
      : Array.isArray(item.item)
      ? item.item
      : [item.item];
  // indexes (into children) still applicable after the year filter
  let keptIdx = children.map((_, idx) => idx);
  const name = itemName(item);

  // VERY CAREFULLY check tocdata and remove pages that don't apply to specified year
  if (year && item.tocdata) {
    // if it's not an array
    if (!Array.isArray(item.tocdata)) {
      // and it's not applicable
      if (!tocdataIsApplicable(item.tocdata, year)) {
        // return
        console.log(
          `Skipping page ${name} (solo) and its children because it's not applicable to year ${year}.`
        );
        return [];
      }
    } else {
      // it's an array
      // item.tocdata[0] is for item, item.tocdata[1] is for item.item, etc.
      const itemtocdata = item.tocdata[0]; // equivalent of item.tocdata
      const subitemtocdatas = item.tocdata.slice(1); // equivalent of item.item[0].tocdata

      // first, check if the item is applicable
      if (!tocdataIsApplicable(itemtocdata, year)) {
        // if it's not applicable, stop
        console.log(
          `Skipping page ${name} (array) and its children because it's not applicable to year ${year}.`
        );
        return [];
      }

      // if so, check which children are applicable.
      // but, if subitemtocdatas.length = 1, then we can just check if it's applicable
      if (subitemtocdatas.length === 1) {
        if (!tocdataIsApplicable(subitemtocdatas[0], year)) {
          console.log(
            `Skipping page ${name} (sub-single) and its children because it's not applicable to year ${year}.`
          );
          return [];
        }
      } else if (children.length > 0) {
        // if there are multiple subitems, we need to check which ones are applicable
        // item.item[0] should coorespond to subitemtocdatas[0], etc.
        keptIdx = keptIdx.filter((idx) =>
          tocdataIsApplicable(subitemtocdatas[idx], year)
        );

        const skippedItemCount = subitemtocdatas.length - keptIdx.length;

        // if there are no applicable subitems, stop
        if (keptIdx.length === 0) {
          console.log(
            `Skipping page ${name} (sub-array) and its children because it's not applicable to year ${year}.`
          );
          return [];
        } else if (skippedItemCount > 0) {
          console.log(
            `Skipping ${skippedItemCount} pages below ${name} because they're not applicable to year ${year}.`
          );
        }
      }
    }
  }

  const tocdata = tocdataAttributes(ownToCData(item) ?? assignedToCData);
  const href = item._attributes?.href ?? "";

  // if we are on a leaf node
  if (children.length === 0) {
    return [
      {
        path: ancestors.map((a) => a.name),
        title: name,
        href,
        ancestors,
        tocdata,
      },
    ];
  }

  // otherwise recurse into the (applicable) children
  const self: ToCAncestor = { name, href, tocdata };
  const pages: ToCPage[] = [];
  for (const idx of keptIdx) {
    pages.push(
      ...getItemPages(
        children[idx],
        [...ancestors, self],
        year,
        childToCData(item, children.length, idx)
      )
    );
  }
  return pages;
}

function recursivelyAccessObject(
  keys: string[],
  obj: { [any: string]: any }
): { [any: string]: string } {
  if (keys.length === 0) {
    return obj;
  }

  if (!obj[keys[0]] || typeof obj[keys[0]] === "string") {
    obj[keys[0]] = {};
  }

  if (keys.length <= 1) {
    return obj[keys[0]];
  }

  return recursivelyAccessObject(keys.slice(1), obj[keys[0]]);
}
