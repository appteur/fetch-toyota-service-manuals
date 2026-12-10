import { xml2js } from "xml-js";
import { noWhitespace } from "../api/files";

/** Keys xml-js (compact mode) uses for non-element content. */
export const NON_ELEMENT_KEYS = new Set([
  "_attributes",
  "_instruction",
  "_comment",
  "_text",
  "_cdata",
  "_doctype",
  "_declaration",
]);

/** Parse XML text into xml-js compact form (attributes under _attributes). */
export function parseXml(xml: string): any {
  return xml2js(xml.replace(/^﻿/, ""), {
    compact: true,
    trim: true,
    ignoreDoctype: true,
    ignoreDeclaration: true,
    ignoreInstruction: true,
    ignoreComment: true,
  });
}

export function toArray<T>(v: T | T[] | undefined | null): T[] {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : [v];
}

/** Trimmed text of a compact node (xml-js gives an array for mixed content). */
export function textOf(node: any): string | undefined {
  if (!node || typeof node !== "object") return undefined;
  const t = node._text ?? node._cdata;
  if (t === undefined || t === null) return undefined;
  const s = (Array.isArray(t) ? t.join(" ") : String(t)).trim();
  return s.length > 0 ? s : undefined;
}

/** Text of the first child element `tag`, if any. */
export function childText(node: any, tag: string): string | undefined {
  return textOf(toArray<any>(node?.[tag])[0]);
}

/** Trimmed attribute value; undefined when missing or blank. */
export function attr(node: any, name: string): string | undefined {
  const v = node?._attributes?.[name];
  if (v === undefined || v === null) return undefined;
  const s = String(v).trim();
  return s.length > 0 ? s : undefined;
}

/** Every element named `tag` anywhere below `node` (document order per tag). */
export function findAll(node: any, tag: string): any[] {
  const out: any[] = [];
  const walk = (n: any) => {
    if (!n || typeof n !== "object") return;
    for (const key of Object.keys(n)) {
      if (NON_ELEMENT_KEYS.has(key)) continue;
      for (const child of toArray<any>(n[key])) {
        if (!child || typeof child !== "object") continue;
        if (key === tag) out.push(child);
        walk(child);
      }
    }
  };
  walk(node);
  return out;
}

/**
 * Make a string usable as a file name: "/" and ":" become "-", then each run
 * of whitespace (with the dashes touching it) becomes one "-" (noWhitespace).
 */
export function safeName(s: string): string {
  return noWhitespace(s.replace(/\//g, "-").replace(/:/g, "-"));
}
