#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writeJsonSchema } from "./contracts/exportJsonSchema.js";
import { TestPlanSchema } from "./contracts/schema.js";
import { DEFAULT_ARTIFACT_ROOT, RunnerConfigError, runPlan, type RunOverrides } from "./engine/runner.js";

const EXIT_OK = 0;
const EXIT_FAILURE = 1;
const EXIT_CONFIG = 2;

const USAGE = `Usage:
  qa validate [path]              Validate a test plan (default: test-plan.json)
  qa export-schema --out <dir>    Write <dir>/schema.json (default dir: qa)
  qa run [plan] [options]         Run a plan on Playwright devices
    --plan <path>                 Plan path (default: test-plan.json)
    --target <type>               vite-pwa | web-url | ios-native | android-native | desktop-app
    --url <url>                   Target a live web URL (forces web-url unless --target given)
    --devices <list>              Comma-separated classes/aliases: all, mobile, tablets, desktop, desktop-webkit, ...
    --orientation <value>         portrait | landscape | both
    --flow <id>                   Run only one flow id (top-level steps are flow "main")
    --modules <list>              Plugin/module allowlist (comma-separated)
    --disable-modules <list>      Plugin/module denylist (wins over --modules)
    --matrix <strategy>           smoke | pairwise | full (default: smoke)
    --states <list>               Comma-separated data states (default: matrix.dataStates)
    --max-combinations <n>        Hard cap for generated combinations (default: 60)
    --explore                     Enable module-explorer BFS UI exploration
    --max-depth <n>               Explorer max depth (default: 2)
    --max-actions <n>             Explorer max actions (default: 25)
    --max-time-ms <ms>            Explorer time budget in ms (default: 30000)
    --allow-destructive           Allow explorer to click destructive elements
    --headed                      Show browser windows
    --record-all                  Keep video for passing cases too
    --update-baselines            Overwrite qa/baselines screenshots with current images
  qa report [options]             Print the latest report.html path and open it in the OS browser
    --path <file>                 Open a specific report.html (default: qa/.runs/latest/report.html)
    --run <runId>                 Open qa/.runs/<runId>/report.html
    --root <dir>                  Artifacts root for lookup (default: qa/.runs)
    --no-open                     Only print the report path (do not launch a browser)`;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function displayPath(filePath: string): string {
  const rel = relative(process.cwd(), filePath);
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : filePath;
}

async function validatePlan(args: readonly string[]): Promise<number> {
  if (args.length > 1 || args.some((arg) => arg.startsWith("--"))) {
    console.error("Usage: qa validate [path]");
    return EXIT_CONFIG;
  }
  const filePath = resolve(args[0] ?? "test-plan.json");
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    console.error(`Config error: cannot read ${displayPath(filePath)}: ${errorMessage(error)}`);
    return EXIT_CONFIG;
  }

  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (error) {
    console.error(`Config error: invalid JSON in ${displayPath(filePath)}: ${errorMessage(error)}`);
    return EXIT_CONFIG;
  }

  const parsed = TestPlanSchema.safeParse(data);
  if (!parsed.success) {
    const { issues } = parsed.error;
    console.error(`Config error: ${displayPath(filePath)} does not match schema (${issues.length} issues):`);
    for (const issue of issues.slice(0, 20)) {
      const issuePath = issue.path.length > 0 ? issue.path.map(String).join(".") : "(root)";
      console.error(`  ${issuePath}: ${issue.message}`);
    }
    if (issues.length > 20) console.error(`  ... and ${issues.length - 20} more`);
    return EXIT_CONFIG;
  }

  console.log(
    `OK: ${displayPath(filePath)} is valid (steps: ${parsed.data.steps.length}, flows: ${parsed.data.flows.length})`,
  );
  return EXIT_OK;
}

async function exportSchema(args: readonly string[]): Promise<number> {
  let outDir: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--out") {
      const value = args[index + 1];
      if (!value) {
        console.error("Usage: qa export-schema --out <dir>");
        return EXIT_CONFIG;
      }
      outDir = value;
      index += 1;
    } else if (arg.startsWith("--out=")) {
      const value = arg.slice("--out=".length);
      if (!value) {
        console.error("Usage: qa export-schema --out <dir>");
        return EXIT_CONFIG;
      }
      outDir = value;
    } else {
      console.error("Usage: qa export-schema --out <dir>");
      return EXIT_CONFIG;
    }
  }

  const file = await writeJsonSchema(outDir ?? "qa");
  console.log(`Schema written: ${displayPath(file)}`);
  return EXIT_OK;
}

/** Best-effort OS browser launch; never throws, resolves false on any failure. */
function tryOpenInBrowser(filePath: string): Promise<boolean> {
  return new Promise((resolvePromise) => {
    let command: string;
    let args: string[];
    if (process.platform === "darwin") {
      command = "open";
      args = [filePath];
    } else if (process.platform === "win32") {
      command = "cmd";
      args = ["/c", "start", "", filePath];
    } else {
      command = "xdg-open";
      args = [filePath];
    }
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let child: ReturnType<typeof spawn> | undefined;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      try {
        child?.unref();
      } catch {
        // Child may already be gone.
      }
      resolvePromise(ok);
    };
    timer = setTimeout(() => finish(true), 2000);
    try {
      child = spawn(command, args, {
        stdio: "ignore",
        detached: process.platform !== "win32",
      });
      child.once("error", () => finish(false));
      child.once("exit", (code) => finish(code === 0));
    } catch {
      finish(false);
    }
  });
}

async function reportCommand(args: readonly string[]): Promise<number> {
  let rootDir: string | undefined;
  let pathArg: string | undefined;
  let runId: string | undefined;
  let noOpen = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--no-open") {
      noOpen = true;
      continue;
    }
    if (arg === "--path" || arg === "--run" || arg === "--root") {
      const value = args[index + 1];
      if (!value) {
        console.error(`Option ${arg} requires a value\n${USAGE}`);
        return EXIT_CONFIG;
      }
      if (arg === "--path") pathArg = value;
      else if (arg === "--run") runId = value;
      else rootDir = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--path=") || arg.startsWith("--run=") || arg.startsWith("--root=")) {
      const equals = arg.indexOf("=");
      const flag = arg.slice(0, equals);
      const value = arg.slice(equals + 1);
      if (!value) {
        console.error(`Option ${flag} requires a value\n${USAGE}`);
        return EXIT_CONFIG;
      }
      if (flag === "--path") pathArg = value;
      else if (flag === "--run") runId = value;
      else rootDir = value;
      continue;
    }
    console.error(`Unknown option: ${arg}\n${USAGE}`);
    return EXIT_CONFIG;
  }

  const cwd = process.cwd();
  const defaultRoot = resolve(cwd, DEFAULT_ARTIFACT_ROOT);
  let reportPath: string;
  if (pathArg) {
    reportPath = resolve(cwd, pathArg);
  } else if (runId) {
    const root = resolve(cwd, rootDir ?? DEFAULT_ARTIFACT_ROOT);
    reportPath = resolve(root, runId, "report.html");
  } else {
    const root = resolve(cwd, rootDir ?? DEFAULT_ARTIFACT_ROOT);
    reportPath = resolve(root, "latest", "report.html");
  }
  if (!existsSync(reportPath) && !pathArg && !runId && rootDir === undefined) {
    const legacy = resolve(cwd, ".runs", "latest", "report.html");
    if (existsSync(legacy)) reportPath = legacy;
  }
  if (!existsSync(reportPath)) {
    console.error(
      `Config error: report not found: ${displayPath(reportPath)} (expected ${displayPath(resolve(defaultRoot, "latest", "report.html"))}). Run "qa run" first.`,
    );
    return EXIT_CONFIG;
  }

  console.log(`Report: ${displayPath(reportPath)}`);
  if (noOpen) return EXIT_OK;
  const opened = await tryOpenInBrowser(reportPath);
  if (opened) {
    console.log(`Opened report.html in the default browser: ${displayPath(reportPath)}`);
  } else {
    console.log(`Could not open a browser automatically. Open this file manually: ${reportPath}`);
  }
  return EXIT_OK;
}

const RUN_VALUE_FLAGS = new Set([
  "--plan",
  "--target",
  "--url",
  "--devices",
  "--orientation",
  "--flow",
  "--modules",
  "--disable-modules",
  "--matrix",
  "--states",
  "--max-combinations",
  "--max-depth",
  "--max-actions",
  "--max-time-ms",
]);

const RUN_BOOLEAN_FLAGS = new Set([
  "--headed",
  "--record-all",
  "--update-baselines",
  "--explore",
  "--allow-destructive",
]);

function parseIntegerFlag(flag: string, value: string, min: number): number {
  if (!/^\d+$/.test(value)) {
    throw new RunnerConfigError(`Invalid value for ${flag}: "${value}" (expected integer >= ${min})`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min) {
    throw new RunnerConfigError(`Invalid value for ${flag}: "${value}" (expected integer >= ${min})`);
  }
  return parsed;
}

type MutableOverrides = { -readonly [K in keyof RunOverrides]: RunOverrides[K] };

async function runCommand(args: readonly string[]): Promise<number> {
  const overrides: MutableOverrides = {};
  const positional: string[] = [];

  const setValue = (flag: string, value: string): boolean => {
    switch (flag) {
      case "--plan":
        overrides.planPath = value;
        return true;
      case "--target":
        overrides.target = value;
        return true;
      case "--url":
        overrides.url = value;
        return true;
      case "--devices":
        overrides.devices = value;
        return true;
      case "--orientation":
        overrides.orientation = value;
        return true;
      case "--flow":
        overrides.flow = value;
        return true;
      case "--modules":
        overrides.modules = value;
        return true;
      case "--disable-modules":
        overrides.disableModules = value;
        return true;
      case "--matrix":
        overrides.matrix = value;
        return true;
      case "--states":
        overrides.states = value;
        return true;
      case "--max-combinations":
        overrides.maxCombinations = parseIntegerFlag(flag, value, 1);
        return true;
      case "--max-depth":
        overrides.maxDepth = parseIntegerFlag(flag, value, 0);
        return true;
      case "--max-actions":
        overrides.maxActions = parseIntegerFlag(flag, value, 0);
        return true;
      case "--max-time-ms":
        overrides.maxTimeMs = parseIntegerFlag(flag, value, 1);
        return true;
      default:
        return false;
    }
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const equals = arg.indexOf("=");
    const flag = equals >= 0 ? arg.slice(0, equals) : arg;
    const inlineValue = equals >= 0 ? arg.slice(equals + 1) : undefined;
    if (RUN_BOOLEAN_FLAGS.has(flag)) {
      if (inlineValue !== undefined) {
        console.error(`Flag ${flag} does not take a value\n${USAGE}`);
        return EXIT_CONFIG;
      }
      if (flag === "--headed") overrides.headed = true;
      else if (flag === "--record-all") overrides.recordAll = true;
      else if (flag === "--update-baselines") overrides.updateBaselines = true;
      else if (flag === "--explore") overrides.explore = true;
      else if (flag === "--allow-destructive") overrides.allowDestructive = true;
      continue;
    }
    if (!RUN_VALUE_FLAGS.has(flag)) {
      console.error(`Unknown option: ${flag}\n${USAGE}`);
      return EXIT_CONFIG;
    }
    let value = inlineValue;
    if (value === undefined) {
      index += 1;
      value = args[index];
    }
    if (!value) {
      console.error(`Option ${flag} requires a value\n${USAGE}`);
      return EXIT_CONFIG;
    }
    if (!setValue(flag, value)) {
      console.error(`Unknown option: ${flag}\n${USAGE}`);
      return EXIT_CONFIG;
    }
  }

  if (positional.length > 1) {
    console.error(`qa run accepts at most one plan path\n${USAGE}`);
    return EXIT_CONFIG;
  }
  if (positional.length === 1 && overrides.planPath === undefined) {
    overrides.planPath = positional[0]!;
  }

  const summary = await runPlan(overrides satisfies RunOverrides);
  const extra = [
    summary.skipped ? `${summary.skipped} skipped` : "",
    summary.notConfigured ? `${summary.notConfigured} not configured` : "",
  ].filter(Boolean);
  console.log(
    `Run ${summary.runId}: ${summary.passed}/${summary.total} passed, ${summary.failed} failed` +
      (extra.length > 0 ? `, ${extra.join(", ")}` : ""),
  );
  if (summary.matrix) {
    console.log(
      `Matrix ${summary.matrix.strategy}: total=${summary.matrix.totalRuns} max-combinations=${summary.matrix.maxCombinations}`,
    );
  }
  for (const item of summary.cases) {
    if (item.status === "passed") {
      console.log(`PASS ${item.label}${item.video ? ` video=${item.video}` : ""}`);
    } else if (item.status === "SKIPPED") {
      console.log(`SKIPPED ${item.label}: ${item.reason ?? "skipped"}`);
    } else if (item.status === "NOT_CONFIGURED") {
      console.log(`NOT_CONFIGURED ${item.label}: ${item.reason ?? "data state not described in test-plan.json"}`);
    } else {
      console.log(`FAIL ${item.label}: ${item.error ?? "unknown error"}`);
    }
  }
  if (summary.explorer) {
    const explorer = summary.explorer;
    console.log(
      `Explorer: ${explorer.screens.length} screens, ${explorer.elements.length} elements, ` +
        `${explorer.transitions.length} transitions, ${explorer.skipped.length} skipped` +
        `${explorer.artifact ? ` artifact=${explorer.artifact}` : ""}` +
        `${explorer.error ? ` error=${explorer.error}` : ""}`,
    );
  }
  console.log(`Artifacts: ${summary.artifactRoot}/${summary.runId}`);
  const reportModules = summary.report?.modules ?? [];
  if (reportModules.some((module) => module.id === "reporter-html" && module.enabled)) {
    console.log(`Report: ${summary.report!.artifactRoot}/latest/report.html`);
  }
  if (reportModules.some((module) => module.id === "reporter-json" && module.enabled)) {
    console.log(`Report JSON: ${summary.report!.artifactRoot}/latest/report.json`);
  }
  return summary.exitCode;
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const [command, ...args] = argv;
  try {
    switch (command) {
      case "validate":
        return await validatePlan(args);
      case "export-schema":
        return await exportSchema(args);
      case "run":
        return await runCommand(args);
      case "report":
        return await reportCommand(args);
      case "-h":
      case "--help":
        console.log(USAGE);
        return EXIT_OK;
      case undefined:
        console.error(USAGE);
        return EXIT_CONFIG;
      default:
        console.error(`Unknown command: ${command}\n${USAGE}`);
        return EXIT_CONFIG;
    }
  } catch (error) {
    if (error instanceof RunnerConfigError) {
      console.error(error.message.startsWith("Config error:") ? error.message : `Config error: ${error.message}`);
      return EXIT_CONFIG;
    }
    if (typeof error === "object" && error !== null && (error as { code?: unknown }).code === "NOT_IMPLEMENTED") {
      console.error(errorMessage(error));
      return EXIT_CONFIG;
    }
    console.error(`Error: ${errorMessage(error)}`);
    return EXIT_FAILURE;
  }
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(`Error: ${errorMessage(error)}`);
      process.exitCode = EXIT_FAILURE;
    },
  );
}
