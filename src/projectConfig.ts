import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { writeJsonSchema } from "./contracts/exportJsonSchema.js";
import {
  ORIENTATIONS,
  TARGET_TYPES,
  type DeviceSelector,
  type Orientation,
  type TargetType,
} from "./contracts/schema.js";
import { parseDeviceSelectors } from "./drivers/devices.js";
import { RunnerConfigError, type RunOverrides } from "./engine/runner.js";

export const QA_DIR = "qa";
export const QA_CONFIG_PATH = "qa/config.json";
export const QA_SCHEMA_PATH = "qa/schema.json";
export const QA_TEST_PLAN_PATH = "qa/test-plan.json";
export const LEGACY_TEST_PLAN_PATH = "test-plan.json";
export const GITIGNORE_RUNS_ENTRY = "qa/.runs/";
export const OPENCODE_CONFIG_PATH = "opencode.json";
export const OPENCODE_CONFIG_CANDIDATES = [
  "opencode.json",
  "opencode.jsonc",
  ".opencode/opencode.json",
  ".opencode/opencode.jsonc",
] as const;

export type OpencodeConfigStatus = "created" | "preserved" | "skipped";

/**
 * Safe headless defaults for `qa analyze`: allow project work, but block or ask
 * before reading secrets such as *.env files. Rules use OpenCode V2 format;
 * later rules win, so the *.env.example allow rules intentionally follow the
 * broader secret denies.
 */
export const OPENCODE_SAFE_PERMISSIONS = [
  { action: "*", resource: "*", effect: "allow" },
  { action: "external_directory", resource: "*", effect: "ask" },
  { action: "read", resource: "*.env", effect: "deny" },
  { action: "read", resource: "*.env.*", effect: "deny" },
  { action: "read", resource: "*/.env", effect: "deny" },
  { action: "read", resource: "*/.env.*", effect: "deny" },
  { action: "read", resource: "*.env.example", effect: "allow" },
  { action: "read", resource: "*/.env.example", effect: "allow" },
  { action: "read", resource: "*secret*", effect: "ask" },
  { action: "read", resource: "*credentials*", effect: "ask" },
  { action: "read", resource: "secrets/*", effect: "deny" },
  { action: "read", resource: "*secrets/*", effect: "ask" },
  { action: "read", resource: "*.pem", effect: "deny" },
  { action: "read", resource: "*.key", effect: "deny" },
  { action: "read", resource: "*id_rsa*", effect: "deny" },
  { action: "read", resource: "*.ssh/*", effect: "deny" },
  { action: "read", resource: "*.aws/*", effect: "deny" },
  { action: "read", resource: "*.npmrc", effect: "deny" },
  { action: "edit", resource: "*.env", effect: "deny" },
  { action: "edit", resource: "*.env.*", effect: "deny" },
  { action: "edit", resource: "*.pem", effect: "deny" },
  { action: "edit", resource: "*.key", effect: "deny" },
  { action: "shell", resource: "*", effect: "allow" },
  { action: "shell", resource: "*cat *.env*", effect: "deny" },
  { action: "shell", resource: "*printenv*", effect: "deny" },
  { action: "shell", resource: "*rm -rf *", effect: "deny" },
  { action: "shell", resource: "*git push*", effect: "ask" },
  { action: "webfetch", resource: "*", effect: "deny" },
  { action: "websearch", resource: "*", effect: "ask" },
] as const;

export const OPENCODE_CONFIG_TEMPLATE = {
  $schema: "https://opencode.ai/config.json",
  permissions: OPENCODE_SAFE_PERMISSIONS,
} as const;

export function renderOpencodeConfigTemplate(): string {
  return `${JSON.stringify(OPENCODE_CONFIG_TEMPLATE, null, 2)}\n`;
}

export const RUN_PRESETS = {
  fast: {
    devices: "ios-phone,android-phone",
    orientation: "portrait",
    matrix: "smoke",
    explore: false,
  },
  full: {
    devices: "all",
    orientation: "both",
    matrix: "pairwise",
    explore: true,
  },
} as const;

export type RunPresetName = keyof typeof RUN_PRESETS;

export type QaConfigMatrixStrategy = "smoke" | "pairwise" | "full";

export interface QaProjectConfig {
  readonly schemaVersion: 1;
  readonly targetType?: TargetType;
  readonly devices?: readonly DeviceSelector[];
  readonly orientation?: Orientation;
  readonly serverCommand?: string;
  readonly baseUrl?: string;
  readonly disabledModules: readonly string[];
  /** Saved by the interactive wizard; optional so existing configs stay valid. */
  readonly matrix?: QaConfigMatrixStrategy;
  readonly explore?: boolean;
  readonly headed?: boolean;
  readonly recordAll?: boolean;
}

export interface InitDetection {
  readonly targetType: "vite-pwa" | "web-url";
  readonly baseUrl: string;
  readonly serverCommand: string;
  readonly reason: string;
}

export interface InitProjectResult {
  readonly detection: InitDetection;
  readonly configPath: string;
  readonly configWritten: boolean;
  readonly configExisted: boolean;
  readonly schemaPath: string;
  readonly gitignoreAdded: boolean;
  readonly existingPlans: readonly string[];
  readonly opencodeConfigPath: string;
  readonly opencodeConfigStatus: OpencodeConfigStatus;
  readonly opencodeConfigWritten: boolean;
  readonly opencodeConfigExisted: boolean;
}

export interface InitProjectOptions {
  force?: boolean;
  /** Create the safe OpenCode template when missing (default true). */
  opencodeConfig?: boolean;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function configError(detail: string): RunnerConfigError {
  return new RunnerConfigError(`Config error: ${QA_CONFIG_PATH}: ${detail}`);
}

function readStringArray(raw: unknown, field: string): string[] {
  const items = typeof raw === "string" ? raw.split(",") : raw;
  if (!Array.isArray(items) || items.some((item) => typeof item !== "string")) {
    throw configError(`"${field}" must be a string or an array of strings`);
  }
  const result: string[] = [];
  for (const part of items as string[]) {
    for (const token of part.split(",")) {
      const clean = token.trim();
      if (clean && !result.includes(clean)) result.push(clean);
    }
  }
  return result;
}

export function parsePresetName(value: string): RunPresetName {
  if (value === "fast" || value === "full") return value;
  throw new RunnerConfigError(`Unknown --preset "${value}". Valid: fast, full`);
}

function viteConfigPresent(files: readonly string[]): string | undefined {
  return files.find((name) => /^vite\.config\.(?:[cm]?[jt]s)$/.test(name));
}

/** Detects Vite/PWA by package.json and vite.config.*; everything else falls back to web-url mode. */
export async function detectProject(cwd: string): Promise<InitDetection> {
  const dir = resolve(cwd);
  const evidence: string[] = [];
  let pkg: Record<string, unknown> | undefined;
  try {
    const raw = await readFile(resolve(dir, "package.json"), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed)) pkg = parsed;
    else evidence.push("package.json не является объектом");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== "ENOENT") evidence.push(`package.json не прочитан: ${errorMessage(error)}`);
  }

  let files: string[] = [];
  try {
    files = await readdir(dir);
  } catch {
    files = [];
  }
  const viteConfig = viteConfigPresent(files);

  let hasViteDependency = false;
  let hasViteScript = false;
  if (pkg) {
    for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const) {
      const deps = pkg[field];
      if (isRecord(deps) && ("vite" in deps || "vite-plugin-pwa" in deps)) hasViteDependency = true;
    }
    if (isRecord(pkg.scripts)) {
      hasViteScript = Object.values(pkg.scripts).some((value) => typeof value === "string" && /\bvite\b/.test(value));
    }
  }

  const reasons: string[] = [];
  if (hasViteDependency) reasons.push("package.json: vite");
  if (viteConfig) reasons.push(viteConfig);
  if (hasViteScript) reasons.push("package.json: scripts содержат vite");
  if (reasons.length > 0) {
    const scripts = pkg && isRecord(pkg.scripts) ? pkg.scripts : {};
    const hasDevScript = typeof scripts.dev === "string" && scripts.dev.trim().length > 0;
    const hasStartScript = typeof scripts.start === "string" && scripts.start.trim().length > 0;
    const serverCommand = hasDevScript
      ? "npm run dev -- --port 5173"
      : hasStartScript
        ? "npm start -- --port 5173"
        : "npx vite --port 5173";
    return {
      targetType: "vite-pwa",
      baseUrl: "http://localhost:5173",
      serverCommand,
      reason: reasons.join(", "),
    };
  }

  return {
    targetType: "web-url",
    baseUrl: "",
    serverCommand: "",
    reason: "Vite не найден в package.json и vite.config.* — выбран режим web-url",
  };
}

export function defaultProjectConfig(detection: InitDetection): QaProjectConfig {
  return {
    schemaVersion: 1,
    targetType: detection.targetType,
    devices: ["all"],
    orientation: "portrait",
    serverCommand: detection.serverCommand,
    baseUrl: detection.baseUrl,
    disabledModules: [],
  };
}

/** Loads qa/config.json relative to cwd. Returns undefined when the file does not exist. */
export async function loadProjectConfig(cwd: string): Promise<QaProjectConfig | undefined> {
  const file = resolve(cwd, QA_CONFIG_PATH);
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return undefined;
    throw configError(`cannot read file: ${errorMessage(error)}`);
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (error) {
    throw configError(`invalid JSON: ${errorMessage(error)}`);
  }
  if (!isRecord(data)) throw configError("expected a JSON object");

  if (data.schemaVersion !== undefined && data.schemaVersion !== 1) {
    throw configError(`unsupported schemaVersion ${JSON.stringify(data.schemaVersion)} (expected 1)`);
  }

  let targetType: TargetType | undefined;
  if (data.targetType !== undefined) {
    if (typeof data.targetType !== "string" || !(TARGET_TYPES as readonly string[]).includes(data.targetType)) {
      throw configError(`"targetType" must be one of: ${TARGET_TYPES.join(", ")}`);
    }
    targetType = data.targetType as TargetType;
  }

  let devices: DeviceSelector[] | undefined;
  if (data.devices !== undefined) {
    const rawDevices = readStringArray(data.devices, "devices");
    if (rawDevices.length === 0) throw configError(`"devices" must contain at least one device selector`);
    try {
      devices = parseDeviceSelectors(rawDevices);
    } catch (error) {
      throw configError(`"devices": ${errorMessage(error)}`);
    }
  }

  let orientation: Orientation | undefined;
  if (data.orientation !== undefined) {
    if (typeof data.orientation !== "string" || !(ORIENTATIONS as readonly string[]).includes(data.orientation)) {
      throw configError(`"orientation" must be one of: ${ORIENTATIONS.join(", ")}`);
    }
    orientation = data.orientation as Orientation;
  }

  const stringField = (field: "serverCommand" | "baseUrl"): string | undefined => {
    const value = data[field];
    if (value === undefined) return undefined;
    if (typeof value !== "string") throw configError(`"${field}" must be a string`);
    return value.trim();
  };
  const serverCommand = stringField("serverCommand");
  const baseUrl = stringField("baseUrl");
  if (baseUrl) {
    let parsedUrl: URL | undefined;
    try {
      parsedUrl = new URL(baseUrl);
    } catch {
      parsedUrl = undefined;
    }
    if (!parsedUrl || (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:")) {
      throw configError(`"baseUrl" must be a valid http(s) URL, got ${JSON.stringify(baseUrl)}`);
    }
  }
  const disabledModules = data.disabledModules === undefined ? [] : readStringArray(data.disabledModules, "disabledModules");

  let matrix: QaConfigMatrixStrategy | undefined;
  if (data.matrix !== undefined) {
    if (data.matrix !== "smoke" && data.matrix !== "pairwise" && data.matrix !== "full") {
      throw configError(`"matrix" must be one of: smoke, pairwise, full`);
    }
    matrix = data.matrix;
  }

  const booleanField = (field: "explore" | "headed" | "recordAll"): boolean | undefined => {
    const value = data[field];
    if (value === undefined) return undefined;
    if (typeof value !== "boolean") throw configError(`"${field}" must be a boolean`);
    return value;
  };
  const explore = booleanField("explore");
  const headed = booleanField("headed");
  const recordAll = booleanField("recordAll");

  return {
    schemaVersion: 1,
    ...(targetType !== undefined ? { targetType } : {}),
    ...(devices !== undefined ? { devices } : {}),
    ...(orientation !== undefined ? { orientation } : {}),
    ...(serverCommand !== undefined ? { serverCommand } : {}),
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    disabledModules,
    ...(matrix !== undefined ? { matrix } : {}),
    ...(explore !== undefined ? { explore } : {}),
    ...(headed !== undefined ? { headed } : {}),
    ...(recordAll !== undefined ? { recordAll } : {}),
  };
}

/** Writes qa/config.json with wizard defaults; never touches test-plan.json. */
export async function saveProjectConfig(cwd: string, config: QaProjectConfig): Promise<string> {
  const dir = resolve(cwd);
  await mkdir(resolve(dir, QA_DIR), { recursive: true });
  const file = resolve(dir, QA_CONFIG_PATH);
  const data = {
    schemaVersion: 1 as const,
    ...(config.targetType !== undefined ? { targetType: config.targetType } : {}),
    ...(config.devices !== undefined ? { devices: config.devices } : {}),
    ...(config.orientation !== undefined ? { orientation: config.orientation } : {}),
    ...(config.serverCommand !== undefined ? { serverCommand: config.serverCommand } : {}),
    ...(config.baseUrl !== undefined ? { baseUrl: config.baseUrl } : {}),
    disabledModules: config.disabledModules,
    ...(config.matrix !== undefined ? { matrix: config.matrix } : {}),
    ...(config.explore !== undefined ? { explore: config.explore } : {}),
    ...(config.headed !== undefined ? { headed: config.headed } : {}),
    ...(config.recordAll !== undefined ? { recordAll: config.recordAll } : {}),
  };
  await writeFile(file, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  return file;
}

type MutableOverrides = { -readonly [K in keyof RunOverrides]: RunOverrides[K] };

function splitCsv(value: string | undefined): string[] {
  if (value === undefined) return [];
  return [...new Set(value.split(",").map((item) => item.trim()).filter(Boolean))];
}

/**
 * Merge precedence: explicit CLI flags > --preset > qa/config.json > plan/built-in defaults.
 * cliOverrides contains only flags explicitly passed on the command line.
 */
export function resolveRunOverrides(
  cliOverrides: RunOverrides,
  config: QaProjectConfig | undefined,
  presetName: RunPresetName | undefined,
): RunOverrides {
  const resolved: MutableOverrides = { ...cliOverrides };

  if (config) {
    if (cliOverrides.target === undefined && cliOverrides.url === undefined && config.targetType !== undefined) {
      resolved.target = config.targetType;
    }
    if (cliOverrides.url === undefined && config.baseUrl) {
      resolved.baseUrl = config.baseUrl;
    }
    if (cliOverrides.url === undefined && config.serverCommand) {
      resolved.serverCommand = config.serverCommand;
    }
    if (cliOverrides.devices === undefined && config.devices && config.devices.length > 0) {
      resolved.devices = config.devices.join(",");
    }
    if (cliOverrides.orientation === undefined && config.orientation !== undefined) {
      resolved.orientation = config.orientation;
    }
    if (cliOverrides.disableModules === undefined && config.disabledModules.length > 0) {
      resolved.disableModules = config.disabledModules.join(",");
    }
    if (cliOverrides.matrix === undefined && config.matrix !== undefined) {
      resolved.matrix = config.matrix;
    }
    if (cliOverrides.explore === undefined && config.explore !== undefined) {
      resolved.explore = config.explore;
    }
    if (cliOverrides.headed === undefined && config.headed !== undefined) {
      resolved.headed = config.headed;
    }
    if (cliOverrides.recordAll === undefined && config.recordAll !== undefined) {
      resolved.recordAll = config.recordAll;
    }
  }

  if (presetName) {
    const preset = RUN_PRESETS[presetName];
    if (cliOverrides.devices === undefined) resolved.devices = preset.devices;
    if (cliOverrides.orientation === undefined) resolved.orientation = preset.orientation;
    if (cliOverrides.matrix === undefined) resolved.matrix = preset.matrix;
    if (cliOverrides.explore === undefined) {
      if (preset.explore) resolved.explore = true;
      else delete resolved.explore;
    }
    if (preset.explore && cliOverrides.disableModules === undefined) {
      // Preset "full" explicitly promises explore, so config defaults must not disable module-explorer.
      const remaining = splitCsv(resolved.disableModules).filter((id) => id !== "module-explorer");
      if (remaining.length > 0) resolved.disableModules = remaining.join(",");
      else delete resolved.disableModules;
    }
  }

  // An explicit --explore must win over config-derived disabledModules, unless the user also
  // explicitly disabled module-explorer via --disable-modules on the same command line.
  if (cliOverrides.explore === true && cliOverrides.disableModules === undefined) {
    const remaining = splitCsv(resolved.disableModules).filter((id) => id !== "module-explorer");
    if (remaining.length > 0) resolved.disableModules = remaining.join(",");
    else delete resolved.disableModules;
  }

  return resolved;
}

/** Finds the default plan: qa/test-plan.json first, then legacy root test-plan.json. */
export function findDefaultPlanPath(cwd: string): string | undefined {
  if (existsSync(resolve(cwd, QA_TEST_PLAN_PATH))) return QA_TEST_PLAN_PATH;
  if (existsSync(resolve(cwd, LEGACY_TEST_PLAN_PATH))) return LEGACY_TEST_PLAN_PATH;
  return undefined;
}

async function ensureGitignoreEntry(cwd: string, entry: string): Promise<boolean> {
  const file = resolve(cwd, ".gitignore");
  let content = "";
  try {
    content = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw error;
  }
  const variants = new Set([entry, entry.replace(/\/+$/, ""), `/${entry}`, `/${entry.replace(/\/+$/, "")}`]);
  const present = content.split(/\r?\n/).some((line) => variants.has(line.trim()));
  if (present) return false;
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  let next = content;
  if (next.length > 0 && !next.endsWith("\n")) next += eol;
  next += `${entry}${eol}`;
  await writeFile(file, next, "utf8");
  return true;
}

function findExistingOpencodeConfig(dir: string): string | undefined {
  for (const rel of OPENCODE_CONFIG_CANDIDATES) {
    const file = resolve(dir, rel);
    if (existsSync(file)) return file;
  }
  return undefined;
}

/** Initializes qa/ for the current project: schema, config defaults, .gitignore entry and optional OpenCode config. */
export async function initProject(cwd: string, options: InitProjectOptions = {}): Promise<InitProjectResult> {
  const dir = resolve(cwd);
  const detection = await detectProject(dir);
  await mkdir(resolve(dir, QA_DIR), { recursive: true });
  const schemaPath = await writeJsonSchema(resolve(dir, QA_DIR));

  const configFile = resolve(dir, QA_CONFIG_PATH);
  const configExists = existsSync(configFile);
  let configWritten = false;
  if (!configExists || options.force === true) {
    const config = defaultProjectConfig(detection);
    await writeFile(configFile, `${JSON.stringify(config, null, 2)}\n`, "utf8");
    configWritten = true;
  }

  const existingOpencodeConfig = findExistingOpencodeConfig(dir);
  const opencodeConfigExisted = existingOpencodeConfig !== undefined;
  const opencodeConfigPath = existingOpencodeConfig ?? resolve(dir, OPENCODE_CONFIG_PATH);
  let opencodeConfigStatus: OpencodeConfigStatus = "skipped";
  let opencodeConfigWritten = false;
  if (options.opencodeConfig !== false) {
    if (opencodeConfigExisted && options.force !== true) {
      opencodeConfigStatus = "preserved";
    } else {
      await writeFile(opencodeConfigPath, renderOpencodeConfigTemplate(), "utf8");
      opencodeConfigWritten = true;
      opencodeConfigStatus = "created";
    }
  }

  const gitignoreAdded = await ensureGitignoreEntry(dir, GITIGNORE_RUNS_ENTRY);
  const existingPlans = [QA_TEST_PLAN_PATH, LEGACY_TEST_PLAN_PATH].filter((rel) => existsSync(resolve(dir, rel)));
  return {
    detection,
    configPath: configFile,
    configWritten,
    configExisted: configExists,
    schemaPath,
    gitignoreAdded,
    existingPlans,
    opencodeConfigPath,
    opencodeConfigStatus,
    opencodeConfigWritten,
    opencodeConfigExisted,
  };
}
