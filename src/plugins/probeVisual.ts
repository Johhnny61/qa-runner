import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import type { Locator, Page } from "@playwright/test";
import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";
import type { TargetLocator } from "../contracts/schema.js";
import { LocalArtifactStore, type ArtifactStore } from "../core/artifactStore.js";
import type { QaCommandResult, QaHookContext, QaPlugin } from "../core/pluginRegistry.js";
import { resolveLocator } from "../engine/locatorResolver.js";
import { PROBE_LAYOUT_STATE_KEY, runLayoutProbe } from "./probeLayout.js";

export const PROBE_VISUAL_ID = "probe-visual";
export const PROBE_VISUAL_STATE_KEY = "__qaProbeVisual";
export const DEFAULT_MAX_DIFF_RATIO = 0.001;
export const DEFAULT_PIXEL_THRESHOLD = 0.1;
export const DEFAULT_ANIMATION_TIMEOUT_MS = 5000;
export const DEFAULT_FONTS_TIMEOUT_MS = 5000;

export interface VisualProbeConfig {
  readonly maxDiffRatio?: number;
  readonly pixelThreshold?: number;
  readonly maskTargets?: readonly (string | TargetLocator)[];
  readonly updateBaselines?: boolean;
  readonly baselineStore?: ArtifactStore;
  readonly animationTimeoutMs?: number;
  readonly fontsTimeoutMs?: number;
  readonly store?: ArtifactStore;
}

export interface BaselinePathOptions {
  readonly deviceClass: string;
  readonly orientation?: string;
  readonly colorScheme: string;
  readonly dataState: string;
  readonly flowId?: string;
  readonly name: string;
}

export interface PixelDiffResult {
  readonly dimensionsMatch: boolean;
  readonly baselineWidth: number;
  readonly baselineHeight: number;
  readonly actualWidth: number;
  readonly actualHeight: number;
  readonly changedPixels: number;
  readonly totalPixels: number;
  readonly diffRatio: number;
  readonly diffPng?: Uint8Array;
}

export interface CaptureScreenshotOptions {
  readonly target?: TargetLocator;
  readonly fullPage?: boolean;
  readonly waitForAnimations?: boolean;
  readonly waitForFonts?: boolean;
  readonly animationTimeoutMs?: number;
  readonly fontsTimeoutMs?: number;
  readonly maskTargets?: readonly (string | TargetLocator)[];
}

export interface CaptureScreenshotResult {
  readonly image: Uint8Array;
  readonly details: {
    readonly fontsWaited: boolean;
    readonly fontsTimedOut: boolean;
    readonly animationsTimedOut: boolean;
    readonly animationWaitMs: number;
    readonly maskedCount: number;
    readonly skippedMasks: readonly string[];
  };
}

function safeSegment(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 120) || "run"
  );
}

/** Builds qa/baselines/<device>/<state-or-theme>/<flow>/<name>.png (relative artifact key). */
export function buildBaselinePath(options: BaselinePathOptions): string {
  const device =
    options.orientation === "landscape"
      ? `${safeSegment(options.deviceClass)}-landscape`
      : safeSegment(options.deviceClass);
  const theme = safeSegment(options.colorScheme);
  const state = safeSegment(options.dataState);
  const stateOrTheme = state === "default" ? theme : `${theme}-${state}`;
  const flow = safeSegment(options.flowId ?? "main");
  return ["qa", "baselines", device, stateOrTheme, flow, `${safeSegment(options.name)}.png`].join("/");
}

export async function waitForFonts(page: Page, timeoutMs = DEFAULT_FONTS_TIMEOUT_MS): Promise<{ waited: boolean; timedOut: boolean }> {
  try {
    const done = await Promise.race([
      page.evaluate(async () => {
        if (document.fonts && document.fonts.ready) await document.fonts.ready;
        return true;
      }),
      delay(timeoutMs).then(() => false),
    ]);
    return { waited: done, timedOut: !done };
  } catch {
    return { waited: false, timedOut: false };
  }
}

export async function waitForAnimationsToSettle(
  page: Page,
  timeoutMs = DEFAULT_ANIMATION_TIMEOUT_MS,
): Promise<{ timedOut: boolean; waitedMs: number }> {
  try {
    return await page.evaluate(async (timeout) => {
      const started = performance.now();
      const running = () =>
        (typeof document.getAnimations === "function" ? document.getAnimations() : []).filter((animation) => {
          const playState: string = animation.playState;
          if (playState !== "running" && playState !== "pending") return false;
          const timing = animation.effect?.getComputedTiming();
          if (timing && timing.endTime === Infinity) return false;
          return true;
        });
      while (running().length > 0 && performance.now() - started < timeout) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      }
      return { timedOut: running().length > 0, waitedMs: Math.round(performance.now() - started) };
    }, timeoutMs);
  } catch {
    return { timedOut: false, waitedMs: 0 };
  }
}

async function resolveMaskLocators(
  page: Page,
  targets: readonly (string | TargetLocator)[],
): Promise<{ locators: Locator[]; skipped: string[] }> {
  const locators: Locator[] = [];
  const skipped: string[] = [];
  for (const target of targets) {
    try {
      if (typeof target === "string") {
        if (!target.trim()) {
          skipped.push(target);
          continue;
        }
        const locator = page.locator(target);
        if ((await locator.count()) === 0) {
          skipped.push(target);
          continue;
        }
        locators.push(locator.first());
      } else {
        locators.push(await resolveLocator(page, target));
      }
    } catch {
      skipped.push(typeof target === "string" ? target : JSON.stringify(target));
    }
  }
  return { locators, skipped };
}

/** Shared screenshot routine: fonts.ready, caret hidden, waits finite animations, applies masks. */
export async function captureScreenshot(
  page: Page,
  options: CaptureScreenshotOptions = {},
): Promise<CaptureScreenshotResult> {
  let fonts = { waited: false, timedOut: false };
  if (options.waitForFonts ?? true) fonts = await waitForFonts(page, options.fontsTimeoutMs ?? DEFAULT_FONTS_TIMEOUT_MS);
  const animations =
    options.waitForAnimations === false
      ? { timedOut: false, waitedMs: 0 }
      : await waitForAnimationsToSettle(page, options.animationTimeoutMs ?? DEFAULT_ANIMATION_TIMEOUT_MS);
  const masks =
    options.maskTargets && options.maskTargets.length > 0
      ? await resolveMaskLocators(page, options.maskTargets)
      : { locators: [] as Locator[], skipped: [] as string[] };
  const common = {
    caret: "hide" as const,
    timeout: 15_000,
    animations: "allow" as const,
    ...(masks.locators.length > 0 ? { mask: masks.locators } : {}),
  };
  let image: Uint8Array;
  if (options.target) {
    const locator = await resolveLocator(page, options.target);
    image = await locator.screenshot(common);
  } else {
    image = await page.screenshot({ ...common, fullPage: options.fullPage ?? false });
  }
  return {
    image: new Uint8Array(image),
    details: {
      fontsWaited: fonts.waited,
      fontsTimedOut: fonts.timedOut,
      animationsTimedOut: animations.timedOut,
      animationWaitMs: animations.waitedMs,
      maskedCount: masks.locators.length,
      skippedMasks: masks.skipped,
    },
  };
}

function buildSizeMismatchDiff(baseline: PNG, actual: PNG): Uint8Array {
  const width = Math.max(baseline.width, actual.width);
  const height = Math.max(baseline.height, actual.height);
  const diff = new PNG({ width, height });
  const inBounds = (x: number, y: number): boolean => x < width && y < height;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (!inBounds(x, y)) continue;
      const index = (y * width + x) * 4;
      const inBaseline = x < baseline.width && y < baseline.height;
      const inActual = x < actual.width && y < actual.height;
      if (inBaseline && inActual) {
        const bi = (y * baseline.width + x) * 4;
        const ai = (y * actual.width + x) * 4;
        const same =
          baseline.data[bi] === actual.data[ai] &&
          baseline.data[bi + 1] === actual.data[ai + 1] &&
          baseline.data[bi + 2] === actual.data[ai + 2] &&
          baseline.data[bi + 3] === actual.data[ai + 3];
        if (same) {
          diff.data[index] = actual.data[ai]!;
          diff.data[index + 1] = actual.data[ai + 1]!;
          diff.data[index + 2] = actual.data[ai + 2]!;
          diff.data[index + 3] = 80;
        } else {
          diff.data[index] = 255;
          diff.data[index + 1] = 0;
          diff.data[index + 2] = 0;
          diff.data[index + 3] = 255;
        }
      } else {
        diff.data[index] = 255;
        diff.data[index + 1] = 0;
        diff.data[index + 2] = 0;
        diff.data[index + 3] = 255;
      }
    }
  }
  return new Uint8Array(PNG.sync.write(diff));
}

/** Decodes both PNGs and runs pixelmatch; returns diff PNG bytes when pixels differ. */
export function computePixelDiff(
  baselinePng: Uint8Array,
  actualPng: Uint8Array,
  pixelThreshold = DEFAULT_PIXEL_THRESHOLD,
): PixelDiffResult {
  const baseline = PNG.sync.read(Buffer.from(baselinePng));
  const actual = PNG.sync.read(Buffer.from(actualPng));
  if (baseline.width !== actual.width || baseline.height !== actual.height) {
    const totalPixels = Math.max(1, baseline.width * baseline.height);
    return {
      dimensionsMatch: false,
      baselineWidth: baseline.width,
      baselineHeight: baseline.height,
      actualWidth: actual.width,
      actualHeight: actual.height,
      changedPixels: totalPixels,
      totalPixels,
      diffRatio: 1,
      diffPng: buildSizeMismatchDiff(baseline, actual),
    };
  }
  const { width, height } = baseline;
  const diff = new PNG({ width, height });
  const changedPixels = pixelmatch(baseline.data, actual.data, diff.data, width, height, {
    threshold: pixelThreshold,
  });
  const totalPixels = width * height;
  const diffRatio = totalPixels > 0 ? changedPixels / totalPixels : 0;
  return {
    dimensionsMatch: true,
    baselineWidth: width,
    baselineHeight: height,
    actualWidth: actual.width,
    actualHeight: actual.height,
    changedPixels,
    totalPixels,
    diffRatio,
    ...(changedPixels > 0 ? { diffPng: new Uint8Array(PNG.sync.write(diff)) } : {}),
  };
}

async function readBaseline(store: ArtifactStore, key: string): Promise<Uint8Array | undefined> {
  if (typeof store.read === "function") return store.read(key);
  const withResolve = store as ArtifactStore & { resolve?: (relativePath: string) => string };
  if (typeof withResolve.resolve === "function") {
    try {
      return await readFile(withResolve.resolve(key));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }
  return undefined;
}

function setLastVisualResult(meta: Record<string, unknown>, value: Record<string, unknown>): void {
  meta.lastVisualResult = value;
  meta[PROBE_VISUAL_STATE_KEY] = value;
}

function visualConfig(meta: Record<string, unknown>): VisualProbeConfig {
  const raw = meta.probeVisual;
  return typeof raw === "object" && raw !== null ? (raw as VisualProbeConfig) : {};
}

async function runScreenshotCommand(context: QaHookContext): Promise<QaCommandResult> {
  const step = context.step;
  if (!step || step.action !== "screenshot") return {};
  const meta = context.meta;
  const page = meta.page as Page | undefined;
  if (!page || page.isClosed()) throw new Error("Screenshot probe: page is not available");

  const selected = Array.isArray(meta.selectedPlugins) ? (meta.selectedPlugins as unknown[]) : [];
  const layoutActive = selected.includes("probe-layout") || meta[PROBE_LAYOUT_STATE_KEY] !== undefined;
  if (layoutActive) {
    const layout = await runLayoutProbe(meta, { trigger: "screenshot" });
    if (!layout.passed) {
      throw new Error(`Layout check before screenshot failed: ${layout.message ?? "layout violation"}`);
    }
  }

  const config = visualConfig(meta);
  const stepExtra = step as {
    maskTargets?: (string | TargetLocator)[];
    maxDiffRatio?: number;
    pixelThreshold?: number;
  };
  const maskTargets: (string | TargetLocator)[] = [
    ...(config.maskTargets ?? []),
    ...(stepExtra.maskTargets ?? []),
  ];
  const captured = await captureScreenshot(page, {
    ...(step.target !== undefined ? { target: step.target } : {}),
    ...(step.fullPage !== undefined ? { fullPage: step.fullPage } : {}),
    waitForAnimations: true,
    waitForFonts: true,
    maskTargets,
    ...(typeof config.animationTimeoutMs === "number" ? { animationTimeoutMs: config.animationTimeoutMs } : {}),
    ...(typeof config.fontsTimeoutMs === "number" ? { fontsTimeoutMs: config.fontsTimeoutMs } : {}),
  });

  const artifacts = (meta.artifacts ?? config.store) as ArtifactStore | undefined;
  if (!artifacts) throw new Error("Screenshot probe: artifact store is missing in hook meta");
  const artifactPrefix = typeof meta.artifactPrefix === "string" ? meta.artifactPrefix : context.runId;
  const screenshotKey = artifacts.getRelativeKey(artifactPrefix, "screenshots", `${step.name}.png`);
  await artifacts.save(screenshotKey, captured.image);

  const baselineStore =
    config.baselineStore ?? (meta.baselineStore as ArtifactStore | undefined) ?? new LocalArtifactStore(context.cwd);
  const deviceClass = typeof meta.deviceClass === "string" ? meta.deviceClass : "unknown-device";
  const orientation = typeof meta.orientation === "string" ? meta.orientation : undefined;
  const colorScheme = typeof meta.colorScheme === "string" ? meta.colorScheme : "light";
  const dataState = typeof meta.dataState === "string" ? meta.dataState : "default";
  const flowId = typeof meta.flowId === "string" ? meta.flowId : undefined;
  const baselineKey = buildBaselinePath({
    deviceClass,
    ...(orientation !== undefined ? { orientation } : {}),
    colorScheme,
    dataState,
    ...(flowId !== undefined ? { flowId } : {}),
    name: step.name,
  });
  const updateBaselines = config.updateBaselines === true || meta.updateBaselines === true;
  const existingBaseline = await readBaseline(baselineStore, baselineKey);

  const baseDetails: Record<string, unknown> = {
    screenshot: screenshotKey,
    baseline: baselineKey,
    fontsWaited: captured.details.fontsWaited,
    maskedCount: captured.details.maskedCount,
    skippedMasks: captured.details.skippedMasks,
  };

  if (updateBaselines || existingBaseline === undefined) {
    await baselineStore.save(baselineKey, captured.image);
    const status = existingBaseline === undefined ? "NEW_BASELINE" : "UPDATED_BASELINE";
    const message = `${status} ${baselineKey}`;
    setLastVisualResult(meta, { status, screenshot: screenshotKey, baseline: baselineKey });
    return { message, artifact: screenshotKey, details: { ...baseDetails, status } };
  }

  const threshold = stepExtra.pixelThreshold ?? config.pixelThreshold ?? DEFAULT_PIXEL_THRESHOLD;
  const maxDiffRatio = stepExtra.maxDiffRatio ?? config.maxDiffRatio ?? DEFAULT_MAX_DIFF_RATIO;
  const diff = computePixelDiff(existingBaseline, captured.image, threshold);
  const diffInfo: Record<string, unknown> = {
    dimensionsMatch: diff.dimensionsMatch,
    baselineSize: { width: diff.baselineWidth, height: diff.baselineHeight },
    actualSize: { width: diff.actualWidth, height: diff.actualHeight },
    changedPixels: diff.changedPixels,
    totalPixels: diff.totalPixels,
    diffRatio: diff.diffRatio,
    maxDiffRatio,
  };
  const details: Record<string, unknown> = { ...baseDetails, diff: diffInfo };

  if (!diff.dimensionsMatch || diff.diffRatio > maxDiffRatio) {
    let diffArtifact: string | undefined;
    if (diff.diffPng) {
      diffArtifact = artifacts.getRelativeKey(artifactPrefix, "diffs", `${step.name}.diff.png`);
      await artifacts.save(diffArtifact, diff.diffPng);
      diffInfo.diffArtifact = diffArtifact;
      details.diffArtifact = diffArtifact;
    }
    const message = !diff.dimensionsMatch
      ? `Screenshot "${step.name}" dimensions changed: baseline ${diff.baselineWidth}x${diff.baselineHeight} vs actual ${diff.actualWidth}x${diff.actualHeight}${diffArtifact ? `; diff: ${diffArtifact}` : ""} (${baselineKey})`
      : `Pixel diff ${(diff.diffRatio * 100).toFixed(3)}% (${diff.changedPixels}/${diff.totalPixels} px) exceeds ${(maxDiffRatio * 100).toFixed(3)}%${diffArtifact ? `; diff: ${diffArtifact}` : ""} (${baselineKey})`;
    setLastVisualResult(meta, {
      status: "DIFF",
      screenshot: screenshotKey,
      baseline: baselineKey,
      ...(diffArtifact ? { diffArtifact } : {}),
      diffRatio: diff.diffRatio,
      changedPixels: diff.changedPixels,
      totalPixels: diff.totalPixels,
      message,
    });
    throw new Error(message);
  }

  const message = `Match diff=${(diff.diffRatio * 100).toFixed(4)}% (${baselineKey})`;
  setLastVisualResult(meta, {
    status: "MATCH",
    screenshot: screenshotKey,
    baseline: baselineKey,
    diffRatio: diff.diffRatio,
    changedPixels: diff.changedPixels,
    totalPixels: diff.totalPixels,
  });
  return { message, artifact: screenshotKey, details: { ...details, status: "MATCH" } };
}

/**
 * Probe plugin: owns the screenshot command. Waits for document.fonts.ready, hides caret,
 * waits for finite animations (except motion midframe capture), applies maskTargets, stores
 * baselines under qa/baselines/<device>/<state-or-theme>/... via ArtifactStore, runs
 * pixelmatch diff, saves diff PNG on threshold breach, returns NEW_BASELINE without a baseline
 * and overwrites baselines with --update-baselines.
 */
export const probeVisualPlugin: QaPlugin = {
  id: PROBE_VISUAL_ID,
  name: "Visual regression probe (screenshots, baselines, pixel diff)",
  version: "0.1.0",
  kind: "probe",
  defaultEnabled: true,
  hooks: {},
  commands: {
    screenshot: runScreenshotCommand,
  },
};
