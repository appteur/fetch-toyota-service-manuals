import processCLIArgs, {CLIArgs} from "./processCLIArgs";
import login from "./api/login";
import {join, resolve} from "path";
import {mkdir, readFile} from "fs/promises";
import downloadEWD from "./ewd";
import downloadGenericManual from "./genericManual";
import {chromium, Cookie, Page} from "playwright";
import {jar} from "./api/client";
import dayjs from "dayjs";
import {SessionEndedError} from "./api/session";
import {setSessionDebugDir} from "./api/sessionDebug";
import {routeClientThroughBrowser} from "./api/browserTransport";
import {stderrTrace, traceNavigations} from "./api/requestTrace";
import {DEFAULT_USER_AGENT, setClientUserAgent} from "./api/userAgent";
import {copyAccessor, manualDir} from "./manualDir";

export interface Manual {
  type: "em" | "rm" | "bm";
  id: string; // e.g. EM1234
  year?: number; // e.g. 2019
  /** EWD production date (YYYYMM) from EM1234@201711. */
  prodDate?: string;
  raw: string; // e.g. EM1234@2019
}

async function run({
  manual,
  email,
  password,
  headed,
  cookieString,
  filters,
  excludes,
  list,
  userAgent,
  traceRequests,
  outDir,
}: CLIArgs) {
  // sort manuals and make sure that they're valid (ish)
  const ewds: Manual[] = [];
  const genericManuals: Manual[] = [];

  const rawManualIds = new Set(manual.map((m) => m.toUpperCase().trim()));

  console.log("Parsing manual IDs...");
  rawManualIds.forEach((m) => {
    const id = m.includes("@") ? m.split("@")[0] : m;
    const suffix = m.includes("@") ? m.split("@")[1] : undefined;
    // for EWDs, a 6-digit suffix is a production date (YYYYMM), not a year
    const prodDate =
      m.startsWith("EM") && suffix !== undefined && /^\d{6}$/.test(suffix)
        ? suffix
        : undefined;
    const year =
      suffix !== undefined && !prodDate ? parseInt(suffix) : undefined;

    if (prodDate) {
      console.log(
        `Detected an EWD with a production date: ${m} (${prodDate}). Per-date files (trees, connector references, fuse list) will be fetched for that date only.`
      );
    } else if (year && year !== -1) {
      if (isNaN(year)) {
        console.error(`Invalid manual ${m}: the model year must be a number.`);
        process.exit(1);
      } else {
        console.log(
          `Detected a manual with a year: ${m} (${year}). We'll try to download only manual pages that pertain to that year, but can't guarantee that it'll work.`
        );
      }
    }

    switch (m.slice(0, 2).toUpperCase()) {
      case "EM": {
        ewds.push({
          type: "em",
          id,
          year,
          prodDate,
          raw: m,
        });
        return;
      }
      case "RM": {
        genericManuals.push({
          type: "rm",
          id,
          year,
          raw: m,
        });
        return;
      }
      case "BM": {
        genericManuals.push({
          type: "bm",
          id,
          year,
          raw: m,
        });
        return;
      }
      default: {
        console.error(
          `Invalid manual ${m}: manual IDs must start with EM, RM, or BM.`
        );
        process.exit(1);
      }
    }
  });

  // create directories
  const dirPaths: { [manualId: string]: string } = Object.fromEntries(
    [...ewds, ...genericManuals].map((m) => [
      m.id,
      manualDir(outDir, m),
    ])
  );

  try {
    await Promise.all(
      Object.values(dirPaths).map((m) => mkdir(m, {recursive: true}))
    );
  } catch (e: any) {
    if (e.code !== "EEXIST") {
      console.error(`Error creating directory: ${e}`);
      process.exit(1);
    }
  }

  // copy accessor into manuals
  console.log("Copying accessor into manuals...")
  try {
    const accessorHTML = await readFile(join(__dirname, "..", "accessor/index.html"), "utf-8");
    await Promise.all(
      Object.values(dirPaths).map((m) => copyAccessor(m, accessorHTML)));
  } catch (e) {
    console.error("Unable to copy accessor file into manuals.", e)
  }

  // --list only reads toc.xml (via axios), so it never starts a browser
  const browser = list
    ? undefined
    : await (async () => {
        console.log("Setting up Playwright...");
        return chromium.launch({
          headless: !headed,
        });
      })();

  // what came back when the session is found lost is saved here
  setSessionDebugDir(resolve(join(".", "manuals", "_session-debug")));
  const trace = traceRequests ? stderrTrace : undefined;
  if (trace && !browser) {
    console.log("--trace-requests traces browser requests; --list doesn't start a browser, so nothing is traced.");
  }

  // one User-Agent for the browser and every request of the run
  const runUserAgent = userAgent ?? DEFAULT_USER_AGENT;
  setClientUserAgent(runUserAgent);
  console.log(`Using User-Agent: ${runUserAgent}`);

  let transformedCookies: Cookie[] = [];

  if (email && password) {
    console.log("Logging into TIS using email and password...");
    // login and get cookies
    try {
      await login(email, password);
    } catch (e: any) {
      console.log("Error logging in. Please check your username and password.");
      console.log(e.toString());
      return;
    }

    transformedCookies = jar.toJSON().cookies.map((c) => ({
      name: c.key,
      value: c.value,
      domain: "techinfo.toyota.com",
      // for some reason, we have to do this-- otherwise, the iPlanetDirectoryPro
      // cookie isn't sent, which means that the session isn't working
      secure: true,
      sameSite: "None",
      path: c.path,
      httpOnly: false,
      // expires: c.expires ? dayjs(c.expires).unix() : dayjs().add(1, "day").unix()
      expires: dayjs().add(1, "day").unix(),
    }));
  } else if (cookieString) {
    console.log("Using cookies from command line...");

    // parse cookie string
    const cookieStrings = cookieString.split("; ");
    // transform cookie strings into cookie objects
    transformedCookies = cookieStrings.map((c) => {
      const eq = c.indexOf("=");
      const [name, value] = eq === -1 ? [c, ""] : [c.slice(0, eq), c.slice(eq + 1)];
      return {
        name,
        value,
        domain: "techinfo.toyota.com",
        // for some reason, we have to do this-- otherwise, the iPlanetDirectoryPro
        // cookie isn't sent, which means that the session isn't working
        secure: true,
        sameSite: "None",
        path: "/",
        httpOnly: false,
        expires: dayjs().add(1, "day").unix(),
      };
    });

    // only a run without a browser (--list) uses the axios jar; otherwise the
    // browser context is the one cookie store, so the jar stays empty
    if (!browser) {
      transformedCookies.forEach((c) => {
        jar.setCookieSync(
          `${c.name}=${c.value}; Domain=${c.domain}; Path=${c.path}; Expires=${c.expires}; Secure; SameSite=None`,
          "https://techinfo.toyota.com/t3Portal/"
        );
      });
    }
  } else {
    console.log(
      "No credentials provided. Please provide either a cookie string or email/password."
    );
    process.exit(1);
  }

  let page: Page | undefined;
  if (browser) {
    page = await browser.newPage({
      acceptDownloads: false,
      userAgent: runUserAgent,
      storageState: {
        // add cookies to browser
        cookies: transformedCookies,
        origins: [],
      },
    });
    if (trace) traceNavigations(page, trace);
    // every HTTP request from here on shares the browser context's cookies
    routeClientThroughBrowser(page.context().request, {trace});
    // no separate login check (loading the portal may register a new login):
    // the first real request that finds the session gone raises
    // SessionEndedError with diagnostics
  }

  console.log(list ? "Listing manual pages..." : "Beginning manual downloads...");
  // begin downloads
  for (const ewdIdx in ewds) {
    const ewd = ewds[ewdIdx];
    if (list) {
      console.log(`${ewd.raw}: EWD sections are listed when downloading`);
      continue;
    }
    console.log(`Downloading ${ewd.raw}... (type = ewd)`);
    await downloadEWD(ewd, dirPaths[ewd.id], page);
  }

  // download other manuals - requires playwright
  for (const manualIdx in genericManuals) {
    const manual = genericManuals[manualIdx];

    console.log(
      `${list ? "Listing" : "Downloading"} ${manual.raw}... (type = generic)`
    );
    await downloadGenericManual(page, manual, dirPaths[manual.id], {
      filters,
      excludes,
      list,
    });
  }

  console.log(list ? "All manuals listed!" : "All manuals downloaded!");
  process.exit(0);
}

const args = processCLIArgs();
run(args).catch((e) => {
  // the session ending stops the whole run; finished files are kept
  console.error(e instanceof SessionEndedError ? e.message : e);
  process.exit(1);
});
