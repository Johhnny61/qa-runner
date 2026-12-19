import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import {
  DATA_STATES,
  ORIENTATIONS,
  PlaywrightStorageStateSchema,
  TARGET_TYPES,
  TestPlanSchema,
  assertAuthEndpointAllowed,
  isLocalAuthHostname,
  resolveAuthEndpointUrl,
  type AuthCookie,
  type AuthSeed,
  type ColorScheme,
  type CpuThrottle,
  type DataState,
  type DeviceClass,
  type MockRoute,
  type NetworkProfile,
  type Orientation,
  type ReducedMotion,
  type TestPlan,
  type TargetType,
} from "../contracts/schema.js";
import { LocalArtifactStore, type ArtifactStore } from "../core/artifactStore.js";
import { CleanupManager } from "../core/cleanup.js";
import {
  createLocalEntitlementGate,
  type EntitlementGate,
  type EntitlementUsage,
} from "../core/entitlement.js";
import { type QaHookContext, type QaPlugin, type QaPluginHooks } from "../core/pluginRegistry.js";
import {
  getDeviceProfile,
  parseDeviceSelectors,
  resolveDeviceProfiles,
  type DeviceProfile,
} from "../drivers/devices.js";
import { PlaywrightDriver } from "../drivers/playwrightDriver.js";
import type { DriverDiagnostics } from "../drivers/types.js";
import {
  DEFAULT_MAX_COMBINATIONS,
  findDataStateSetup,
  generateMatrixPlan,
  MATRIX_STRATEGIES,
  MatrixCombinationLimitError,
  mergeMockRoutes,
  MODULE_MATRIX_ID,
  type MatrixCombination,
  type MatrixPlan,
  type MatrixStrategy,
} from "../modules/matrix.js";
import { MODULE_EXPLORER_ID, runExplorer, type ExplorerResult } from "../modules/explorer.js";
import {
  createPluginRegistry,
  PROBE_CONSOLE_NET_ID,
  PROBE_LAYOUT_ID,
  runLayoutProbe,
} from "../plugins/index.js";
import type { BlockedExternalRequest } from "../plugins/networkGuard.js";
import {
  buildQaReport,
  REPORTER_CLOUD_ID,
  REPORTER_HTML_ID,
  REPORTER_JSON_ID,
  toRelativeArtifactRoot,
  validateReportStructure,
  type QaReport,
} from "../reporters/index.js";
import { createTargetAdapter } from "../targets/index.js";
import type { NetworkPolicy, PreparedTarget } from "../targets/types.js";
import { ActionRunner, type StepResult } from "./actionRunner.js";

export const DEFAULT_ARTIFACT_ROOT = "qa/.runs";
export const RUN_AUTH_MODES = ["off", "dev-bypass", "staging-seed", "manual-telegram", "storage-state"] as const;
export type RunAuthMode = (typeof RUN_AUTH_MODES)[number];
export const MANUAL_STORAGE_STATE_REL = "qa/.auth/storage-state.json";

export interface RunOverrides {
  readonly planPath?: string;
  readonly target?: string;
  readonly url?: string;
  /** Internal/config default override (CLI flags still win over config). */
  readonly baseUrl?: string;
  /** Internal/config default override (CLI flags still win over config). */
  readonly serverCommand?: string;
  /** Run a minimal web-url smoke plan when no plan file exists but --url was given. */
  readonly urlOnlyFallback?: boolean;
  readonly devices?: string;
  readonly orientation?: string;
  readonly flow?: string;
  readonly modules?: string;
  readonly disableModules?: string;
  readonly headed?: boolean;
  readonly recordAll?: boolean;
  readonly updateBaselines?: boolean;
  readonly matrix?: string;
  readonly states?: string;
  readonly maxCombinations?: number;
  readonly explore?: boolean;
  readonly maxDepth?: number;
  readonly maxActions?: number;
  readonly maxTimeMs?: number;
  readonly allowDestructive?: boolean;
  readonly authMode?: RunAuthMode;
  readonly authSeedUrl?: string;
  readonly authResetUrl?: string;
  readonly authAllowExternal?: boolean;
  readonly authStorageStatePath?: string;
  readonly runId?: string;
  readonly cwd?: string;
  readonly artifactRoot?: string;
}

export interface RunCaseResult {
  readonly label: string;
  readonly flowId: string;
  readonly deviceClass: DeviceClass;
  readonly orientation: string;
  readonly colorScheme: ColorScheme;
  readonly dataState: DataState;
  readonly status: "passed" | "failed" | "SKIPPED" | "NOT_CONFIGURED";
  readonly error?: string;
  readonly reason?: string;
  readonly reducedMotion?: ReducedMotion;
  readonly network?: NetworkProfile;
  readonly cpuThrottle?: CpuThrottle;
  readonly locale?: string;
  readonly timezone?: string;
  readonly video?: string;
  readonly failureDir?: string;
  readonly steps: readonly StepResult[];
  readonly diagnostics?: DriverDiagnostics;
  readonly blockedExternal?: readonly BlockedExternalRequest[];
}

export interface RunMatrixSummary {
  readonly strategy: MatrixStrategy;
  readonly totalRuns: number;
  readonly maxCombinations: number;
  readonly skipped: number;
  readonly notConfigured: number;
  readonly notes: readonly string[];
}

export type RunExplorerResult = ExplorerResult & { readonly artifact?: string };

export interface RunSummary {
  readonly runId: string;
  readonly artifactRoot: string;
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly skipped?: number;
  readonly notConfigured?: number;
  readonly cases: readonly RunCaseResult[];
  readonly matrix?: RunMatrixSummary;
  readonly explorer?: RunExplorerResult;
  readonly report?: QaReport;
  readonly exitCode: 0 | 1;
}

export class RunnerConfigError extends Error {
  readonly exitCode = 2;
  constructor(message: string) {
    super(message);
    this.name = "RunnerConfigError";
  }
}

/** Kept as a guard for future subscription tiers: devices and combinations must fit the gate limits. */
export function enforceEntitlementLimits(gate: EntitlementGate, usage: EntitlementUsage): void {
  if (usage.devices > gate.limits.maxDevices) {
    throw new RunnerConfigError(
      `Entitlement limit exceeded (${gate.tier}): devices ${usage.devices} > maxDevices ${gate.limits.maxDevices}`,
    );
  }
  if (usage.combinations > gate.limits.maxCombinations) {
    throw new RunnerConfigError(
      `Entitlement limit exceeded (${gate.tier}): combinations ${usage.combinations} > maxCombinations ${gate.limits.maxCombinations}`,
    );
  }
  if (!gate.allowsUsage(usage)) {
    throw new RunnerConfigError(
      `Entitlement limits exceeded (${gate.tier}): devices=${usage.devices}, combinations=${usage.combinations}`,
    );
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function splitList(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  const items = value.split(",").map((item) => item.trim()).filter(Boolean);
  return items.length > 0 ? items : undefined;
}

export function buildArtifactLabel(
  profile: Pick<DeviceProfile, "deviceClass" | "orientation">,
  colorScheme: ColorScheme,
  dataState: DataState,
  flowId: string,
): string {
  const safe = (value: string) => value.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "run";
  return [profile.deviceClass, profile.orientation, colorScheme, dataState, safe(flowId)].join("__");
}

function configErrorFromIssues(filePath: string, issues: readonly { path: PropertyKey[]; message: string }[]): RunnerConfigError {
  const lines = issues.slice(0, 12).map((issue) => {
    const where = issue.path.length > 0 ? issue.path.map(String).join(".") : "(root)";
    return `  ${where}: ${issue.message}`;
  });
  return new RunnerConfigError(`Plan ${filePath} is invalid (${issues.length} issues):\n${lines.join("\n")}`);
}

async function loadPlan(cwd: string, planPathInput: string | undefined): Promise<{ plan: TestPlan; path: string }> {
  const planPath = resolve(cwd, planPathInput ?? "test-plan.json");
  let raw: string;
  try {
    raw = await readFile(planPath, "utf8");
  } catch (error) {
    throw new RunnerConfigError(`Config error: cannot read ${planPath}: ${errorMessage(error)}`);
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (error) {
    throw new RunnerConfigError(`Config error: invalid JSON in ${planPath}: ${errorMessage(error)}`);
  }
  const parsed = TestPlanSchema.safeParse(data);
  if (!parsed.success) throw configErrorFromIssues(planPath, parsed.error.issues);
  return { plan: parsed.data, path: planPath };
}

function createMinimalWebPlan(url: string): TestPlan {
  return {
    schemaVersion: 1,
    target: {
      type: "web-url",
      baseUrl: url,
      allowHosts: [],
      blockExternal: true,
      mockRoutes: [],
    },
    devices: { classes: ["android-phone"], orientation: "portrait" },
    modules: { enabled: [], disabled: [] },
    matrix: {
      colorScheme: ["light"],
      reducedMotion: ["no-preference"],
      orientation: ["portrait"],
      network: ["online"],
      cpuThrottle: [1],
      dataStates: ["default"],
    },
    globalChecks: {
      consoleErrors: true,
      pageErrors: true,
      failedRequests: true,
      brokenImages: true,
      horizontalOverflow: true,
      minTapTargetPx: 44,
    },
    ignoreConsolePatterns: [],
    steps: [
      { action: "goto", url: "/" },
      { action: "checkLayout", checks: ["no-horizontal-overflow"] },
    ],
    flows: [],
  };
}

function applyOverrides(rawPlan: TestPlan, options: RunOverrides): TestPlan {
  const plan = structuredClone(rawPlan);

  if (options.baseUrl !== undefined && options.baseUrl.length > 0) {
    plan.target.baseUrl = options.baseUrl;
  }
  if (options.serverCommand !== undefined && options.serverCommand.length > 0) {
    plan.target.serverCommand = options.serverCommand;
  }
  if (options.url !== undefined) {
    plan.target.type = "web-url";
    plan.target.baseUrl = options.url;
    delete plan.target.serverCommand;
  }
  if (options.target !== undefined) {
    if (!(TARGET_TYPES as readonly string[]).includes(options.target)) {
      throw new RunnerConfigError(`Unknown --target "${options.target}". Valid: ${TARGET_TYPES.join(", ")}`);
    }
    plan.target.type = options.target as TargetType;
  }
  if (plan.target.type === "web-url") delete plan.target.serverCommand;
  if (plan.target.type === "web-url" || plan.target.type === "vite-pwa") {
    let parsed: URL | undefined;
    try {
      parsed = new URL(plan.target.baseUrl);
    } catch {
      parsed = undefined;
    }
    if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
      throw new RunnerConfigError(
        `Invalid baseUrl "${plan.target.baseUrl}" for target ${plan.target.type}: expected an http(s) URL`,
      );
    }
  }
  if (options.devices !== undefined) {
    try {
      plan.devices.classes = parseDeviceSelectors(options.devices);
    } catch (error) {
      throw new RunnerConfigError(errorMessage(error));
    }
  }
  if (options.orientation !== undefined) {
    if (!(ORIENTATIONS as readonly string[]).includes(options.orientation)) {
      throw new RunnerConfigError(`Unknown --orientation "${options.orientation}". Valid: ${ORIENTATIONS.join(", ")}`);
    }
    plan.devices.orientation = options.orientation as Orientation;
  }
  return plan;
}

function normalizeAuthHost(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[|\]$/g, "");
}

/** Applies CLI/wizard A/B/C auth strategy overrides on top of the loaded plan. */
function applyAuthOverrides(plan: TestPlan, options: RunOverrides): void {
  const mode = options.authMode;
  if (mode === undefined || mode === "off") return;
  const existing = plan.target.auth;
  if (mode === "dev-bypass") {
    const existingBypass = existing?.devBypass;
    const envFlag = existingBypass?.envFlag ?? "QA_DEV_BYPASS";
    const storageKey = existingBypass?.storageKey ?? "qa.devBypass";
    const baseSeed = existing?.seed ?? {};
    plan.target.auth = {
      ...(existing ?? {}),
      mode: "dev-bypass",
      devBypass: {
        envFlag,
        storageKey,
        allowedHosts: ["localhost", "127.0.0.1", "::1"],
        devOnly: true,
        ...(existingBypass?.scaffoldPath !== undefined ? { scaffoldPath: existingBypass.scaffoldPath } : {}),
      },
      seed: {
        ...baseSeed,
        localStorage: {
          ...(baseSeed.localStorage ?? {}),
          [storageKey]: "qa-mock-dev-bypass",
        },
      },
    };
    return;
  }
  if (mode === "staging-seed") {
    const seedEndpoint = options.authSeedUrl ?? existing?.staging?.seedEndpoint;
    const resetEndpoint = options.authResetUrl ?? existing?.staging?.resetEndpoint;
    if (seedEndpoint === undefined || resetEndpoint === undefined) {
      throw new RunnerConfigError(
        "staging-seed requires both seed/reset endpoints: pass --auth-seed-url and --auth-reset-url or configure target.auth.staging in the plan",
      );
    }
    try {
      resolveAuthEndpointUrl(seedEndpoint, plan.target.baseUrl);
      resolveAuthEndpointUrl(resetEndpoint, plan.target.baseUrl);
    } catch (error) {
      throw new RunnerConfigError(errorMessage(error));
    }
    const allowExternal =
      options.authAllowExternal === true || existing?.staging?.allowExternal === true;
    plan.target.auth = {
      ...(existing ?? {}),
      mode: "staging-seed",
      staging: {
        seedEndpoint,
        resetEndpoint,
        ...(allowExternal ? { allowExternal: true } : {}),
      },
    };
    return;
  }
  // manual-telegram and storage-state both bind a validated Playwright storageState file.
  const storagePath =
    options.authStorageStatePath ??
    (mode === "manual-telegram"
      ? MANUAL_STORAGE_STATE_REL
      : existing?.storageStatePath ?? plan.target.storageStatePath ?? MANUAL_STORAGE_STATE_REL);
  plan.target.storageStatePath = storagePath;
  plan.target.auth = {
    ...(existing ?? {}),
    mode: "storage-state",
    storageStatePath: storagePath,
  };
}

function parseMatrixStrategy(value: string | undefined): MatrixStrategy {
  const strategy = value ?? "smoke";
  if (!(MATRIX_STRATEGIES as readonly string[]).includes(strategy)) {
    throw new RunnerConfigError(`Unknown --matrix "${strategy}". Valid: ${MATRIX_STRATEGIES.join(", ")}`);
  }
  return strategy as MatrixStrategy;
}

function parseStatesOption(value: string | undefined): DataState[] | undefined {
  const items = splitList(value);
  if (!items) return undefined;
  const states: DataState[] = [];
  for (const item of items) {
    if (!(DATA_STATES as readonly string[]).includes(item)) {
      throw new RunnerConfigError(`Unknown --states value "${item}". Valid: ${DATA_STATES.join(", ")}`);
    }
    if (!states.includes(item as DataState)) states.push(item as DataState);
  }
  return states;
}

function requireIntOption(name: string, value: number, min: number): number {
  if (!Number.isInteger(value) || value < min) {
    throw new RunnerConfigError(`Invalid ${name} "${String(value)}": expected an integer >= ${min}`);
  }
  return value;
}

function makeHookContext(
  runId: string,
  cwd: string,
  meta: Record<string, unknown>,
  plan: TestPlan,
  extra: { step?: QaHookContext["step"]; stepIndex?: number; error?: unknown } = {},
): QaHookContext {
  return {
    runId,
    cwd,
    meta,
    plan,
    ...(extra.step !== undefined ? { step: extra.step } : {}),
    ...(extra.stepIndex !== undefined ? { stepIndex: extra.stepIndex } : {}),
    ...(extra.error !== undefined ? { error: extra.error } : {}),
  };
}

async function invokeHook(
  plugins: readonly QaPlugin[],
  hookName: keyof QaPluginHooks,
  context: QaHookContext,
): Promise<void> {
  for (const plugin of plugins) {
    const hook = plugin.hooks[hookName];
    if (hook) await hook(context);
  }
}

function checkDiagnostics(
  plan: TestPlan,
  diagnostics: Awaited<ReturnType<PlaywrightDriver["getDiagnostics"]>>,
  options: { skipConsoleNet?: boolean } = {},
): string | undefined {
  const checks = plan.globalChecks;
  if (!options.skipConsoleNet) {
    if (checks.consoleErrors) {
      const patterns = plan.ignoreConsolePatterns.map((pattern) => new RegExp(pattern));
      const remaining = diagnostics.consoleErrors.filter(
        (message) => !patterns.some((pattern) => pattern.test(message)),
      );
      if (remaining.length > 0) return `Console errors (${remaining.length}): ${remaining.slice(0, 3).join(" | ")}`;
    }
    if (checks.pageErrors && diagnostics.pageErrors.length > 0) {
      return `Page errors (${diagnostics.pageErrors.length}): ${diagnostics.pageErrors[0]}`;
    }
    if (checks.failedRequests && diagnostics.failedRequests.length > 0) {
      const first = diagnostics.failedRequests[0]!;
      return `Failed requests (${diagnostics.failedRequests.length}): ${first.method} ${first.url} (${first.failure ?? "unknown"})`;
    }
  }
  if (checks.brokenImages && diagnostics.brokenImages.length > 0) {
    return `Broken images (${diagnostics.brokenImages.length}): ${diagnostics.brokenImages.slice(0, 3).join(", ")}`;
  }
  return undefined;
}

function legacyCombinations(plan: TestPlan, profiles: readonly DeviceProfile[]): MatrixCombination[] {
  const colorScheme = plan.matrix.colorScheme[0]!;
  const reducedMotion = plan.matrix.reducedMotion[0]!;
  const network = plan.matrix.network[0]!;
  const cpuThrottle = plan.matrix.cpuThrottle[0]!;
  const dataState = plan.matrix.dataStates[0]!;
  const locale = plan.matrix.locale?.[0];
  const timezone = plan.matrix.timezone?.[0];
  const setup = findDataStateSetup(plan, dataState);
  return profiles.map((profile, index) => ({
    id: `legacy-${index + 1}`,
    deviceClass: profile.deviceClass,
    orientation: profile.orientation,
    orientationRequested: profile.orientation,
    colorScheme,
    reducedMotion,
    network,
    cpuThrottle,
    ...(locale !== undefined ? { locale } : {}),
    ...(timezone !== undefined ? { timezone } : {}),
    dataState,
    status: "READY" as const,
    ...(setup.configured ? { dataStateSetup: setup } : {}),
  }));
}

/**
 * Orchestrates target lifecycle, devices/aliases, flows, matrix combinations (module-matrix),
 * Playwright driver runs, optional BFS explorer (module-explorer), plugin hooks and cleanup.
 */
interface ResolvedStagingAuth {
  readonly seedEndpoint: string;
  readonly resetEndpoint: string;
  readonly allowExternal: boolean;
  readonly seed: AuthSeed;
}

interface ResolvedAuthRuntime {
  readonly mockRoutes: MockRoute[];
  readonly storageStatePath?: string;
  readonly storageInit?: Readonly<Record<string, string>>;
  readonly sessionStorageInit?: Readonly<Record<string, string>>;
  readonly cookies?: readonly AuthCookie[];
  readonly staging?: ResolvedStagingAuth;
}

function validateStorageStateData(data: unknown, label: string): void {
  const parsed = PlaywrightStorageStateSchema.safeParse(data);
  if (!parsed.success) {
    const details = parsed.error.issues
      .slice(0, 5)
      .map((issue) => `${issue.path.length > 0 ? issue.path.map(String).join(".") : "(root)"}: ${issue.message}`)
      .join("; ");
    throw new RunnerConfigError(`Invalid storageState schema in ${label}: ${details}`);
  }
}

async function resolvePlanAuth(
  cwd: string,
  plan: TestPlan,
  options: { readonly allowExternal?: boolean } = {},
): Promise<ResolvedAuthRuntime> {
  const auth = plan.target.auth;
  if (auth?.mode === "dev-bypass") {
    if (process.env.NODE_ENV === "production") {
      throw new RunnerConfigError(
        "dev-bypass запрещён при NODE_ENV=production: локальный обход нельзя использовать в production-сборке",
      );
    }
    let parsedBase: URL;
    try {
      parsedBase = new URL(plan.target.baseUrl);
    } catch {
      throw new RunnerConfigError(`dev-bypass requires a valid local baseUrl, got "${plan.target.baseUrl}"`);
    }
    if (
      (parsedBase.protocol !== "http:" && parsedBase.protocol !== "https:") ||
      !isLocalAuthHostname(parsedBase.hostname)
    ) {
      throw new RunnerConfigError(
        `dev-bypass разрешён только для localhost/127.0.0.1/::1; baseUrl "${plan.target.baseUrl}" (host "${parsedBase.hostname}") заблокирован`,
      );
    }
    const bypass = auth.devBypass;
    if (!bypass) {
      throw new RunnerConfigError("dev-bypass requires target.auth.devBypass configuration");
    }
    if (bypass.devOnly !== true) {
      throw new RunnerConfigError("dev-bypass requires target.auth.devBypass.devOnly=true (never production builds)");
    }
    const nonLocalAllowed = bypass.allowedHosts.find((host) => !isLocalAuthHostname(host));
    if (nonLocalAllowed !== undefined) {
      throw new RunnerConfigError(
        `dev-bypass allowedHosts must contain only localhost/127.0.0.1/::1, got "${nonLocalAllowed}"`,
      );
    }
    const baseHost = normalizeAuthHost(parsedBase.hostname);
    if (!bypass.allowedHosts.some((host) => normalizeAuthHost(host) === baseHost)) {
      throw new RunnerConfigError(
        `dev-bypass allowedHosts [${bypass.allowedHosts.join(", ")}] does not include baseUrl host "${parsedBase.hostname}"`,
      );
    }
  }

  let staging: ResolvedStagingAuth | undefined;
  if (auth?.mode === "staging-seed") {
    const cfg = auth.staging;
    if (!cfg) {
      throw new RunnerConfigError(
        "staging-seed requires target.auth.staging.seedEndpoint and resetEndpoint",
      );
    }
    const allowExternal = options.allowExternal === true || cfg.allowExternal === true;
    try {
      assertAuthEndpointAllowed(cfg.seedEndpoint, plan.target.baseUrl, allowExternal, "staging seed endpoint");
      assertAuthEndpointAllowed(cfg.resetEndpoint, plan.target.baseUrl, allowExternal, "staging reset endpoint");
    } catch (error) {
      throw new RunnerConfigError(errorMessage(error));
    }
    staging = {
      seedEndpoint: cfg.seedEndpoint,
      resetEndpoint: cfg.resetEndpoint,
      allowExternal,
      seed: auth.seed ?? {},
    };
  }

  const rawStoragePath = plan.target.storageStatePath ?? auth?.storageStatePath;
  let storageStatePath: string | undefined;
  if (rawStoragePath !== undefined) {
    if (isAbsolute(rawStoragePath)) {
      throw new RunnerConfigError(`storageStatePath must be a relative project path: ${rawStoragePath}`);
    }
    const candidate = resolve(cwd, rawStoragePath);
    const rel = relative(cwd, candidate);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      throw new RunnerConfigError(`storageStatePath escapes the project directory: ${rawStoragePath}`);
    }
    let raw: string;
    try {
      raw = await readFile(candidate, "utf8");
    } catch (error) {
      throw new RunnerConfigError(`cannot read storageStatePath ${rawStoragePath}: ${errorMessage(error)}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new RunnerConfigError(`invalid JSON in storageStatePath ${rawStoragePath}: ${errorMessage(error)}`);
    }
    validateStorageStateData(parsed, rawStoragePath);
    storageStatePath = candidate;
  }
  return {
    mockRoutes: [...(auth?.mockRoutes ?? [])],
    ...(storageStatePath !== undefined ? { storageStatePath } : {}),
    ...(auth?.seed?.localStorage !== undefined ? { storageInit: auth.seed.localStorage } : {}),
    ...(auth?.seed?.sessionStorage !== undefined ? { sessionStorageInit: auth.seed.sessionStorage } : {}),
    ...(auth?.seed?.cookies !== undefined ? { cookies: auth.seed.cookies } : {}),
    ...(staging !== undefined ? { staging } : {}),
  };
}

async function callStagingEndpoint(input: {
  readonly endpoint: string;
  readonly baseUrl: string;
  readonly allowExternal: boolean;
  readonly label: string;
  readonly body: unknown;
}): Promise<void> {
  let url: URL;
  try {
    url = assertAuthEndpointAllowed(input.endpoint, input.baseUrl, input.allowExternal, input.label);
  } catch (error) {
    throw new RunnerConfigError(errorMessage(error));
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(input.body),
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`${input.label} returned HTTP ${response.status} (${url.toString()})`);
    }
  } catch (error) {
    throw new Error(`${input.label} request failed (${url.toString()}): ${errorMessage(error)}`);
  } finally {
    clearTimeout(timer);
  }
}

function resolveAuthCookies(
  cookies: readonly AuthCookie[] | undefined,
  baseUrl: string,
): AuthCookie[] | undefined {
  if (!cookies || cookies.length === 0) return undefined;
  let origin: string | undefined;
  try {
    origin = new URL(baseUrl).origin;
  } catch {
    origin = undefined;
  }
  return cookies.map((cookie) => {
    if (cookie.url !== undefined || cookie.domain !== undefined) return cookie;
    const base = {
      name: cookie.name,
      value: cookie.value,
      ...(cookie.expires !== undefined ? { expires: cookie.expires } : {}),
      ...(cookie.httpOnly !== undefined ? { httpOnly: cookie.httpOnly } : {}),
      ...(cookie.secure !== undefined ? { secure: cookie.secure } : {}),
      ...(cookie.sameSite !== undefined ? { sameSite: cookie.sameSite } : {}),
    };
    if (origin !== undefined) return { ...base, url: origin };
    return { ...base, domain: "localhost", path: cookie.path ?? "/" };
  });
}

export async function runPlan(options: RunOverrides = {}): Promise<RunSummary> {
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const cwd = options.cwd ?? process.cwd();
  const { plan: rawPlan, path: planPath } =
    options.urlOnlyFallback === true && options.url !== undefined
      ? { plan: createMinimalWebPlan(options.url), path: "(minimal web-url plan)" }
      : await loadPlan(cwd, options.planPath);
  const overridden = applyOverrides(rawPlan, options);
  applyAuthOverrides(overridden, options);
  const validated = TestPlanSchema.safeParse(overridden);
  if (!validated.success) throw configErrorFromIssues(planPath, validated.error.issues);
  const plan = validated.data;
  const authRuntime = await resolvePlanAuth(cwd, plan, {
    ...(options.authAllowExternal === true ? { allowExternal: true } : {}),
  });

  const matrixStrategy = parseMatrixStrategy(options.matrix);
  const statesOverride = parseStatesOption(options.states);
  const maxCombinations = requireIntOption("--max-combinations", options.maxCombinations ?? DEFAULT_MAX_COMBINATIONS, 1);
  const maxDepth = requireIntOption("--max-depth", options.maxDepth ?? 2, 0);
  const maxActions = requireIntOption("--max-actions", options.maxActions ?? 25, 0);
  const maxTimeMs = requireIntOption("--max-time-ms", options.maxTimeMs ?? 30_000, 1);

  let profiles: DeviceProfile[];
  try {
    profiles = resolveDeviceProfiles(plan.devices.classes, plan.devices.orientation);
  } catch (error) {
    throw new RunnerConfigError(errorMessage(error));
  }

  const registry = createPluginRegistry();
  const modules = splitList(options.modules);
  const disableModules = splitList(options.disableModules);
  let selectedPlugins: QaPlugin[];
  try {
    selectedPlugins = registry.filter({
      ...(modules ? { modules } : {}),
      ...(disableModules ? { disableModules } : {}),
    });
  } catch (error) {
    throw new RunnerConfigError(errorMessage(error));
  }
  const denySet = new Set(disableModules ?? []);
  if (
    options.explore === true &&
    registry.has(MODULE_EXPLORER_ID) &&
    !denySet.has(MODULE_EXPLORER_ID) &&
    !selectedPlugins.some((plugin) => plugin.id === MODULE_EXPLORER_ID)
  ) {
    const explorer = registry.get(MODULE_EXPLORER_ID);
    if (explorer) selectedPlugins = [...selectedPlugins, explorer];
  }
  // Reporters are output plugins: keep the default-enabled ones active even when --modules
  // allowlists only functional modules, unless the user explicitly disables them.
  const defaultReporterIds: readonly string[] = [REPORTER_JSON_ID, REPORTER_HTML_ID];
  for (const reporterId of defaultReporterIds) {
    if (denySet.has(reporterId)) continue;
    if (selectedPlugins.some((plugin) => plugin.id === reporterId)) continue;
    const reporter = registry.get(reporterId);
    if (reporter) selectedPlugins = [...selectedPlugins, reporter];
  }
  // Allow enabling the cloud stub through --modules reporter-cloud (it stays disabled by default).
  if ((modules ?? []).includes(REPORTER_CLOUD_ID) && !denySet.has(REPORTER_CLOUD_ID)) {
    if (!selectedPlugins.some((plugin) => plugin.id === REPORTER_CLOUD_ID)) {
      const cloud = registry.get(REPORTER_CLOUD_ID);
      if (cloud) selectedPlugins = [...selectedPlugins, cloud];
    }
  }

  const runId = options.runId ?? `run-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
  const artifactRoot = resolve(cwd, options.artifactRoot ?? DEFAULT_ARTIFACT_ROOT);
  const artifacts: ArtifactStore = new LocalArtifactStore(artifactRoot);
  const baselineStore: ArtifactStore = new LocalArtifactStore(cwd);
  const selectedPluginIds = new Set(selectedPlugins.map((plugin) => plugin.id));
  const updateBaselines = options.updateBaselines ?? false;

  interface FlowEntry {
    readonly id: string;
    readonly steps: TestPlan["steps"];
  }
  const allFlows: FlowEntry[] = [
    ...(plan.steps.length > 0 ? [{ id: "main", steps: plan.steps }] : []),
    ...plan.flows.map((flow) => ({ id: flow.id, steps: flow.steps })),
  ];
  const flows = options.flow ? allFlows.filter((flow) => flow.id === options.flow) : allFlows;
  if (flows.length === 0) {
    throw new RunnerConfigError(
      options.flow
        ? `Unknown --flow "${options.flow}". Available: ${allFlows.map((flow) => flow.id).join(", ") || "(none)"}`
        : "Plan has no steps or flows to execute",
    );
  }

  const gate = createLocalEntitlementGate();
  const matrixEnabled = selectedPluginIds.has(MODULE_MATRIX_ID);
  let matrixPlan: MatrixPlan | undefined;
  let combinations: readonly MatrixCombination[];
  if (matrixEnabled) {
    const effectiveMax = Number.isFinite(gate.limits.maxCombinations)
      ? Math.min(maxCombinations, gate.limits.maxCombinations)
      : maxCombinations;
    try {
      matrixPlan = generateMatrixPlan(plan, {
        strategy: matrixStrategy,
        maxCombinations: effectiveMax,
        ...(statesOverride ? { states: statesOverride } : {}),
      });
    } catch (error) {
      if (error instanceof MatrixCombinationLimitError) throw new RunnerConfigError(error.message);
      throw new RunnerConfigError(errorMessage(error));
    }
    combinations = matrixPlan.combinations;
    if (matrixPlan.strategy === "full") {
      console.log(
        `Matrix full: total runs = ${matrixPlan.totalRuns} (max-combinations=${matrixPlan.maxCombinations})`,
      );
    }
  } else {
    combinations = legacyCombinations(plan, profiles);
  }
  const deviceCount = new Set(combinations.map((combo) => combo.deviceClass)).size || profiles.length;
  enforceEntitlementLimits(gate, { devices: deviceCount, combinations: combinations.length });

  const cleanup = new CleanupManager();
  cleanup.install();
  const abortController = new AbortController();
  cleanup.register("abort-target-lifecycle", () => {
    abortController.abort();
  });

  let adapter: ReturnType<typeof createTargetAdapter> | undefined;
  let prepared: PreparedTarget | undefined;
  let networkPolicy: NetworkPolicy = { allowHosts: [], blockExternal: true };

  const cases: RunCaseResult[] = [];
  let explorerReport: RunExplorerResult | undefined;
  let lastReport: QaReport | undefined;
  let stagingSeedApplied = false;

  try {
    adapter = createTargetAdapter(plan.target.type);
    prepared = await adapter.prepare(plan.target, { cwd, signal: abortController.signal });
    networkPolicy = adapter.defaultNetworkPolicy(plan.target);
    cleanup.register("target-cleanup", async () => {
      await adapter?.cleanup(prepared, { cwd, signal: abortController.signal });
    });

    if (authRuntime.staging !== undefined) {
      try {
        await callStagingEndpoint({
          endpoint: authRuntime.staging.seedEndpoint,
          baseUrl: prepared.baseUrl,
          allowExternal: authRuntime.staging.allowExternal,
          label: "staging seed endpoint",
          body: { seed: authRuntime.staging.seed, baseUrl: prepared.baseUrl },
        });
        stagingSeedApplied = true;
      } catch (error) {
        if (error instanceof RunnerConfigError) throw error;
        throw new RunnerConfigError(`Staging seed failed: ${errorMessage(error)}`);
      }
    }

    const runMeta: Record<string, unknown> = {
      targetType: plan.target.type,
      baseUrl: prepared.baseUrl,
      networkPolicy,
      artifacts,
      baselineStore,
      updateBaselines,
      selectedPlugins: [...selectedPluginIds],
      ...(matrixPlan
        ? { matrix: { strategy: matrixPlan.strategy, totalRuns: matrixPlan.totalRuns, maxCombinations: matrixPlan.maxCombinations } }
        : {}),
    };
    await invokeHook(selectedPlugins, "onBeforeRun", makeHookContext(runId, cwd, runMeta, plan));

    for (const combo of combinations) {
      const profile = getDeviceProfile(combo.deviceClass, combo.orientation);
      for (const flow of flows) {
        const baseLabel = buildArtifactLabel(profile, combo.colorScheme, combo.dataState, flow.id);
        const label = matrixPlan ? `${baseLabel}__${combo.id}` : baseLabel;
        const comboExtras = {
          reducedMotion: combo.reducedMotion,
          network: combo.network,
          cpuThrottle: combo.cpuThrottle,
          ...(combo.locale !== undefined ? { locale: combo.locale } : {}),
          ...(combo.timezone !== undefined ? { timezone: combo.timezone } : {}),
        };

        if (combo.status !== "READY") {
          cases.push({
            label,
            flowId: flow.id,
            deviceClass: profile.deviceClass,
            orientation: profile.orientation,
            colorScheme: combo.colorScheme,
            dataState: combo.dataState,
            status: combo.status,
            reason: combo.statusReason ?? `Matrix combination status ${combo.status}`,
            steps: [],
            ...comboExtras,
          });
          continue;
        }

        const mergedRoutes = mergeMockRoutes(
          [...plan.target.mockRoutes, ...authRuntime.mockRoutes],
          combo.dataStateSetup?.mockRoutes,
        );
        const mergedStorageInit = {
          ...(authRuntime.storageInit ?? {}),
          ...(combo.dataStateSetup?.localStorage ?? {}),
        };
        const authCookies = resolveAuthCookies(authRuntime.cookies, prepared.baseUrl);
        const sessionStorageInit =
          authRuntime.sessionStorageInit && Object.keys(authRuntime.sessionStorageInit).length > 0
            ? authRuntime.sessionStorageInit
            : undefined;
        const driver = new PlaywrightDriver({
          runId,
          artifactStore: artifacts,
          artifactLabel: label,
          artifactPrefix: runId,
          recordAll: options.recordAll ?? false,
          headed: options.headed ?? false,
          minTapTargetPx: plan.globalChecks.minTapTargetPx,
        });
        const unregisterDriver = cleanup.register(`driver-${label}`, async () => {
          await driver.markFailure({
            error: new Error("Run interrupted by process signal"),
            interruptedBy: "SIGINT/SIGTERM",
          });
          await driver.close();
        });

        let stepResults: readonly StepResult[] = [];
        let failure: unknown;
        let passed = false;
        let hookMetaRef: Record<string, unknown> | undefined;
        let diagnostics: DriverDiagnostics | undefined;

        try {
          await driver.launch({
            baseUrl: prepared.baseUrl,
            deviceClass: profile.deviceClass,
            orientation: profile.orientation,
            colorScheme: combo.colorScheme,
            reducedMotion: combo.reducedMotion,
            network: combo.network,
            cpuThrottle: combo.cpuThrottle,
            ...(combo.locale !== undefined ? { locale: combo.locale } : {}),
            ...(combo.timezone !== undefined ? { timezone: combo.timezone } : {}),
            ...(plan.target.rootSelector !== undefined ? { rootSelector: plan.target.rootSelector } : {}),
            mockRoutes: mergedRoutes,
            dataState: combo.dataState,
            ...(combo.dataStateSetup?.offline ? { offline: true } : {}),
            ...(Object.keys(mergedStorageInit).length > 0 ? { storageInit: mergedStorageInit } : {}),
            ...(sessionStorageInit !== undefined ? { sessionStorageInit } : {}),
            ...(authCookies !== undefined ? { cookiesInit: authCookies } : {}),
            ...(authRuntime.storageStatePath !== undefined
              ? { storageStatePath: authRuntime.storageStatePath }
              : {}),
          });

          const hookMeta = driver.getHookMeta();
          hookMetaRef = hookMeta;
          hookMeta.networkPolicy = networkPolicy;
          hookMeta.mockRoutes = mergedRoutes;
          hookMeta.blockedExternal ??= [];
          hookMeta.artifacts = artifacts;
          hookMeta.baselineStore = baselineStore;
          hookMeta.artifactPrefix = `${runId}/${label}`;
          hookMeta.deviceClass = profile.deviceClass;
          hookMeta.orientation = profile.orientation;
          hookMeta.colorScheme = combo.colorScheme;
          hookMeta.dataState = combo.dataState;
          hookMeta.reducedMotion = combo.reducedMotion;
          hookMeta.network = combo.network;
          hookMeta.cpuThrottle = combo.cpuThrottle;
          hookMeta.matrixCombination = combo;
          if (combo.locale !== undefined) hookMeta.locale = combo.locale;
          if (combo.timezone !== undefined) hookMeta.timezone = combo.timezone;
          hookMeta.flowId = flow.id;
          hookMeta.hasTouch = profile.hasTouch;
          hookMeta.isMobile = profile.isMobile;
          hookMeta.updateBaselines = updateBaselines;
          hookMeta.selectedPlugins = [...selectedPluginIds];
          if (plan.target.rootSelector !== undefined) hookMeta.rootSelector = plan.target.rootSelector;
          await invokeHook(
            selectedPlugins,
            "onContextCreate",
            makeHookContext(runId, cwd, hookMeta, plan),
          );

          const runner = new ActionRunner({
            driver,
            plan,
            baseUrl: prepared.baseUrl,
            artifacts,
            artifactPrefix: `${runId}/${label}`,
            runId,
            cwd,
            registry,
            plugins: selectedPlugins,
            hookMeta,
          });
          const flowResult = await runner.runSteps(flow.steps, flow.id);
          stepResults = flowResult.steps;
          if (!flowResult.ok) {
            failure = flowResult.error ?? new Error(`Flow ${flow.id} failed`);
          } else {
            try {
              await invokeHook(selectedPlugins, "onAfterFlow", makeHookContext(runId, cwd, hookMeta, plan));
              const diagnostics = await driver.getDiagnostics();
              const diagnosticFailure = checkDiagnostics(plan, diagnostics, {
                skipConsoleNet: selectedPluginIds.has(PROBE_CONSOLE_NET_ID),
              });
              if (diagnosticFailure) {
                failure = new Error(diagnosticFailure);
              } else if (plan.globalChecks.horizontalOverflow) {
                const layout = selectedPluginIds.has(PROBE_LAYOUT_ID)
                  ? await runLayoutProbe(hookMeta, {
                      trigger: "final",
                      checks: ["no-horizontal-overflow"],
                      includeInternal: false,
                    })
                  : await driver.checkLayout({ checks: ["no-horizontal-overflow"] });
                if (!layout.passed) failure = new Error(layout.message ?? "Horizontal overflow detected");
              }
            } catch (error) {
              failure = error;
            }
            if (failure !== undefined) {
              await driver.markFailure({ error: failure, stepLog: runner.getStepLog() });
              await invokeHook(
                selectedPlugins,
                "onFailure",
                makeHookContext(runId, cwd, hookMeta, plan, { error: failure }),
              );
            }
          }
          passed = failure === undefined;
        } catch (error) {
          failure = error;
          passed = false;
          await driver.markFailure({ error, stepLog: stepResults.map((step) => `${step.index + 1}. ${step.action}`) });
        } finally {
          if (hookMetaRef) {
            try {
              diagnostics = await driver.getDiagnostics();
            } catch {
              diagnostics = undefined;
            }
          }
          await driver.close();
          unregisterDriver();
        }

        const keys = driver.getArtifactKeys();
        const blockedRaw = hookMetaRef?.blockedExternal;
        const blockedExternal = Array.isArray(blockedRaw) ? (blockedRaw as BlockedExternalRequest[]) : [];
        cases.push({
          label,
          flowId: flow.id,
          deviceClass: profile.deviceClass,
          orientation: profile.orientation,
          colorScheme: combo.colorScheme,
          dataState: combo.dataState,
          status: passed ? "passed" : "failed",
          ...(!passed ? { error: errorMessage(failure), reason: errorMessage(failure), failureDir: keys.failureDir } : {}),
          ...(passed && options.recordAll ? { video: keys.video } : !passed ? { video: keys.video } : {}),
          steps: stepResults,
          ...(diagnostics !== undefined ? { diagnostics } : {}),
          ...(blockedExternal.length > 0 ? { blockedExternal: [...blockedExternal] } : {}),
          ...comboExtras,
        });
      }
    }

    if (selectedPluginIds.has(MODULE_EXPLORER_ID)) {
      const exploreBaseUrl = prepared.baseUrl;
      const exploreProfile =
        profiles[0] ?? getDeviceProfile(combinations[0]?.deviceClass ?? "desktop", combinations[0]?.orientation ?? "landscape");
      const exploreColorScheme = plan.matrix.colorScheme[0] ?? "light";
      const exploreReducedMotion = plan.matrix.reducedMotion[0] ?? "no-preference";
      const exploreLocale = plan.matrix.locale?.[0];
      const exploreTimezone = plan.matrix.timezone?.[0];
      const exploreLabel = `explorer__${exploreProfile.deviceClass}__${exploreProfile.orientation}__${exploreColorScheme}__default__explore`;
      const exploreRoutes = mergeMockRoutes(
        [...plan.target.mockRoutes, ...authRuntime.mockRoutes],
        undefined,
      );
      const exploreStorageInit =
        authRuntime.storageInit && Object.keys(authRuntime.storageInit).length > 0
          ? authRuntime.storageInit
          : undefined;
      const exploreSessionStorageInit =
        authRuntime.sessionStorageInit && Object.keys(authRuntime.sessionStorageInit).length > 0
          ? authRuntime.sessionStorageInit
          : undefined;
      const exploreCookies = resolveAuthCookies(authRuntime.cookies, prepared.baseUrl);
      const driver = new PlaywrightDriver({
        runId,
        artifactStore: artifacts,
        artifactLabel: exploreLabel,
        artifactPrefix: runId,
        recordAll: false,
        headed: options.headed ?? false,
        minTapTargetPx: plan.globalChecks.minTapTargetPx,
      });
      const unregisterExplorer = cleanup.register(`driver-${exploreLabel}`, async () => {
        await driver.close();
      });
      try {
        await driver.launch({
          baseUrl: prepared.baseUrl,
          deviceClass: exploreProfile.deviceClass,
          orientation: exploreProfile.orientation,
          colorScheme: exploreColorScheme,
          reducedMotion: exploreReducedMotion,
          network: "online",
          cpuThrottle: 1,
          ...(exploreLocale !== undefined ? { locale: exploreLocale } : {}),
          ...(exploreTimezone !== undefined ? { timezone: exploreTimezone } : {}),
          ...(plan.target.rootSelector !== undefined ? { rootSelector: plan.target.rootSelector } : {}),
          mockRoutes: exploreRoutes,
          ...(exploreStorageInit !== undefined ? { storageInit: exploreStorageInit } : {}),
          ...(exploreSessionStorageInit !== undefined
            ? { sessionStorageInit: exploreSessionStorageInit }
            : {}),
          ...(exploreCookies !== undefined ? { cookiesInit: exploreCookies } : {}),
          ...(authRuntime.storageStatePath !== undefined
            ? { storageStatePath: authRuntime.storageStatePath }
            : {}),
        });
        const hookMeta = driver.getHookMeta();
        hookMeta.networkPolicy = networkPolicy;
        hookMeta.mockRoutes = exploreRoutes;
        hookMeta.blockedExternal ??= [];
        hookMeta.artifacts = artifacts;
        hookMeta.baselineStore = baselineStore;
        hookMeta.artifactPrefix = `${runId}/${exploreLabel}`;
        hookMeta.deviceClass = exploreProfile.deviceClass;
        hookMeta.orientation = exploreProfile.orientation;
        hookMeta.colorScheme = exploreColorScheme;
        hookMeta.dataState = "default";
        hookMeta.reducedMotion = exploreReducedMotion;
        hookMeta.network = "online";
        hookMeta.flowId = "explore";
        hookMeta.hasTouch = exploreProfile.hasTouch;
        hookMeta.isMobile = exploreProfile.isMobile;
        hookMeta.updateBaselines = updateBaselines;
        hookMeta.selectedPlugins = [...selectedPluginIds];
        if (plan.target.rootSelector !== undefined) hookMeta.rootSelector = plan.target.rootSelector;
        await invokeHook(selectedPlugins, "onContextCreate", makeHookContext(runId, cwd, hookMeta, plan));
        const result = await runExplorer(driver.getPage(), {
          baseUrl: exploreBaseUrl,
          maxDepth,
          maxActions,
          maxTimeMs,
          allowDestructive: options.allowDestructive ?? false,
          resetContext: async () => {
            await driver.goto(exploreBaseUrl);
          },
        });
        let artifact: string | undefined;
        try {
          artifact = await artifacts.save(
            artifacts.getRelativeKey(runId, exploreLabel, "explorer.json"),
            JSON.stringify(result, null, 2),
          );
        } catch (saveError) {
          console.error(`Could not save explorer.json: ${errorMessage(saveError)}`);
        }
        explorerReport = { ...result, ...(artifact !== undefined ? { artifact } : {}) };
      } catch (error) {
        explorerReport = {
          startUrl: prepared.baseUrl,
          screens: [],
          elements: [],
          transitions: [],
          skipped: [],
          stats: {
            screens: 0,
            transitions: 0,
            actions: 0,
            skipped: 0,
            durationMs: 0,
            truncated: { depth: false, actions: false, time: false },
          },
          limits: { maxDepth, maxActions, maxTimeMs },
          error: errorMessage(error),
        };
      } finally {
        await driver.close();
        unregisterExplorer();
      }
    }

    const relativeArtifactRoot = toRelativeArtifactRoot(cwd, artifactRoot);
    const report = await buildQaReport({
      cwd,
      artifactRoot: relativeArtifactRoot,
      ...(process.env.QA_PROJECT_ID?.trim() ? { projectId: process.env.QA_PROJECT_ID.trim() } : {}),
      runId,
      startedAt,
      durationMs: Date.now() - startedAtMs,
      target: { type: plan.target.type, baseUrl: prepared.baseUrl },
      cases,
      ...(explorerReport !== undefined ? { explorer: explorerReport } : {}),
      ...(matrixPlan
        ? {
            matrixSummary: {
              strategy: matrixPlan.strategy,
              totalRuns: matrixPlan.totalRuns,
              maxCombinations: matrixPlan.maxCombinations,
              skipped: matrixPlan.skipped,
              notConfigured: matrixPlan.notConfigured,
              notes: matrixPlan.notes,
            },
          }
        : {}),
      plugins: registry.list().map((plugin) => ({
        id: plugin.id,
        name: plugin.name,
        kind: plugin.kind,
        defaultEnabled: plugin.defaultEnabled,
      })),
      selectedPluginIds: selectedPlugins.map((plugin) => plugin.id),
      ...(disableModules ? { disabledModules: disableModules } : {}),
      ...(modules ? { allowedModules: modules } : {}),
      artifacts,
    });
    const reportErrors = validateReportStructure(report);
    if (reportErrors.length > 0) {
      console.error(`Report structure warnings: ${reportErrors.slice(0, 5).join("; ")}`);
    }
    lastReport = report;
    const reportMeta: Record<string, unknown> = {
      cases: cases.length,
      passed: cases.filter((item) => item.status === "passed").length,
      artifacts,
      report,
      reportArtifactRoot: relativeArtifactRoot,
      ...(matrixPlan
        ? {
            matrix: {
              strategy: matrixPlan.strategy,
              totalRuns: matrixPlan.totalRuns,
              maxCombinations: matrixPlan.maxCombinations,
              skipped: matrixPlan.skipped,
              notConfigured: matrixPlan.notConfigured,
            },
          }
        : {}),
      ...(explorerReport
        ? {
            explorer: {
              screens: explorerReport.screens.length,
              transitions: explorerReport.transitions.length,
              skipped: explorerReport.skipped.length,
              artifact: explorerReport.artifact ?? null,
            },
          }
        : {}),
    };
    await invokeHook(selectedPlugins, "onReport", makeHookContext(runId, cwd, reportMeta, plan));
  } finally {
    if (stagingSeedApplied && authRuntime.staging !== undefined) {
      try {
        await callStagingEndpoint({
          endpoint: authRuntime.staging.resetEndpoint,
          baseUrl: prepared?.baseUrl ?? plan.target.baseUrl,
          allowExternal: authRuntime.staging.allowExternal,
          label: "staging reset endpoint",
          body: { baseUrl: prepared?.baseUrl ?? plan.target.baseUrl, reset: true },
        });
      } catch (resetError) {
        console.error(`Staging reset warning: ${errorMessage(resetError)}`);
      }
    }
    try {
      if (adapter) await adapter.cleanup(prepared, { cwd, signal: abortController.signal });
    } catch (cleanupError) {
      console.error(`Target cleanup error: ${errorMessage(cleanupError)}`);
    }
    await cleanup.runAll();
    cleanup.uninstall();
  }

  const passedCount = cases.filter((item) => item.status === "passed").length;
  const failedCount = cases.filter((item) => item.status === "failed").length;
  const skippedCount = cases.filter((item) => item.status === "SKIPPED").length;
  const notConfiguredCount = cases.filter((item) => item.status === "NOT_CONFIGURED").length;
  return {
    runId,
    artifactRoot,
    total: cases.length,
    passed: passedCount,
    failed: failedCount,
    ...(skippedCount > 0 ? { skipped: skippedCount } : {}),
    ...(notConfiguredCount > 0 ? { notConfigured: notConfiguredCount } : {}),
    ...(matrixPlan
      ? {
          matrix: {
            strategy: matrixPlan.strategy,
            totalRuns: matrixPlan.totalRuns,
            maxCombinations: matrixPlan.maxCombinations,
            skipped: matrixPlan.skipped,
            notConfigured: matrixPlan.notConfigured,
            notes: matrixPlan.notes,
          },
        }
      : {}),
    ...(explorerReport ? { explorer: explorerReport } : {}),
    ...(lastReport !== undefined ? { report: lastReport } : {}),
    cases,
    exitCode: failedCount === 0 ? 0 : 1,
  };
}
