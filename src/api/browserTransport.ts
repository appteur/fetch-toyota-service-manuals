import axios, {
  AxiosAdapter,
  AxiosError,
  AxiosInstance,
  AxiosRequestConfig,
  AxiosResponse,
} from "axios";
import type { APIRequestContext, APIResponse } from "playwright";
import { Readable } from "stream";
import { client } from "./client";
import { formatTraceLine, setCookieNames, TraceSink } from "./requestTrace";

/**
 * The part of Playwright's APIRequestContext the adapter uses. For
 * `page.context().request` it shares the browser context's cookies, and
 * Set-Cookie headers it receives (on every redirect hop) update them.
 */
export type BrowserRequest = Pick<APIRequestContext, "fetch">;

export interface BrowserTransportOptions {
  /** Receives one line per request (--trace-requests). */
  trace?: TraceSink;
}

/**
 * Make `target` (default: the shared client) send every request through the
 * browser context's request API, so the browser context is the only cookie
 * store: cookies the server sets on a navigation are sent by later client
 * requests and vice versa. The axios cookie jar is detached; it is only read
 * by the Node http agents this adapter never uses.
 */
export function routeClientThroughBrowser(
  request: BrowserRequest,
  options: BrowserTransportOptions = {},
  target: AxiosInstance = client
): void {
  target.defaults.adapter = browserAdapter(request, options);
  target.defaults.jar = undefined;
}

/** Request headers never forwarded: the browser context supplies cookies, Playwright the length. */
const DROPPED_REQUEST_HEADERS = new Set(["cookie", "content-length"]);

/** Response headers never exposed: cookies belong to the browser context. */
const DROPPED_RESPONSE_HEADERS = new Set(["set-cookie"]);

function requestHeaders(
  headers: AxiosRequestConfig["headers"]
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (value === undefined || value === null) continue;
    if (DROPPED_REQUEST_HEADERS.has(name.toLowerCase())) continue;
    out[name] = String(value);
  }
  return out;
}

function requestBody(data: unknown): string | Buffer | undefined {
  if (data === undefined || data === null) return undefined;
  if (typeof data === "string" || Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  // axios' transformRequest has already serialised objects and URLSearchParams
  throw new TypeError(`unsupported request body type: ${typeof data}`);
}

/** The body as axios' Node http adapter would return it. */
function responseData(body: Buffer, config: AxiosRequestConfig): unknown {
  switch (config.responseType) {
    case "arraybuffer":
      return body;
    case "stream":
      return Readable.from([body]);
    default: {
      const encoding = (config.responseEncoding ?? "utf8") as BufferEncoding;
      const text = body.toString(encoding);
      // the http adapter strips a UTF-8 byte order mark
      return encoding === "utf8" || encoding === "utf-8"
        ? text.replace(/^﻿/, "")
        : text;
    }
  }
}

function responseHeaders(headers: { [name: string]: string }) {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!DROPPED_RESPONSE_HEADERS.has(name.toLowerCase())) out[name] = value;
  }
  return out;
}

/**
 * The full request URL, exactly as axios builds it (baseURL, url, params).
 * The bare axios instance has no baseURL, so only the config's own is used.
 */
function requestUrl(config: AxiosRequestConfig): string {
  return axios.getUri(config);
}

/**
 * The transport error for a request that got no response. Only the first line
 * of Playwright's message is kept: its call log lists request headers,
 * including the Cookie header.
 */
function transportError(
  e: unknown,
  config: AxiosRequestConfig,
  request: object
): AxiosError {
  const message = String((e as Error)?.message ?? e).split("\n")[0];
  if (/timed out/i.test(message)) {
    return new AxiosError(
      `timeout of ${config.timeout ?? 0}ms exceeded`,
      AxiosError.ECONNABORTED,
      config,
      request
    );
  }
  return new AxiosError(message, AxiosError.ERR_NETWORK, config, request);
}

/** axios' settle: resolve unless validateStatus rejects the status. */
function settle(response: AxiosResponse): AxiosResponse {
  const { validateStatus } = response.config;
  if (!response.status || !validateStatus || validateStatus(response.status)) {
    return response;
  }
  throw new AxiosError(
    `Request failed with status code ${response.status}`,
    response.status >= 500
      ? AxiosError.ERR_BAD_RESPONSE
      : AxiosError.ERR_BAD_REQUEST,
    response.config,
    response.request,
    response
  );
}

/**
 * An axios adapter that sends requests with Playwright's request API and
 * returns what axios' Node http adapter would: same data types, headers,
 * status handling and errors. The final URL after redirects is reported as
 * request.res.responseUrl, like the http adapter does.
 */
export function browserAdapter(
  request: BrowserRequest,
  options: BrowserTransportOptions = {}
): AxiosAdapter {
  return async (config) => {
    const url = requestUrl(config);
    const method = (config.method ?? "get").toUpperCase();
    const pending = { method, url };

    let res: APIResponse;
    try {
      res = await request.fetch(url, {
        method,
        headers: requestHeaders(config.headers),
        data: requestBody(config.data),
        // axios: 0 = no timeout; Playwright: 0 = no timeout, unset = 30 s
        timeout: config.timeout ?? 0,
        maxRedirects: config.maxRedirects,
        failOnStatusCode: false,
      });
    } catch (e) {
      const error = transportError(e, config, pending);
      options.trace?.(
        formatTraceLine({ kind: "http", method, url, error: error.message })
      );
      throw error;
    }

    try {
      const body = await res.body();
      const finalUrl = res.url();
      options.trace?.(
        formatTraceLine({
          kind: "http",
          method,
          url,
          status: res.status(),
          finalUrl,
          setCookies: setCookieNames(res.headersArray()),
        })
      );
      return settle({
        data: responseData(body, config),
        status: res.status(),
        statusText: res.statusText(),
        headers: responseHeaders(res.headers()),
        config,
        request: { ...pending, res: { responseUrl: finalUrl } },
      });
    } finally {
      await res.dispose().catch(() => undefined);
    }
  };
}
