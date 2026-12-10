import commandLineArgs from "command-line-args";
import commandLineUsage from "command-line-usage";
import { DEFAULT_USER_AGENT } from "./api/userAgent";

export interface CLIArgs {
  manual: string[];
  email: string;
  password: string;
  headed: boolean;
  cookieString?: string;
  /** Keep only RM/BM pages whose ToC path contains one of these. */
  filters: string[];
  /** Drop RM/BM pages whose ToC path contains one of these. */
  excludes: string[];
  /** List the pages that would be downloaded instead of downloading them. */
  list: boolean;
  /** User-Agent for the browser and every HTTP request (default: DEFAULT_USER_AGENT). */
  userAgent?: string;
  /** Log one line per request to stderr (no header or cookie values). */
  traceRequests: boolean;
  /** Folder the manual folders go in: {outDir}/{manual ID} (default ./manuals). */
  outDir: string;
}

/** Default for --out: manuals are saved to ./manuals/{ID}. */
export const DEFAULT_OUT_DIR = "manuals";

/** Repeatable string option values, trimmed, without empty entries. */
function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim())
    .filter((v) => v !== "");
}

/** A string option value, trimmed; undefined when absent or empty. */
function optionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const v = value.trim();
  return v === "" ? undefined : v;
}

export default function processCLIArgs(
  argv: string[] = process.argv.slice(2)
): CLIArgs {
  const optionConfig = [
    {
      name: "manual",
      alias: "m",
      type: String,
      multiple: true,
    },
    {
      name: "email",
      alias: "e",
      type: String,
    },
    {
      name: "password",
      alias: "p",
      type: String,
    },
    {
      name: "headed",
      alias: "h",
      type: Boolean,
      defaultOption: false,
    },
    {
      name: "cookie-string",
      alias: "c",
      type: String,
    },
    {
      name: "filter",
      alias: "f",
      type: String,
      multiple: true,
    },
    {
      name: "exclude",
      alias: "x",
      type: String,
      multiple: true,
    },
    {
      name: "list",
      alias: "l",
      type: Boolean,
    },
    {
      name: "user-agent",
      type: String,
    },
    {
      name: "trace-requests",
      type: Boolean,
    },
    {
      name: "out",
      alias: "o",
      type: String,
    },
    {
      name: "help",
      type: Boolean,
    },
  ];

  const sections = [
    {
      header: "Toyota/Lexus/Scion Workshop Manual Downloader",
      content:
        "Download the full workshop manual for your car. Must have a valid TIS subscription.",
    },
    {
      header: "Options",
      optionList: [
        {
          name: "manual -m",
          typeLabel: "{underline RM12345}",
          description:
            "{bold Required.} Manual ID(s) to download. Use multiple times for multiple manuals. For non-electrical manuals, add @YEAR to the end to only download pages for that year. For EWDs (EM...), add @YYYYMM to pick the production date for the per-date connector/fuse/tree data; without it, every date with data is fetched.",
        },
        {
          name: "email -e",
          typeLabel: "{underline me@example.com}",
          description: "{bold Required.} Your TIS email.",
        },
        {
          name: "password -p",
          typeLabel: "{underline abc1234}",
          description: "{bold Required.} Your TIS password.",
        },
        {
          name: "cookie-string -c",
          typeLabel: "{underline abc1234}",
          description:
            "Your TIS cookie string. If you don't know what this is, don't use it.",
        },
        {
          name: "headed -h",
          typeLabel: " ",
          description: "Run in headed mode (show the emulated browser).",
        },
        {
          name: "filter -f",
          typeLabel: "{underline text}",
          description:
            "Only download RM/BM pages whose ToC path (sections > page title) contains this text, case-insensitive. Repeat to keep pages matching any of them.",
        },
        {
          name: "exclude -x",
          typeLabel: "{underline text}",
          description:
            "Skip RM/BM pages whose ToC path contains this text, case-insensitive. Repeatable; applied after --filter.",
        },
        {
          name: "list -l",
          typeLabel: " ",
          description:
            "Dry run: list the RM/BM pages that would be downloaded (also saved to planned-pages.txt) without opening them.",
        },
        {
          name: "user-agent",
          typeLabel: "{underline string}",
          description: `User-Agent for the browser and every request. Default: ${DEFAULT_USER_AGENT}`,
        },
        {
          name: "trace-requests",
          typeLabel: " ",
          description:
            "Log one line per request to stderr: method, URL, status, final URL and the names (never values) of cookies the server set.",
        },
        {
          name: "out -o",
          typeLabel: "{underline dir}",
          description: `Folder to save manuals in; each manual goes to {underline dir}/{underline ID}, e.g. --out manuals/Tacoma saves -m EM26L0U to manuals/Tacoma/EM26L0U. Re-running into the same folder resumes: files already there are skipped. Default: ${DEFAULT_OUT_DIR}`,
        },
        {
          name: "help",
          typeLabel: " ",
          description: "Print this usage guide.",
        },
      ],
    },
  ];

  const usage = commandLineUsage(sections);

  try {
    const options = commandLineArgs(optionConfig, { argv });
    if (options.help) {
      console.log(usage);
      process.exit(0);
    }

    if (
      !options.manual ||
      ((!options.email || !options.password) && !options["cookie-string"])
    ) {
      console.error("Missing required args!");
      // console.log(options);

      console.log(usage);
      process.exit(1);
    }
    if ("out" in options && optionalString(options.out) === undefined) {
      console.error("--out needs a folder, e.g. --out manuals/Tacoma");
      process.exit(1);
    }
    return {
      manual: options.manual,
      email: options.email,
      password: options.password,
      headed: options.headed,
      cookieString: options["cookie-string"],
      filters: stringList(options.filter),
      excludes: stringList(options.exclude),
      list: Boolean(options.list),
      userAgent: optionalString(options["user-agent"]),
      traceRequests: Boolean(options["trace-requests"]),
      outDir: optionalString(options.out) ?? DEFAULT_OUT_DIR,
    };
  } catch (e: any) {
    console.error(e);
    console.log(usage);
    process.exit(1);
  }
}
