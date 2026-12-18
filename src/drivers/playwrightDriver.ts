import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  chromium,
  webkit,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";
import { DEFAULT_LAYOUT_CHECKS, type MockRoute, type TargetLocator } from "../contracts/schema.js";
import { LocalArtifactStore, type ArtifactStore } from "../core/artifactStore.js";
import type { BlockedExternalRequest } from "../plugins/networkGuard.js";
import { describeLocator, resolveLocator } from "../engine/locatorResolver.js";
import { getDeviceProfile, type DeviceProfile } from "./devices.js";
import {
  DeviceDriver,
  type DriverCapabilities,
  type DriverCheckResult,
  type DriverDiagnostics,
  type DriverFailureContext,
  type DriverLaunchOptions,
  type DriverScreenshotOptions,
  type LayoutCheckOptions,
  type ReducedMotionCheckOptions,
  type WaitForOptions,
} from "./types.js";

export interface EnvironmentStatus {
  readonly engine: string;
  readonly colorScheme: string;
  readonly reducedMotion: string;
  readonly locale: string | null;
  readonly timezone: string | null;
  readonly offline: boolean;
  readonly network: "applied" | "SKIPPED" | "not-requested";
  readonly cpuThrottle: "applied" | "SKIPPED" | "not-requested";
  readonly notes: readonly string[];
}

type BrowserContextOptions = NonNullable<Parameters<Browser["newContext"]>[0]>;
type BrowserLaunchOptions = NonNullable<Parameters<typeof chromium.launch>[0]>;
type CdpSession = Awaited<ReturnType<BrowserContext["newCDPSession"]>>;

export interface PlaywrightDriverOptions {
  readonly runId: string;
  readonly artifactStore: ArtifactStore;
  /** Safe file stem: device__orient__theme__state__flow. */
  readonly artifactLabel: string;
  readonly artifactPrefix?: string;
  readonly recordAll?: boolean;
  readonly headed?: boolean;
  readonly keepVideoOnFailure?: boolean;
  readonly minTapTargetPx?: number;
  readonly slowMoMs?: number;
}

interface FailureRecord {
  error: unknown;
  stepLog?: readonly string[];
  interruptedBy?: string;
  closeError?: unknown;
}

interface LayoutViolation {
  readonly check: string;
  readonly message: string;
  readonly [key: string]: unknown;
}

interface MotionSample {
  readonly name: string;
  readonly playState: string;
  readonly durationMs: number;
  readonly endTimeMs: number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function safeLabel(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 180);
  return cleaned || "run";
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * Playwright implementation of DeviceDriver. Each driver owns one BrowserContext with
 * recordVideo sized to the resolved device viewport. On failure it retains the video
 * (saveAs after context.close), screenshot, trace and diagnostics; on success it deletes video
 * unless recordAll is set.
 */
export class PlaywrightDriver extends DeviceDriver {
  readonly capabilities: DriverCapabilities = {
    supportsNetworkMocking: true,
    supportsVideo: true,
    supportsTrace: true,
    supportsLongTaskApi: true,
    supportsReducedMotionEmulation: true,
    supportsNativeUi: false,
  };

  private readonly runId: string;
  private readonly store: ArtifactStore;
  private readonly label: string;
  private readonly prefix: string;
  private readonly recordAll: boolean;
  private readonly headed: boolean;
  private readonly keepVideoOnFailure: boolean;
  private readonly minTapTargetPx: number;
  private readonly slowMoMs: number;

  private browser: Browser | undefined;
  private context: BrowserContext | undefined;
  private page: Page | undefined;
  private cdp: CdpSession | undefined;
  private videoTempDir: string | undefined;
  private traceStarted = false;
  private traceTempPath: string | undefined;
  private rootSelector: string | undefined;
  private launchOptions: DriverLaunchOptions | undefined;

  private hookMeta: Record<string, unknown> = { blockedExternal: [] as BlockedExternalRequest[] };
  private consoleErrors: string[] = [];
  private consoleErrorEntries: Array<{ text: string; url?: string }> = [];
  private pageErrors: string[] = [];
  private failedRequests: DriverDiagnostics["failedRequests"] = [];
  private recentActions: string[] = [];

  private failure: FailureRecord | undefined;
  private failureScreenshot: Uint8Array | undefined;
  private failureUrl: string | undefined;
  private failureTitle: string | undefined;
  private failureDom: string | undefined;
  private failureDiagnostics: DriverDiagnostics | undefined;
  private finalized = false;
  private closing: Promise<void> | undefined;

  constructor(options: PlaywrightDriverOptions) {
    super();
    this.runId = options.runId;
    this.store = options.artifactStore;
    this.label = safeLabel(options.artifactLabel);
    this.prefix = options.artifactPrefix ?? `runs/${options.runId}`;
    this.recordAll = options.recordAll ?? false;
    this.headed = options.headed ?? false;
    this.keepVideoOnFailure = options.keepVideoOnFailure ?? true;
    this.minTapTargetPx = options.minTapTargetPx ?? 44;
    this.slowMoMs = options.slowMoMs ?? 0;
  }

  get artifactLabel(): string {
    return this.label;
  }

  getPage(): Page {
    if (!this.page) throw new Error("PlaywrightDriver is not launched");
    return this.page;
  }

  getHookMeta(): Record<string, unknown> {
    return this.hookMeta;
  }

  async launch(options: DriverLaunchOptions): Promise<void> {
    if (this.launchOptions) throw new Error("PlaywrightDriver is already launched");
    this.launchOptions = options;
    this.rootSelector = options.rootSelector;
    const profile = getDeviceProfile(options.deviceClass, options.orientation);
    const browserType = profile.browserName === "webkit" ? webkit : chromium;

    try {
      const launchArgs: BrowserLaunchOptions = { headless: !this.headed };
      if (this.slowMoMs > 0) launchArgs.slowMo = this.slowMoMs;
      this.browser = await browserType.launch(launchArgs);
      this.videoTempDir = await mkdtemp(join(tmpdir(), "qa-runner-video-"));

      const contextOptions: BrowserContextOptions = {
        viewport: { ...profile.viewport },
        userAgent: profile.userAgent,
        deviceScaleFactor: profile.deviceScaleFactor,
        isMobile: profile.isMobile,
        hasTouch: profile.hasTouch,
        colorScheme: options.colorScheme,
        reducedMotion: options.reducedMotion === "reduce" ? "reduce" : "no-preference",
        recordVideo: { dir: this.videoTempDir, size: { ...profile.viewport } },
      };
      if (profile.screen) contextOptions.screen = { ...profile.screen };
      if (options.locale) contextOptions.locale = options.locale;
      if (options.timezone) contextOptions.timezoneId = options.timezone;
      if (options.storageStatePath) contextOptions.storageState = options.storageStatePath;

      this.context = await this.browser.newContext(contextOptions);
      if (options.cookiesInit && options.cookiesInit.length > 0) {
        await this.context.addCookies(
          options.cookiesInit.map((cookie) => {
            const clean: {
              name: string;
              value: string;
              url?: string;
              domain?: string;
              path?: string;
              expires?: number;
              httpOnly?: boolean;
              secure?: boolean;
              sameSite?: "Strict" | "Lax" | "None";
            } = { name: cookie.name, value: cookie.value };
            if (cookie.url !== undefined) clean.url = cookie.url;
            if (cookie.domain !== undefined) clean.domain = cookie.domain;
            if (cookie.path !== undefined) clean.path = cookie.path;
            if (cookie.expires !== undefined) clean.expires = cookie.expires;
            if (cookie.httpOnly !== undefined) clean.httpOnly = cookie.httpOnly;
            if (cookie.secure !== undefined) clean.secure = cookie.secure;
            if (cookie.sameSite !== undefined) clean.sameSite = cookie.sameSite;
            return clean;
          }),
        );
      }
      const storageEntries = options.storageInit ? Object.entries(options.storageInit) : [];
      if (storageEntries.length > 0) {
        await this.context.addInitScript((entries: Array<[string, string]>) => {
          try {
            for (const [key, value] of entries) localStorage.setItem(key, value);
          } catch {
            // Storage may be unavailable for opaque origins.
          }
        }, storageEntries);
      }
      const sessionEntries = options.sessionStorageInit ? Object.entries(options.sessionStorageInit) : [];
      if (sessionEntries.length > 0) {
        await this.context.addInitScript((entries: Array<[string, string]>) => {
          try {
            for (const [key, value] of entries) sessionStorage.setItem(key, value);
          } catch {
            // Storage may be unavailable for opaque origins.
          }
        }, sessionEntries);
      }
      this.page = await this.context.newPage();
      this.page.setDefaultTimeout(15_000);
      this.page.setDefaultNavigationTimeout(30_000);

      this.attachDiagnostics(this.page);

      try {
        await this.context.tracing.start({ screenshots: true, snapshots: true, sources: true });
        this.traceStarted = true;
      } catch {
        this.traceStarted = false;
      }

      const environmentStatus = await this.applyEnvironment(options, profile);
      this.hookMeta = {
        page: this.page,
        context: this.context,
        mockRoutes: [...(options.mockRoutes ?? [])],
        blockedExternal: [] as BlockedExternalRequest[],
        engineLimitations: profile.engineLimitations,
        environmentStatus,
      };
    } catch (error) {
      await this.markFailure({ error });
      await this.close();
      throw error;
    }
  }

  private attachDiagnostics(page: Page): void {
    page.on("console", (message) => {
      if (message.type() !== "error") return;
      const text = message.text();
      this.consoleErrors.push(text);
      const locationUrl = message.location().url;
      this.consoleErrorEntries.push(locationUrl ? { text, url: locationUrl } : { text });
    });
    page.on("pageerror", (error) => {
      this.pageErrors.push(error.stack ?? error.message);
    });
    page.on("requestfailed", (request) => {
      this.failedRequests = [
        ...this.failedRequests,
        {
          url: request.url(),
          method: request.method(),
          failure: request.failure()?.errorText ?? "unknown",
        },
      ];
    });
  }

  private async applyEnvironment(options: DriverLaunchOptions, profile: DeviceProfile): Promise<EnvironmentStatus> {
    const notes: string[] = [];
    const isChromium = profile.browserName === "chromium";
    let networkStatus: EnvironmentStatus["network"] = "not-requested";
    let cpuStatus: EnvironmentStatus["cpuThrottle"] = "not-requested";
    const wantsOffline = options.network === "offline" || options.offline === true || options.dataState === "offline";
    if (!this.context || !this.page) {
      return {
        engine: profile.browserName,
        colorScheme: options.colorScheme,
        reducedMotion: options.reducedMotion,
        locale: options.locale ?? null,
        timezone: options.timezone ?? null,
        offline: wantsOffline,
        network: "SKIPPED",
        cpuThrottle: "SKIPPED",
        notes: ["driver context unavailable"],
      };
    }
    if (wantsOffline) {
      await this.context.setOffline(true);
      networkStatus = "applied";
    } else if (options.network === "slow-3g") {
      if (!isChromium) {
        networkStatus = "SKIPPED";
        notes.push(`slow-3g network emulation requires Chromium CDP; ${profile.browserName} marked SKIPPED`);
      } else {
        try {
          this.cdp = await this.context.newCDPSession(this.page);
          await this.cdp.send("Network.enable");
          await this.cdp.send("Network.emulateNetworkConditions", {
            offline: false,
            latency: 400,
            downloadThroughput: (400 * 1024) / 8,
            uploadThroughput: (400 * 1024) / 8,
          });
          networkStatus = "applied";
        } catch {
          networkStatus = "SKIPPED";
          this.cdp = undefined;
          notes.push("CDP slow-3g emulation failed; marked SKIPPED");
        }
      }
    } else if (options.network === "online") {
      networkStatus = "applied";
    }
    if (options.cpuThrottle > 1) {
      if (!isChromium) {
        cpuStatus = "SKIPPED";
        notes.push(`cpuThrottle=${options.cpuThrottle} requires Chromium CDP; ${profile.browserName} marked SKIPPED`);
      } else {
        try {
          this.cdp ??= await this.context.newCDPSession(this.page);
          await this.cdp.send("Emulation.setCPUThrottlingRate", { rate: options.cpuThrottle });
          cpuStatus = "applied";
        } catch {
          cpuStatus = "SKIPPED";
          notes.push(`CDP cpuThrottle=${options.cpuThrottle} failed; marked SKIPPED`);
        }
      }
    }
    return {
      engine: profile.browserName,
      colorScheme: options.colorScheme,
      reducedMotion: options.reducedMotion,
      locale: options.locale ?? null,
      timezone: options.timezone ?? null,
      offline: wantsOffline,
      network: networkStatus,
      cpuThrottle: cpuStatus,
      notes,
    };
  }

  markFailure(context: DriverFailureContext): void {
    if (!this.failure) {
      this.failure = {
        error: context.error,
        ...(context.stepLog ? { stepLog: [...context.stepLog] } : {}),
        ...(context.interruptedBy ? { interruptedBy: context.interruptedBy } : {}),
      };
    }
    if (context.stepLog) this.failure.stepLog = [...context.stepLog];
    if (context.interruptedBy) this.failure.interruptedBy = context.interruptedBy;
    void this.captureFailureSnapshot(context.error);
  }

  async markFailureAndWait(context: DriverFailureContext): Promise<void> {
    this.markFailure(context);
    await this.captureFailureSnapshot(context.error);
  }

  private snapshotPromise: Promise<void> | undefined;

  private captureFailureSnapshot(error: unknown): Promise<void> {
    if (this.snapshotPromise) return this.snapshotPromise;
    this.snapshotPromise = (async () => {
      const page = this.page;
      if (!page || page.isClosed()) return;
      if (!this.failureScreenshot) {
        try {
          this.failureScreenshot = await withTimeout(
            page.screenshot({ fullPage: true, timeout: 5_000 }),
            7_000,
            "failure screenshot timed out",
          );
        } catch {
          // Keep going: other failure artifacts are still valuable.
        }
      }
      try {
        this.failureUrl = page.url();
      } catch {
        // Page may be gone.
      }
      try {
        this.failureTitle = await withTimeout(page.title(), 2_000, "title timed out");
      } catch {
        // Optional metadata.
      }
      try {
        const html = await withTimeout(page.content(), 2_000, "DOM snapshot timed out");
        this.failureDom = html.length > 12_000 ? `${html.slice(0, 12_000)}\n... truncated` : html;
      } catch {
        // Optional metadata.
      }
      void error;
    })();
    return this.snapshotPromise;
  }

  private remember(action: string): void {
    this.recentActions.push(action);
    if (this.recentActions.length > 50) this.recentActions.splice(0, this.recentActions.length - 50);
  }

  async close(): Promise<void> {
    if (this.finalized) return;
    if (this.closing) return this.closing;
    this.closing = this.finalize();
    return this.closing;
  }

  private async finalize(): Promise<void> {
    const context = this.context;
    const browser = this.browser;
    const page = this.page;

    if (this.snapshotPromise) {
      try {
        await withTimeout(this.snapshotPromise, 8_000, "failure snapshot timed out");
      } catch {
        // Continue teardown.
      }
    }

    let failed = this.failure !== undefined;
    if (page && !page.isClosed()) {
      try {
        this.failureDiagnostics = await this.getDiagnostics();
      } catch {
        // Diagnostics are best-effort during teardown.
      }
    }

    // Playwright requires tracing to be stopped before context.close().
    if (this.traceStarted && context) {
      try {
        if (failed) {
          this.traceTempPath = join(this.videoTempDir ?? tmpdir(), "trace.zip");
          await context.tracing.stop({ path: this.traceTempPath });
        } else {
          await context.tracing.stop();
        }
      } catch {
        this.traceTempPath = undefined;
      }
      this.traceStarted = false;
    }

    // Strict Playwright order: capture the video handle, close context, save/delete video,
    // then close the browser (video.saveAs/delete fail once the browser is closed).
    const video = page?.video() ?? null;
    if (context) {
      try {
        await context.close();
      } catch (error) {
        failed = true;
        if (!this.failure) this.failure = { error };
        this.failure.closeError = error;
      }
    }

    try {
      if (failed) {
        await this.saveFailureArtifacts(video, video === null);
      } else if (this.recordAll && video) {
        await this.saveVideo(video);
      } else if (video) {
        await video.delete().catch(() => {});
      }
    } catch (error) {
      console.error(`Failed to finalize artifacts for ${this.label}: ${errorMessage(error)}`);
    } finally {
      if (browser) {
        try {
          await browser.close();
        } catch {
          // Process may already be gone.
        }
      }
      if (this.videoTempDir) {
        await rm(this.videoTempDir, { recursive: true, force: true }).catch(() => {});
        this.videoTempDir = undefined;
      }
    }

    this.finalized = true;
    this.page = undefined;
    this.context = undefined;
    this.browser = undefined;
    this.cdp = undefined;
  }

  private resolveStorePath(key: string): string | undefined {
    if (this.store instanceof LocalArtifactStore) return this.store.resolve(key);
    return undefined;
  }

  private async writeTempAndStore(video: NonNullable<ReturnType<Page["video"]>>, key: string): Promise<void> {
    const directPath = this.resolveStorePath(key);
    if (directPath) {
      await mkdir(dirname(directPath), { recursive: true });
      await video.saveAs(directPath);
      return;
    }
    const temp = join(this.videoTempDir ?? tmpdir(), "final-video.webm");
    await video.saveAs(temp);
    await this.store.save(key, await readFile(temp));
  }

  private async saveVideo(video: NonNullable<ReturnType<Page["video"]>>): Promise<void> {
    const key = this.store.getRelativeKey(this.prefix, `${this.label}.webm`);
    await this.writeTempAndStore(video, key);
  }

  private async saveFileArtifact(sourcePath: string, key: string): Promise<void> {
    const directPath = this.resolveStorePath(key);
    if (directPath) {
      await mkdir(dirname(directPath), { recursive: true });
      const data = await readFile(sourcePath);
      await this.store.save(key, data);
      return;
    }
    await this.store.save(key, await readFile(sourcePath));
  }

  private async saveFailureArtifacts(video: NonNullable<ReturnType<Page["video"]>> | null, noVideo: boolean): Promise<void> {
    const failure = this.failure ?? { error: new Error("Unknown failure") };
    const errorText = errorMessage(failure.error);

    if (this.failureScreenshot) {
      try {
        await this.store.save(this.store.getRelativeKey(this.prefix, this.label, "failure.png"), this.failureScreenshot);
      } catch (error) {
        console.error(`Could not save failure.png: ${errorMessage(error)}`);
      }
    }

    if (this.traceTempPath) {
      try {
        const traceKey = this.store.getRelativeKey(this.prefix, this.label, "trace.zip");
        const directPath = this.resolveStorePath(traceKey);
        if (directPath) {
          await mkdir(dirname(directPath), { recursive: true });
          await this.store.save(traceKey, await readFile(this.traceTempPath));
        } else {
          await this.saveFileArtifact(this.traceTempPath, traceKey);
        }
      } catch (error) {
        console.error(`Could not save trace.zip: ${errorMessage(error)}`);
      }
    }

    if (!noVideo && video && this.keepVideoOnFailure) {
      try {
        await this.saveVideo(video);
      } catch (error) {
        console.error(`Could not save failure video: ${errorMessage(error)}`);
      }
    } else if (video) {
      await video.delete().catch(() => {});
    }

    const summary = {
      label: this.label,
      runId: this.runId,
      url: this.failureUrl ?? null,
      title: this.failureTitle ?? null,
      error: errorText,
      stack: failure.error instanceof Error ? (failure.error.stack ?? failure.error.message) : undefined,
      interruptedBy: failure.interruptedBy ?? null,
      lastSteps: failure.stepLog ?? this.recentActions.slice(-20),
      recentActions: this.recentActions.slice(-20),
      domSummary: this.failureDom ?? null,
      diagnostics: this.failureDiagnostics ?? null,
      engineLimitations: this.launchOptions
        ? getDeviceProfile(this.launchOptions.deviceClass, this.launchOptions.orientation).engineLimitations
        : null,
      savedAt: new Date().toISOString(),
    };
    try {
      const summaryKey = this.store.getRelativeKey(this.prefix, this.label, "failure.json");
      await this.store.save(summaryKey, JSON.stringify(summary, null, 2));
    } catch (error) {
      console.error(`Could not save failure.json: ${errorMessage(error)}`);
    }
  }

  getArtifactKeys(): { video: string; failureDir: string } {
    return {
      video: this.store.getRelativeKey(this.prefix, `${this.label}.webm`),
      failureDir: this.store.getRelativeKey(this.prefix, this.label),
    };
  }

  private blockedUrls(): Set<string> {
    const raw = this.hookMeta.blockedExternal;
    if (!Array.isArray(raw)) return new Set();
    return new Set((raw as BlockedExternalRequest[]).map((entry) => entry.url));
  }

  private async locator(target: TargetLocator): Promise<Locator> {
    return resolveLocator(this.getPage(), target);
  }

  async goto(url: string): Promise<void> {
    this.remember(`goto ${url}`);
    const page = this.getPage();
    await page.goto(url, { waitUntil: "domcontentloaded" });
    if (this.rootSelector) {
      await page
        .locator(this.rootSelector)
        .first()
        .waitFor({ state: "attached", timeout: 5_000 })
        .catch(() => {});
    }
  }

  async reload(): Promise<void> {
    this.remember("reload");
    await this.getPage().reload({ waitUntil: "domcontentloaded" });
  }

  async setStorage(area: "local" | "session", key: string, value: string): Promise<void> {
    this.remember(`setStorage ${area}.${key}`);
    await this.getPage().evaluate(
      ({ area: targetArea, key: targetKey, value: targetValue }) => {
        if (targetArea === "local") localStorage.setItem(targetKey, targetValue);
        else sessionStorage.setItem(targetKey, targetValue);
      },
      { area, key, value },
    );
  }

  async tap(target: TargetLocator): Promise<void> {
    this.remember(`tap ${describeLocator(target)}`);
    const locator = await this.locator(target);
    await locator.click();
  }

  async fill(target: TargetLocator, value: string): Promise<void> {
    this.remember(`fill ${describeLocator(target)}`);
    const locator = await this.locator(target);
    await locator.fill(value);
  }

  async select(target: TargetLocator, value: string | readonly string[]): Promise<void> {
    this.remember(`select ${describeLocator(target)}`);
    const locator = await this.locator(target);
    const wanted = Array.isArray(value) ? [...value] : [value as string];
    const optionValues = await locator.evaluate((element, requested) => {
      if (!(element instanceof HTMLSelectElement)) return requested;
      return requested.map((item) => {
        const options = Array.from(element.options);
        const match = options.find((option) => option.label === item || (option.textContent ?? "").trim() === item);
        return match ? match.value : item;
      });
    }, wanted);
    await locator.selectOption(optionValues);
  }

  async scrollTo(target: TargetLocator, block: "start" | "center" | "end" | "nearest" = "nearest"): Promise<void> {
    this.remember(`scrollTo ${describeLocator(target)} block=${block}`);
    const locator = await this.locator(target);
    await locator.evaluate((element, targetBlock) => {
      element.scrollIntoView({ block: targetBlock, inline: "nearest" });
    }, block);
  }

  async pressKey(key: string, target?: TargetLocator): Promise<void> {
    if (target) {
      this.remember(`pressKey ${key} on ${describeLocator(target)}`);
      const locator = await this.locator(target);
      await locator.press(key);
    } else {
      this.remember(`pressKey ${key}`);
      await this.getPage().keyboard.press(key);
    }
  }

  async waitFor(target: TargetLocator, options: WaitForOptions = {}): Promise<void> {
    const state = options.state ?? "visible";
    this.remember(`waitFor ${describeLocator(target)} state=${state}`);
    const allowEmpty = state === "hidden" || state === "detached";
    const locator = await resolveLocator(this.getPage(), target, { allowEmpty });
    await locator.waitFor({ state, ...(options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}) });
  }

  async isVisible(target: TargetLocator): Promise<boolean> {
    const locator = await resolveLocator(this.getPage(), target, { allowEmpty: true });
    return locator.isVisible();
  }

  async readText(target: TargetLocator): Promise<string> {
    const locator = await this.locator(target);
    return locator.innerText();
  }

  async checkLayout(options: LayoutCheckOptions = {}): Promise<DriverCheckResult> {
    const page = this.getPage();
    const checks = options.checks ?? DEFAULT_LAYOUT_CHECKS;
    const violations: LayoutViolation[] = [];
    const viewport = page.viewportSize() ?? { width: 0, height: 0 };
    let targetLocator: Locator | undefined;
    if (options.target) targetLocator = await this.locator(options.target);

    if (checks.includes("no-horizontal-overflow")) {
      const documentOverflow = await page.evaluate(() => {
        const root = document.documentElement;
        return { scrollWidth: root.scrollWidth, clientWidth: root.clientWidth };
      });
      const targetOverflow = targetLocator
        ? await targetLocator.evaluate((element) => ({
            scrollWidth: element.scrollWidth,
            clientWidth: element.clientWidth,
          }))
        : undefined;
      const worst = targetOverflow && targetOverflow.scrollWidth - targetOverflow.clientWidth >
        documentOverflow.scrollWidth - documentOverflow.clientWidth
        ? targetOverflow
        : documentOverflow;
      if (worst.scrollWidth > worst.clientWidth + 1) {
        violations.push({
          check: "no-horizontal-overflow",
          message: `Horizontal overflow: scrollWidth ${worst.scrollWidth} > clientWidth ${worst.clientWidth}`,
          scrollWidth: worst.scrollWidth,
          clientWidth: worst.clientWidth,
        });
      }
    }

    if (checks.includes("within-viewport")) {
      if (targetLocator) {
        const box = await targetLocator.boundingBox();
        if (!box) {
          violations.push({
            check: "within-viewport",
            message: "Element is not rendered, so it cannot be inside the viewport",
          });
        } else {
          const tolerance = 1;
          const outOfBounds =
            box.x < -tolerance ||
            box.y < -tolerance ||
            box.x + box.width > viewport.width + tolerance ||
            box.y + box.height > viewport.height + tolerance;
          if (outOfBounds) {
            violations.push({
              check: "within-viewport",
              message:
                `Element box (${Math.round(box.x)},${Math.round(box.y)} ${Math.round(box.width)}x${Math.round(box.height)}) ` +
                `exceeds viewport ${viewport.width}x${viewport.height}`,
              box,
              viewport,
            });
          }
        }
      } else {
        const pageOverflow = await page.evaluate(() => {
          const root = document.documentElement;
          return { scrollWidth: root.scrollWidth, clientWidth: root.clientWidth };
        });
        if (pageOverflow.scrollWidth > pageOverflow.clientWidth + 1) {
          violations.push({
            check: "within-viewport",
            message: `Page width ${pageOverflow.scrollWidth}px exceeds viewport width ${pageOverflow.clientWidth}px`,
            ...pageOverflow,
            viewport,
          });
        }
      }
    }

    if (checks.includes("tap-target-size")) {
      const minPx = this.minTapTargetPx;
      if (targetLocator) {
        const box = await targetLocator.boundingBox();
        if (box && (box.width < minPx || box.height < minPx)) {
          violations.push({
            check: "tap-target-size",
            message: `Tap target is ${Math.round(box.width)}x${Math.round(box.height)}px, smaller than ${minPx}px`,
            width: box.width,
            height: box.height,
            minPx,
          });
        } else if (!box) {
          violations.push({
            check: "tap-target-size",
            message: "Target has no bounding box for tap-target-size check",
          });
        }
      } else {
        const smallTargets = await page.evaluate((minimum) => {
          const selector = 'a[href],button,input,select,textarea,[role="button"],[role="link"],[tabindex]:not([tabindex="-1"])';
          const elements = Array.from(document.querySelectorAll<HTMLElement>(selector));
          const found: Array<{ tag: string; width: number; height: number; text: string }> = [];
          for (const element of elements) {
            const style = getComputedStyle(element);
            if (style.display === "none" || style.visibility === "hidden") continue;
            const rect = element.getBoundingClientRect();
            if (rect.width === 0 || rect.height === 0) continue;
            if (rect.width < minimum || rect.height < minimum) {
              found.push({
                tag: element.tagName.toLowerCase(),
                width: Math.round(rect.width * 10) / 10,
                height: Math.round(rect.height * 10) / 10,
                text: (element.getAttribute("aria-label") ?? element.textContent ?? "").trim().slice(0, 40),
              });
              if (found.length >= 20) break;
            }
          }
          return found;
        }, minPx);
        for (const small of smallTargets) {
          violations.push({
            check: "tap-target-size",
            message: `Tap target <${small.tag}> "${small.text}" is ${small.width}x${small.height}px (< ${minPx}px)`,
            ...small,
            minPx,
          });
        }
      }
    }

    return {
      passed: violations.length === 0,
      ...(violations.length > 0
        ? { message: violations.map((violation) => violation.message).join("; ") }
        : {}),
      details: { checks: [...checks], violations, viewport },
    };
  }

  private async collectMotion(target?: TargetLocator): Promise<MotionSample[]> {
    if (target) {
      const locator = await this.locator(target);
      return locator.evaluate((element) => {
        const animations = typeof element.getAnimations === "function" ? element.getAnimations({ subtree: true }) : [];
        return animations.map((animation) => {
          const computed = animation.effect?.getComputedTiming();
          const duration = typeof computed?.duration === "number" ? computed.duration : 0;
          const end = typeof computed?.endTime === "number" ? computed.endTime : duration;
          const named = animation as Animation & { animationName?: string; transitionProperty?: string };
          return {
            name: named.animationName ?? named.transitionProperty ?? (animation.id || "animation"),
            playState: animation.playState,
            durationMs: Math.round(duration),
            endTimeMs: Number.isFinite(end) ? Math.round(end) : 999_999_999,
          };
        });
      });
    }
    return this.getPage().evaluate(() => {
      const animations = typeof document.getAnimations === "function" ? document.getAnimations() : [];
      return animations.map((animation) => {
        const computed = animation.effect?.getComputedTiming();
        const duration = typeof computed?.duration === "number" ? computed.duration : 0;
        const end = typeof computed?.endTime === "number" ? computed.endTime : duration;
        const named = animation as Animation & { animationName?: string; transitionProperty?: string };
        return {
          name: named.animationName ?? named.transitionProperty ?? (animation.id || "animation"),
          playState: animation.playState,
          durationMs: Math.round(duration),
          endTimeMs: Number.isFinite(end) ? Math.round(end) : 999_999_999,
        };
      });
    });
  }

  async checkMotion(target?: TargetLocator): Promise<DriverCheckResult> {
    const samples = await this.collectMotion(target);
    const passed = samples.length > 0;
    return {
      passed,
      ...(passed
        ? {}
        : { message: target ? `No animations found for ${describeLocator(target)}` : "No animations found on the page" }),
      details: { animations: samples, count: samples.length },
    };
  }

  async checkReducedMotion(options: ReducedMotionCheckOptions = {}): Promise<DriverCheckResult> {
    const limit = options.maxDurationMs ?? 100;
    const samples = await this.collectMotion(options.target);
    const running = samples.filter((sample) => sample.playState === "running" || sample.playState === "pending");
    const longest = samples.reduce((max, sample) => Math.max(max, sample.endTimeMs), 0);
    const runningLongest = running.reduce((max, sample) => Math.max(max, sample.endTimeMs), 0);
    const effectiveLongest = running.length > 0 ? runningLongest : longest;
    const passed = effectiveLongest <= limit;
    return {
      passed,
      ...(passed
        ? {}
        : {
            message: `Reduced-motion animation runs for ${effectiveLongest}ms, exceeding maxDurationMs=${limit}`,
          }),
      details: {
        maxDurationMs: limit,
        longestEndTimeMs: effectiveLongest,
        animations: samples,
      },
    };
  }

  async screenshot(options: DriverScreenshotOptions = {}): Promise<Uint8Array> {
    const page = this.getPage();
    if (options.target) {
      const locator = await this.locator(options.target);
      return locator.screenshot();
    }
    return page.screenshot({ fullPage: options.fullPage ?? false });
  }

  async getDiagnostics(): Promise<DriverDiagnostics> {
    const page = this.page;
    const blocked = this.blockedUrls();
    let brokenImages: string[] = [];
    if (page && !page.isClosed()) {
      try {
        const imageUrls = await page.evaluate(() =>
          Array.from(document.images)
            .filter((image) => image.complete && image.naturalWidth === 0)
            .map((image) => image.currentSrc || image.src),
        );
        brokenImages = imageUrls.filter((src) => {
          if (blocked.has(src)) return false;
          try {
            const parsed = new URL(src);
            return ![...blocked].some((item) => item === src || item.startsWith(`${parsed.origin}/`));
          } catch {
            return true;
          }
        });
      } catch {
        brokenImages = [];
      }
    }
    const blockedList = [...blocked];
    const failedRequests = this.failedRequests.filter((request) => {
      if (blocked.has(request.url)) return false;
      if (request.failure && /BLOCKED_BY_CLIENT|blockedbyclient/i.test(request.failure)) return false;
      return true;
    });
    const consoleErrors = this.consoleErrorEntries
      .filter((entry) => {
        if (!entry.url) return true;
        if (blocked.has(entry.url)) return false;
        return !blockedList.some((url) => url === entry.url || entry.text.includes(url));
      })
      .map((entry) => entry.text);
    return {
      consoleErrors,
      pageErrors: [...this.pageErrors],
      failedRequests,
      brokenImages,
      longTasks: [],
    };
  }
}
