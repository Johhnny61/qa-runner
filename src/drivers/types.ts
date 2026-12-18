// Future drivers live here: driver-ios-sim (iOS Simulator), driver-appium (native mobile), driver-maestro (Maestro flows).
import type {
  ColorScheme,
  CpuThrottle,
  DataState,
  DeviceClass,
  LayoutCheck,
  MockRoute,
  NetworkProfile,
  ReducedMotion,
  ResolvedOrientation,
  ScrollBlock,
  StorageArea,
  TargetLocator,
  WaitState,
} from "../contracts/schema.js";

export interface DriverCapabilities {
  readonly supportsNetworkMocking: boolean;
  readonly supportsVideo: boolean;
  readonly supportsTrace: boolean;
  readonly supportsLongTaskApi: boolean;
  readonly supportsReducedMotionEmulation: boolean;
  readonly supportsNativeUi: boolean;
}

export interface AuthCookieInit {
  readonly name: string;
  readonly value: string;
  readonly url?: string | undefined;
  readonly domain?: string | undefined;
  readonly path?: string | undefined;
  readonly expires?: number | undefined;
  readonly httpOnly?: boolean | undefined;
  readonly secure?: boolean | undefined;
  readonly sameSite?: "Strict" | "Lax" | "None" | undefined;
}

export interface DriverLaunchOptions {
  readonly baseUrl: string;
  readonly deviceClass: DeviceClass;
  readonly orientation: ResolvedOrientation;
  readonly colorScheme: ColorScheme;
  readonly reducedMotion: ReducedMotion;
  readonly network: NetworkProfile;
  readonly cpuThrottle: CpuThrottle;
  readonly locale?: string;
  readonly timezone?: string;
  readonly rootSelector?: string;
  readonly mockRoutes?: readonly MockRoute[];
  /** Data state being exercised (offline forces context offline even when network factor differs). */
  readonly dataState?: DataState;
  /** Force context offline (used by dataState=offline setup). */
  readonly offline?: boolean;
  /** localStorage entries injected before page scripts run (data state setup). */
  readonly storageInit?: Readonly<Record<string, string>>;
  /** sessionStorage entries injected before page scripts run (test auth seed). */
  readonly sessionStorageInit?: Readonly<Record<string, string>>;
  /** Cookies added to the browser context before navigation (test auth seed). */
  readonly cookiesInit?: readonly AuthCookieInit[];
  /** Path to a validated Playwright storageState JSON file. */
  readonly storageStatePath?: string;
}

export interface WaitForOptions {
  readonly state?: WaitState;
  readonly timeoutMs?: number;
}

export interface LayoutCheckOptions {
  readonly target?: TargetLocator;
  readonly checks?: readonly LayoutCheck[];
}

export interface ReducedMotionCheckOptions {
  readonly target?: TargetLocator;
  readonly maxDurationMs?: number;
}

export interface DriverScreenshotOptions {
  readonly target?: TargetLocator;
  readonly fullPage?: boolean;
}

export interface DriverCheckResult {
  readonly passed: boolean;
  readonly message?: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface FailedRequestDiagnostic {
  readonly url: string;
  readonly method: string;
  readonly failure?: string;
}

export interface DriverDiagnostics {
  readonly consoleErrors: readonly string[];
  readonly pageErrors: readonly string[];
  readonly failedRequests: readonly FailedRequestDiagnostic[];
  readonly brokenImages: readonly string[];
  readonly longTasks?: readonly { readonly startTime: number; readonly duration: number }[];
}

export interface DriverFailureContext {
  readonly error: unknown;
  readonly stepLog?: readonly string[];
  readonly interruptedBy?: string;
}

export abstract class DeviceDriver {
  abstract readonly capabilities: DriverCapabilities;

  /** Marks the run as failed so failure artifacts (video/trace/screenshot) are retained. */
  markFailure(_context: DriverFailureContext): void | Promise<void> {}

  abstract launch(options: DriverLaunchOptions): Promise<void>;
  abstract close(): Promise<void>;
  abstract goto(url: string): Promise<void>;
  abstract reload(): Promise<void>;
  abstract setStorage(area: StorageArea, key: string, value: string): Promise<void>;
  abstract tap(target: TargetLocator): Promise<void>;
  abstract fill(target: TargetLocator, value: string): Promise<void>;
  abstract select(target: TargetLocator, value: string | readonly string[]): Promise<void>;
  abstract scrollTo(target: TargetLocator, block?: ScrollBlock): Promise<void>;
  abstract pressKey(key: string, target?: TargetLocator): Promise<void>;
  abstract waitFor(target: TargetLocator, options?: WaitForOptions): Promise<void>;
  abstract isVisible(target: TargetLocator): Promise<boolean>;
  abstract readText(target: TargetLocator): Promise<string>;
  abstract checkLayout(options?: LayoutCheckOptions): Promise<DriverCheckResult>;
  abstract checkMotion(target?: TargetLocator): Promise<DriverCheckResult>;
  abstract checkReducedMotion(options?: ReducedMotionCheckOptions): Promise<DriverCheckResult>;
  abstract screenshot(options?: DriverScreenshotOptions): Promise<Uint8Array>;
  abstract getDiagnostics(): Promise<DriverDiagnostics>;

  async setMockRoutes(_routes: readonly MockRoute[]): Promise<void> {
    throw new Error("Network mocking is not supported by this driver");
  }
}
