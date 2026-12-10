import type { Page, Request, Response } from "playwright";

/** Receives one trace line per request (--trace-requests). */
export type TraceSink = (line: string) => void;

export const stderrTrace: TraceSink = (line) => {
  process.stderr.write(`${line}\n`);
};

/** One request as it is traced: never header or cookie values. */
export interface TracedRequest {
  /** "http" for context-request fetches, "nav" for page navigations. */
  kind: "http" | "nav";
  method: string;
  url: string;
  status?: number;
  /** Where the request ended (after redirects) or, for a redirect hop, its Location. */
  finalUrl?: string;
  /** Names of the cookies the response set. */
  setCookies?: string[];
  /** Why the request failed, when it got no response. */
  error?: string;
}

export function formatTraceLine(t: TracedRequest): string {
  let line = `[trace] ${t.kind} ${t.method} ${t.url} -> `;
  if (t.error !== undefined) return `${line}failed: ${t.error}`;
  line += String(t.status);
  if (t.finalUrl && t.finalUrl !== t.url) line += ` => ${t.finalUrl}`;
  if (t.setCookies && t.setCookies.length > 0) {
    line += ` set-cookie: ${t.setCookies.join(", ")}`;
  }
  return line;
}

/** The cookie names (never the values) of a response's Set-Cookie headers. */
export function setCookieNames(
  headers: ReadonlyArray<{ name: string; value: string }>
): string[] {
  return headers
    .filter((h) => h.name.toLowerCase() === "set-cookie")
    .map((h) => h.value.split(";")[0].split("=")[0].trim())
    .filter((n) => n !== "");
}

/** The parts of a Playwright page navigation tracing uses. */
export type TracedPage = Pick<Page, "on" | "mainFrame">;

function isMainFrameNavigation(page: TracedPage, req: Request): boolean {
  return req.isNavigationRequest() && req.frame() === page.mainFrame();
}

async function traceNavigationResponse(r: Response): Promise<TracedRequest> {
  const req = r.request();
  const headers = await r.headersArray().catch(() => []);
  const location = headers.find((h) => h.name.toLowerCase() === "location");
  let finalUrl = r.url();
  if (location && r.status() >= 300 && r.status() < 400) {
    try {
      finalUrl = new URL(location.value, r.url()).toString();
    } catch {
      finalUrl = location.value;
    }
  }
  return {
    kind: "nav",
    method: req.method(),
    url: r.url(),
    status: r.status(),
    finalUrl,
    setCookies: setCookieNames(headers),
  };
}

/**
 * Trace every main-frame document response of `page` (each redirect hop is
 * its own line) and every failed main-frame navigation, in event order.
 */
export function traceNavigations(page: TracedPage, sink: TraceSink): void {
  // reading response headers is async: chain the lines so they keep the
  // order of the events
  let chain: Promise<void> = Promise.resolve();
  const emit = (traced: Promise<TracedRequest>) => {
    chain = chain
      .then(() => traced)
      .then((t) => sink(formatTraceLine(t)))
      .catch(() => undefined);
  };
  page.on("response", (r) => {
    if (!isMainFrameNavigation(page, r.request())) return;
    emit(traceNavigationResponse(r));
  });
  page.on("requestfailed", (req) => {
    if (!isMainFrameNavigation(page, req)) return;
    emit(
      Promise.resolve({
        kind: "nav",
        method: req.method(),
        url: req.url(),
        error: req.failure()?.errorText ?? "unknown error",
      })
    );
  });
}
