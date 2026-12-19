import { z } from "zod";

export const SCHEMA_VERSION = 1 as const;
export const SchemaVersionSchema = z.literal(SCHEMA_VERSION);

export const TARGET_TYPES = ["vite-pwa", "web-url", "ios-native", "android-native", "desktop-app"] as const;
export const TargetTypeSchema = z.enum(TARGET_TYPES);
export type TargetType = z.infer<typeof TargetTypeSchema>;

export const BASE_DEVICE_CLASSES = ["android-phone", "ios-phone", "desktop", "ipad", "android-tablet"] as const;
export const OPTIONAL_DEVICE_CLASSES = ["desktop-webkit"] as const;
export const DEVICE_CLASSES = [...BASE_DEVICE_CLASSES, ...OPTIONAL_DEVICE_CLASSES] as const;
export const DEVICE_ALIAS_NAMES = ["all", "mobile", "tablets", "desktop"] as const;
export const DEVICE_SELECTORS = [
  "all",
  "mobile",
  "tablets",
  "desktop",
  "android-phone",
  "ios-phone",
  "desktop-webkit",
  "ipad",
  "android-tablet",
] as const;

export type DeviceClass = (typeof DEVICE_CLASSES)[number];
export type DeviceAlias = (typeof DEVICE_ALIAS_NAMES)[number];
export type DeviceSelector = (typeof DEVICE_SELECTORS)[number];

/** `desktop-webkit` is opt-in: it is included only when listed explicitly. */
export const DEVICE_ALIASES = {
  all: BASE_DEVICE_CLASSES,
  mobile: ["android-phone", "ios-phone"],
  tablets: ["ipad", "android-tablet"],
  desktop: ["desktop"],
} as const satisfies Record<DeviceAlias, readonly DeviceClass[]>;

export function expandDeviceSelectors(selectors: readonly DeviceSelector[]): DeviceClass[] {
  const resolved = new Set<DeviceClass>();
  for (const selector of selectors) {
    if (selector in DEVICE_ALIASES) {
      for (const deviceClass of DEVICE_ALIASES[selector as DeviceAlias]) resolved.add(deviceClass);
    } else {
      resolved.add(selector as DeviceClass);
    }
  }
  return [...resolved];
}

export const DeviceClassSchema = z.enum(DEVICE_CLASSES);
export const DeviceSelectorSchema = z.enum(DEVICE_SELECTORS);

export const ORIENTATIONS = ["portrait", "landscape", "both"] as const;
export const OrientationSchema = z.enum(ORIENTATIONS);
export type Orientation = z.infer<typeof OrientationSchema>;
export type ResolvedOrientation = Exclude<Orientation, "both">;
export const ViewportOrientationSchema = z.enum(["portrait", "landscape"]);

export const COLOR_SCHEMES = ["light", "dark"] as const;
export const ColorSchemeSchema = z.enum(COLOR_SCHEMES);
export type ColorScheme = z.infer<typeof ColorSchemeSchema>;

export const REDUCED_MOTIONS = ["no-preference", "reduce"] as const;
export const ReducedMotionSchema = z.enum(REDUCED_MOTIONS);
export type ReducedMotion = z.infer<typeof ReducedMotionSchema>;

export const NETWORK_PROFILES = ["online", "slow-3g", "offline"] as const;
export const NetworkProfileSchema = z.enum(NETWORK_PROFILES);
export type NetworkProfile = z.infer<typeof NetworkProfileSchema>;

export const CPU_THROTTLES = [1, 4] as const;
export const CpuThrottleSchema = z.union([z.literal(1), z.literal(4)]);
export type CpuThrottle = z.infer<typeof CpuThrottleSchema>;

export const DATA_STATES = ["default", "empty", "edge", "loading", "error", "offline"] as const;
export const DataStateSchema = z.enum(DATA_STATES);
export type DataState = z.infer<typeof DataStateSchema>;

export const STORAGE_AREAS = ["local", "session"] as const;
export const StorageAreaSchema = z.enum(STORAGE_AREAS);
export type StorageArea = z.infer<typeof StorageAreaSchema>;

export const SCROLL_BLOCKS = ["start", "center", "end", "nearest"] as const;
export const ScrollBlockSchema = z.enum(SCROLL_BLOCKS);
export type ScrollBlock = z.infer<typeof ScrollBlockSchema>;

export const WAIT_STATES = ["visible", "hidden", "attached", "detached"] as const;
export const WaitStateSchema = z.enum(WAIT_STATES);
export type WaitState = z.infer<typeof WaitStateSchema>;

export const LAYOUT_CHECKS = ["no-horizontal-overflow", "within-viewport", "tap-target-size"] as const;
export const LayoutCheckSchema = z.enum(LAYOUT_CHECKS);
export type LayoutCheck = z.infer<typeof LayoutCheckSchema>;
export const DEFAULT_LAYOUT_CHECKS = LAYOUT_CHECKS;

const nonEmpty = z.string().min(1);
const KeyString = nonEmpty.max(512);
const TimeoutMsSchema = z.number().int().min(0).max(600_000);
const IdentifierSchema = nonEmpty.max(64).regex(/^[a-z][a-z0-9]*(?:[-_.][a-z0-9]+)*$/, "Expected lowercase slug");
export const ModuleIdSchema = IdentifierSchema;

export const LocaleSchema = nonEmpty.max(35).regex(/^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})*$/, "Invalid locale tag");
export const TimezoneSchema = nonEmpty.max(64).refine((value) => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}, "Invalid IANA timezone");

export const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const;
export const HttpMethodSchema = z.enum(HTTP_METHODS);
export type HttpMethod = z.infer<typeof HttpMethodSchema>;

export const MockRouteSchema = z.strictObject({
  url: nonEmpty.max(2048),
  method: HttpMethodSchema.default("GET"),
  status: z.number().int().min(100).max(599).default(200),
  headers: z.record(z.string(), z.string()).optional(),
  body: z.json().optional(),
  delayMs: z.number().int().min(0).max(60_000).optional(),
});
export type MockRoute = z.infer<typeof MockRouteSchema>;

const AuthCookieSchema = z.object({
  name: nonEmpty.max(256),
  value: z.string().max(16_384),
  url: nonEmpty.max(2048).optional(),
  domain: nonEmpty.max(253).optional(),
  path: nonEmpty.max(2048).optional(),
  expires: z.number().optional(),
  httpOnly: z.boolean().optional(),
  secure: z.boolean().optional(),
  sameSite: z.enum(["Strict", "Lax", "None"]).optional(),
});
export type AuthCookie = z.infer<typeof AuthCookieSchema>;

export const AuthSeedSchema = z.strictObject({
  localStorage: z.record(z.string(), z.string()).optional(),
  sessionStorage: z.record(z.string(), z.string()).optional(),
  cookies: z.array(AuthCookieSchema).max(128).optional(),
});
export type AuthSeed = z.infer<typeof AuthSeedSchema>;

export function isLocalAuthHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1";
}

/** Resolves a staging endpoint (absolute http(s) URL or path relative to baseUrl) and validates its shape. */
export function resolveAuthEndpointUrl(endpoint: string, baseUrl: string): URL {
  let parsed: URL;
  if (endpoint.startsWith("/") && !endpoint.startsWith("//")) {
    let base: URL;
    try {
      base = new URL(baseUrl);
    } catch {
      throw new Error(`Invalid baseUrl "${baseUrl}" for resolving auth endpoint "${endpoint}"`);
    }
    if (base.protocol !== "http:" && base.protocol !== "https:") {
      throw new Error(`Auth endpoint baseUrl must be http(s): "${baseUrl}"`);
    }
    parsed = new URL(endpoint, base);
  } else {
    try {
      parsed = new URL(endpoint);
    } catch {
      throw new Error(`Invalid auth endpoint URL "${endpoint}" (expected http(s) URL or /path)`);
    }
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Auth endpoint must use http(s): "${endpoint}"`);
  }
  return parsed;
}

export function assertAuthEndpointAllowed(
  endpoint: string,
  baseUrl: string,
  allowExternal: boolean,
  label: string,
): URL {
  const url = resolveAuthEndpointUrl(endpoint, baseUrl);
  if (!isLocalAuthHostname(url.hostname) && !allowExternal) {
    throw new Error(
      `${label} points to external/prod host "${url.hostname}": sending seed/reset/mocks there is blocked without explicit --auth-allow-external confirmation`,
    );
  }
  return url;
}

const DevBypassConfigSchema = z.strictObject({
  envFlag: nonEmpty.max(128),
  storageKey: nonEmpty.max(256),
  allowedHosts: z.array(nonEmpty.max(253).regex(/^\S+$/, "Host must not contain whitespace")).max(16),
  devOnly: z.literal(true),
  scaffoldPath: nonEmpty.max(512).optional(),
});
export type DevBypassConfig = z.infer<typeof DevBypassConfigSchema>;

const StagingAuthConfigSchema = z.strictObject({
  seedEndpoint: nonEmpty.max(2048),
  resetEndpoint: nonEmpty.max(2048),
  allowExternal: z.boolean().optional(),
});
export type StagingAuthConfig = z.infer<typeof StagingAuthConfigSchema>;

export const AuthConfigSchema = z.strictObject({
  mode: z.enum(["mock-session", "storage-state", "dev-bypass", "staging-seed"]).optional(),
  seed: AuthSeedSchema.optional(),
  mockRoutes: z.array(MockRouteSchema).max(128).optional(),
  storageStatePath: nonEmpty.max(2048).optional(),
  devBypass: DevBypassConfigSchema.optional(),
  staging: StagingAuthConfigSchema.optional(),
  authGuards: z.array(z.string().max(500)).max(64).optional(),
  storageKeys: z.array(
    z.object({
      area: z.enum(["local", "session", "cookie"]),
      key: z.string().max(512),
    }),
  ).max(128).optional(),
  cookieNames: z.array(z.string().max(256)).max(64).optional(),
  authRoutes: z.array(z.string().max(2048)).max(128).optional(),
  protectedRoutes: z.array(z.string().max(2048)).max(128).optional(),
  loginRoute: nonEmpty.max(2048).optional(),
});
export type AuthConfig = z.infer<typeof AuthConfigSchema>;

export const PlaywrightStorageStateSchema = z.object({
  cookies: z.array(
    z.object({
      name: nonEmpty.max(512),
      value: z.string().max(16_384),
      domain: nonEmpty.max(253).optional(),
      path: nonEmpty.max(2048).optional(),
      expires: z.number().optional(),
      httpOnly: z.boolean().optional(),
      secure: z.boolean().optional(),
      sameSite: z.enum(["Strict", "Lax", "None"]).optional(),
    }),
  ).max(512),
  origins: z.array(
    z.object({
      origin: nonEmpty.max(2048).refine((value) => /^https?:\/\//i.test(value), "Origin must be an http(s) URL"),
      localStorage: z.array(
        z.object({
          name: z.string().max(512),
          value: z.string().max(100_000),
        }),
      ).max(4096).optional(),
    }),
  ).max(256),
});
export type PlaywrightStorageState = z.infer<typeof PlaywrightStorageStateSchema>;

export const TargetConfigSchema = z.strictObject({
  type: TargetTypeSchema,
  baseUrl: nonEmpty.max(2048),
  serverCommand: nonEmpty.max(2048).optional(),
  rootSelector: nonEmpty.max(512).optional(),
  allowHosts: z.array(nonEmpty.max(253).regex(/^\S+$/, "Host must not contain whitespace")).max(256),
  blockExternal: z.boolean().default(true),
  mockRoutes: z.array(MockRouteSchema).max(256),
  storageStatePath: nonEmpty.max(2048).optional(),
  auth: AuthConfigSchema.optional(),
});
export type TargetConfig = z.infer<typeof TargetConfigSchema>;

export const DevicesSchema = z.strictObject({
  classes: z.array(DeviceSelectorSchema).min(1).max(16),
  orientation: OrientationSchema,
});
export type Devices = z.infer<typeof DevicesSchema>;

export const ModulesSchema = z.strictObject({
  enabled: z.array(ModuleIdSchema).max(128),
  disabled: z.array(ModuleIdSchema).max(128),
});
export type Modules = z.infer<typeof ModulesSchema>;

const axis = <T extends z.ZodType>(schema: T) =>
  z.array(schema).min(1).max(64).refine((items) => new Set(items).size === items.length, "Values must be unique");

export const MatrixSchema = z.strictObject({
  colorScheme: axis(ColorSchemeSchema),
  reducedMotion: axis(ReducedMotionSchema),
  orientation: axis(OrientationSchema),
  network: axis(NetworkProfileSchema),
  cpuThrottle: axis(CpuThrottleSchema),
  locale: axis(LocaleSchema).optional(),
  timezone: axis(TimezoneSchema).optional(),
  dataStates: axis(DataStateSchema),
});
export type Matrix = z.infer<typeof MatrixSchema>;

const TargetIdLocatorSchema = z.strictObject({ testId: nonEmpty.max(256) });
const TargetRoleLocatorSchema = z.strictObject({ role: nonEmpty.max(64), name: nonEmpty.max(500) });
const TargetLabelLocatorSchema = z.strictObject({ label: nonEmpty.max(500) });
const TargetTextLocatorSchema = z.strictObject({
  text: nonEmpty.max(2000),
  nth: z.number().int().min(0).max(10_000).optional(),
});

export const TargetLocatorSchema = z.union(
  [TargetIdLocatorSchema, TargetRoleLocatorSchema, TargetLabelLocatorSchema, TargetTextLocatorSchema],
  { error: "Target must be {testId}, {role, name}, {label}, or {text, nth?}; raw CSS selectors are forbidden" },
);
export type TargetLocator = z.infer<typeof TargetLocatorSchema>;

const StepBase = { timeoutMs: TimeoutMsSchema.optional() };

export const STEP_ACTIONS = [
  "goto",
  "reload",
  "setStorage",
  "tap",
  "fill",
  "select",
  "scrollTo",
  "pressKey",
  "waitFor",
  "assertVisible",
  "assertHidden",
  "assertText",
  "checkLayout",
  "screenshot",
  "checkMotion",
  "checkReducedMotion",
] as const;
export const StepActionSchema = z.enum(STEP_ACTIONS);
export type StepAction = z.infer<typeof StepActionSchema>;

export const StepSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("goto"), url: nonEmpty.max(2048) }),
  z.strictObject({ action: z.literal("reload") }),
  z.strictObject({
    action: z.literal("setStorage"),
    area: StorageAreaSchema,
    key: KeyString,
    value: z.string().max(100_000),
  }),
  z.strictObject({ action: z.literal("tap"), target: TargetLocatorSchema }),
  z.strictObject({ action: z.literal("fill"), target: TargetLocatorSchema, value: z.string().max(100_000) }),
  z.strictObject({
    action: z.literal("select"),
    target: TargetLocatorSchema,
    value: z.union([z.string(), z.array(z.string()).min(1).max(100)]),
  }),
  z.strictObject({
    action: z.literal("scrollTo"),
    target: TargetLocatorSchema,
    block: ScrollBlockSchema.optional(),
  }),
  z.strictObject({ action: z.literal("pressKey"), key: nonEmpty.max(64), target: TargetLocatorSchema.optional() }),
  z.strictObject({
    action: z.literal("waitFor"),
    target: TargetLocatorSchema,
    state: WaitStateSchema.optional(),
    timeoutMs: TimeoutMsSchema.optional(),
  }),
  z.strictObject({ action: z.literal("assertVisible"), target: TargetLocatorSchema, ...StepBase }),
  z.strictObject({ action: z.literal("assertHidden"), target: TargetLocatorSchema, ...StepBase }),
  z.strictObject({
    action: z.literal("assertText"),
    target: TargetLocatorSchema,
    text: z.string().max(10_000),
    exact: z.boolean().optional(),
    ...StepBase,
  }),
  z.strictObject({
    action: z.literal("checkLayout"),
    target: TargetLocatorSchema.optional(),
    checks: z.array(LayoutCheckSchema).min(1).max(LAYOUT_CHECKS.length).optional(),
    maxLoadingMs: z.number().int().min(0).max(120_000).optional(),
  }),
  z.strictObject({
    action: z.literal("screenshot"),
    name: nonEmpty.max(120).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "Expected a safe artifact name without path separators"),
    target: TargetLocatorSchema.optional(),
    fullPage: z.boolean().optional(),
    maskTargets: z.array(z.union([TargetLocatorSchema, nonEmpty.max(512)])).max(64).optional(),
    maxDiffRatio: z.number().min(0).max(1).optional(),
    pixelThreshold: z.number().min(0).max(1).optional(),
  }),
  z.strictObject({
    action: z.literal("checkMotion"),
    target: TargetLocatorSchema.optional(),
    trigger: z.enum(["auto", "none", "tap", "hover", "focus"]).optional(),
    triggerTarget: TargetLocatorSchema.optional(),
    property: nonEmpty.max(64).optional(),
    sampleAtRatio: z.number().min(0).max(1).optional(),
    durationMs: z.number().int().min(1).max(60_000).optional(),
    maxFrameMs: z.number().int().min(1).max(60_000).optional(),
    maxHorizontalDriftPx: z.number().min(0).max(1000).optional(),
    captureMidframe: z.boolean().optional(),
  }),
  z.strictObject({
    action: z.literal("checkReducedMotion"),
    target: TargetLocatorSchema.optional(),
    maxDurationMs: z.number().int().min(0).max(60_000).optional(),
  }),
]);
export type Step = z.infer<typeof StepSchema>;

export const GlobalChecksSchema = z.strictObject({
  consoleErrors: z.boolean().default(true),
  pageErrors: z.boolean().default(true),
  failedRequests: z.boolean().default(true),
  brokenImages: z.boolean().default(true),
  horizontalOverflow: z.boolean().default(true),
  minTapTargetPx: z.number().int().min(0).max(128).default(44),
});
export type GlobalChecks = z.infer<typeof GlobalChecksSchema>;

export const ConsolePatternSchema = nonEmpty.max(500).refine((pattern) => {
  try {
    new RegExp(pattern);
    return true;
  } catch {
    return false;
  }
}, "Invalid regular expression");

export const FlowSchema = z.strictObject({
  id: IdentifierSchema,
  name: nonEmpty.max(160).optional(),
  description: nonEmpty.max(1000).optional(),
  steps: z.array(StepSchema).min(1).max(500),
});
export type Flow = z.infer<typeof FlowSchema>;

export const QaConfigSchema = z.strictObject({
  schemaVersion: SchemaVersionSchema,
  target: TargetConfigSchema,
  devices: DevicesSchema,
  modules: ModulesSchema,
  matrix: MatrixSchema,
  globalChecks: GlobalChecksSchema,
  ignoreConsolePatterns: z.array(ConsolePatternSchema).max(200),
});
export type QaConfig = z.infer<typeof QaConfigSchema>;

export const TestPlanSchema = QaConfigSchema.extend({
  steps: z.array(StepSchema).max(500),
  flows: z.array(FlowSchema).max(100),
}).superRefine((plan, ctx) => {
  if (plan.steps.length === 0 && plan.flows.length === 0) {
    ctx.addIssue({ code: "custom", path: ["steps"], message: "Plan must define top-level steps or at least one flow" });
  }
  const flowIds = new Set<string>();
  plan.flows.forEach((flow, index) => {
    if (flowIds.has(flow.id)) {
      ctx.addIssue({ code: "custom", path: ["flows", index, "id"], message: `Duplicate flow id: ${flow.id}` });
    }
    flowIds.add(flow.id);
  });
});
export type TestPlan = z.infer<typeof TestPlanSchema>;
