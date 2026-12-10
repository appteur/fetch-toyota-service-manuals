import type { AxiosInstance } from "axios";
import { client } from "./client";

/**
 * User-Agent of the browser context and every request unless --user-agent
 * overrides it: Safari on macOS, the browser the TIS cookies come from.
 */
export const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0.1 Safari/605.1.15";

/** Send `userAgent` as the User-Agent of every request the client makes. */
export function setClientUserAgent(
  userAgent: string,
  target: AxiosInstance = client
): void {
  // instance headers set in axios.create live at the top level of
  // defaults.headers and win over common/method headers
  (target.defaults.headers as unknown as Record<string, string>)["User-Agent"] =
    userAgent;
}
