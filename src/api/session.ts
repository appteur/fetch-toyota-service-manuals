export const SESSION_ENDED_MESSAGE =
  "TIS returned a web page instead of a file — the session probably ended (did you log into TIS in a browser?). Re-run; finished files are kept.";

/** Thrown when TIS serves an HTML (login) page instead of the requested file. */
export class SessionEndedError extends Error {
  constructor(detail?: string) {
    super(
      detail ? `${SESSION_ENDED_MESSAGE} (${detail})` : SESSION_ENDED_MESSAGE
    );
    this.name = "SessionEndedError";
  }
}

const HTML_SNIFF_BYTES = 200;

/**
 * True when a response body is an HTML page rather than the file we asked for:
 * the content-type is text/html, or the first ~200 bytes contain
 * "<!DOCTYPE html" or "<html" (case-insensitive).
 */
export function looksLikeHtml(
  body: Buffer | ArrayBuffer | string,
  contentType?: unknown
): boolean {
  if (typeof contentType === "string" && /text\/html/i.test(contentType)) {
    return true;
  }
  let head: string;
  if (typeof body === "string") {
    head = body.slice(0, HTML_SNIFF_BYTES);
  } else {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
    head = buf.subarray(0, HTML_SNIFF_BYTES).toString("latin1");
  }
  return /<!doctype\s+html|<html/i.test(head);
}
