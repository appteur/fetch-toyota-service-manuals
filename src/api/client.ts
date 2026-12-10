import axios, { AxiosResponse } from "axios";
import { wrapper } from "axios-cookiejar-support";
import { CookieJar } from "tough-cookie";

/**
 * Cookie store for runs without a browser (--list, email/password login).
 * Once a browser page exists, routeClientThroughBrowser makes the browser
 * context the only cookie store and the jar is no longer used.
 */
export const jar = new CookieJar();

export const client = wrapper(
  axios.create({
    jar,
    baseURL: "https://techinfo.toyota.com/t3Portal/external/en/",
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/101.0.4951.54 Safari/537.36",
      Accept: "text/html, */*; q=0.01",
      "Accept-Language": "en-US,en;q=0.05",
      "Accept-Encoding": "gzip, deflate, br",
      Origin: "https://techinfo.toyota.com",
      Connection: "keep-alive",
      Referer: "https://techinfo.toyota.com/",
      "Sec-Fetch-Dest": "empty",
      "Sec-Fetch-Mode": "cors",
      "Sec-Fetch-Site": "cross-site",
      "Sec-GPC": "1",
    },
  })
);

/**
 * The URL a client response ended at after redirects. Both the Node http
 * adapter (follow-redirects) and the browser adapter report it as
 * request.res.responseUrl.
 */
export function responseFinalUrl(
  res: AxiosResponse | undefined
): string | undefined {
  const url = (res?.request as { res?: { responseUrl?: unknown } } | undefined)
    ?.res?.responseUrl;
  return typeof url === "string" ? url : undefined;
}
