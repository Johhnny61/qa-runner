import { setTimeout as delay } from "node:timers/promises";
import type { ElementHandle, Locator, Page } from "@playwright/test";
import type { TargetLocator } from "../contracts/schema.js";
import type { ArtifactStore } from "../core/artifactStore.js";
import type { QaCommand, QaHookContext, QaPlugin } from "../core/pluginRegistry.js";
import { resolveLocator } from "../engine/locatorResolver.js";
import { captureScreenshot } from "./probeVisual.js";

export const PROBE_MOTION_ID = "probe-motion";
export const PROBE_MOTION_STATE_KEY = "__qaProbeMotion";
export const DEFAULT_SAMPLE_AT_RATIO = 0.5;
export const DEFAULT_MAX_FRAME_MS = 200;
export const DEFAULT_MAX_HORIZONTAL_DRIFT_PX = 2;
export const DEFAULT_MOTION_DURATION_MS = 600;
export const DEFAULT_MAX_WAIT_MS = 5000;
export const DEFAULT_START_TIMEOUT_MS = 500;
export const DEFAULT_MOTION_PROPERTY = "transform";
export const DEFAULT_REDUCED_MOTION_MAX_DURATION_MS = 100;

export type MotionTrigger = "auto" | "none" | "tap" | "hover" | "focus";

export interface MotionProbeConfig {
  readonly trigger?: MotionTrigger;
  readonly triggerTarget?: TargetLocator;
  readonly property?: string;
  readonly sampleAtRatio?: number;
  readonly durationMs?: number;
  readonly maxFrameMs?: number;
  readonly maxHorizontalDriftPx?: number;
  readonly captureMidframe?: boolean;
  readonly maxWaitMs?: number;
  readonly startTimeoutMs?: number;
  readonly maskTargets?: readonly (string | TargetLocator)[];
  readonly reducedMotionMaxDurationMs?: number;
}

export interface MotionAnimationInfo {
  readonly name: string;
  readonly playState: string;
  readonly durationMs: number;
  readonly endTimeMs: number;
  readonly currentTimeMs?: number;
}

export interface MotionRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly left: number;
  readonly right: number;
}

export interface MotionSample {
  readonly t: number;
  readonly value: string;
  readonly rect: MotionRect;
  readonly animations: readonly MotionAnimationInfo[];
}

export interface MotionCheckOptions {
  readonly target?: TargetLocator;
  readonly trigger?: MotionTrigger;
  readonly triggerTarget?: TargetLocator;
  readonly property?: string;
  readonly sampleAtRatio?: number;
  readonly durationMs?: number;
  readonly maxFrameMs?: number;
  readonly maxHorizontalDriftPx?: number;
  readonly captureMidframe?: boolean;
  readonly maxWaitMs?: number;
  readonly startTimeoutMs?: number;
  readonly maskTargets?: readonly (string | TargetLocator)[];
  readonly onMidframe?: (image: Uint8Array) => Promise<string | undefined> | string | undefined;
}

export interface MotionProbeResult {
  readonly passed: boolean;
  readonly message?: string;
  readonly failures: readonly string[];
  readonly property: string;
  readonly trigger: string;
  readonly sampleAtRatio: number;
  readonly start: MotionSample;
  readonly mid: MotionSample;
  readonly end: MotionSample;
  readonly animations: readonly MotionAnimationInfo[];
  readonly animationCount: number;
  readonly frameDeltas: readonly number[];
  readonly p95FrameMs: number;
  readonly maxFrameMs: number;
  readonly maxFrameThresholdMs: number;
  readonly freezes: readonly number[];
  readonly longTasks: readonly { readonly startTime: number; readonly duration: number }[];
  readonly longTaskSupported: boolean;
  readonly longTaskSkipped: boolean;
  readonly horizontalDriftPx: number;
  readonly widthDriftPx: number;
  readonly leftDriftPx: number;
  readonly maxHorizontalDriftPx: number;
  readonly tabularNums: boolean | null;
  readonly teleportation: boolean;
  readonly startEqualsEnd: boolean;
  readonly midEqualsStart: boolean;
  readonly midEqualsEnd: boolean;
  readonly midframeArtifact?: string;
  readonly midframeCaptured: boolean;
  readonly details: Readonly<Record<string, unknown>>;
}

export interface ReducedMotionOptions {
  readonly target?: TargetLocator;
  readonly maxDurationMs?: number;
}

export interface ReducedMotionViolation {
  readonly tag: string;
  readonly id?: string;
  readonly classes: readonly string[];
  readonly testId?: string;
  readonly pseudo?: string;
  readonly property: string;
  readonly durationMs: number;
  readonly value?: string;
  readonly name?: string;
  readonly playState?: string;
}

export interface ReducedMotionResult {
  readonly passed: boolean;
  readonly message?: string;
  readonly maxDurationMs: number;
  readonly longestDurationMs: number;
  readonly violations: readonly ReducedMotionViolation[];
  readonly animations: readonly MotionAnimationInfo[];
  readonly elementsChecked: number;
  readonly reducedMotionActive: boolean;
  readonly reducedMotionEmulated: boolean;
  readonly details: Readonly<Record<string, unknown>>;
}

interface MotionMonitorData {
  readonly triggerTime: number | null;
  readonly triggerIndex: number;
  readonly stoppedAt: number;
  readonly startedAt: number;
  readonly samples: MotionSample[];
  readonly frameDeltas: number[];
  readonly longTasks: Array<{ startTime: number; duration: number }>;
  readonly longTaskSupported: boolean;
  readonly longTaskSkipped: boolean;
}

interface MotionPollData {
  readonly now: number;
  readonly triggerTime: number | null;
  readonly animations: MotionAnimationInfo[];
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return round2(sorted[rank] ?? 0);
}

export function summarizeFrameDeltas(
  deltas: readonly number[],
  thresholdMs: number,
): { p95FrameMs: number; maxFrameMs: number; avgFrameMs: number; freezes: number[] } {
  const clean = deltas.filter((delta) => Number.isFinite(delta) && delta > 0);
  const maxFrameMs = clean.length > 0 ? round2(Math.max(...clean)) : 0;
  const avgFrameMs = clean.length > 0 ? round2(clean.reduce((sum, value) => sum + value, 0) / clean.length) : 0;
  const freezes = clean.filter((delta) => delta > thresholdMs).map(round2);
  return { p95FrameMs: percentile(clean, 95), maxFrameMs, avgFrameMs, freezes };
}

function rectsEqual(a: MotionRect, b: MotionRect, tolerance = 0.6): boolean {
  return (
    Math.abs(a.x - b.x) <= tolerance &&
    Math.abs(a.y - b.y) <= tolerance &&
    Math.abs(a.width - b.width) <= tolerance &&
    Math.abs(a.height - b.height) <= tolerance
  );
}

export function motionSamplesEqual(a: MotionSample, b: MotionSample): boolean {
  return a.value === b.value && rectsEqual(a.rect, b.rect);
}

export function computeHorizontalDrift(samples: readonly MotionSample[]): {
  widthDriftPx: number;
  leftDriftPx: number;
  horizontalDriftPx: number;
} {
  if (samples.length === 0) return { widthDriftPx: 0, leftDriftPx: 0, horizontalDriftPx: 0 };
  let minWidth = Infinity;
  let maxWidth = -Infinity;
  let minLeft = Infinity;
  let maxLeft = -Infinity;
  for (const sample of samples) {
    minWidth = Math.min(minWidth, sample.rect.width);
    maxWidth = Math.max(maxWidth, sample.rect.width);
    minLeft = Math.min(minLeft, sample.rect.left);
    maxLeft = Math.max(maxLeft, sample.rect.left);
  }
  const widthDriftPx = round2(Math.max(0, maxWidth - minWidth));
  const leftDriftPx = round2(Math.max(0, maxLeft - minLeft));
  return { widthDriftPx, leftDriftPx, horizontalDriftPx: widthDriftPx };
}

function mergeAnimations(
  existing: readonly MotionAnimationInfo[],
  incoming: readonly MotionAnimationInfo[],
): MotionAnimationInfo[] {
  const map = new Map<string, MotionAnimationInfo>();
  for (const animation of [...existing, ...incoming]) {
    const key = `${animation.name}|${animation.durationMs}|${animation.endTimeMs}`;
    const prev = map.get(key);
    if (!prev) map.set(key, animation);
    else if ((prev.playState === "finished" || prev.playState === "idle") && animation.playState === "running") map.set(key, animation);
  }
  return [...map.values()];
}

async function startMonitor(
  page: Page,
  arg: { handle: ElementHandle<Element> | null; useDocument: boolean; property: string },
): Promise<{ startedAt: number; longTaskSupported: boolean; longTaskSkipped: boolean }> {
  return page.evaluate((params: { handle: Element | null; useDocument: boolean; property: string }) => {
    const w = window as unknown as { __qaMotionMonitor?: Record<string, unknown> };
    const el = params.handle ?? document.documentElement;
    const property = params.property;
    const round = (value: number): number => Math.round(value * 100) / 100;
    const readStyle = (element: Element): string => {
      const style = getComputedStyle(element);
      if (property.includes("-")) return style.getPropertyValue(property).trim();
      const direct = (style as unknown as Record<string, unknown>)[property];
      if (typeof direct === "string") return direct;
      return style.getPropertyValue(property).trim();
    };
    const readRect = (element: Element): MotionRect => {
      const rect = element.getBoundingClientRect();
      return {
        x: round(rect.x),
        y: round(rect.y),
        width: round(rect.width),
        height: round(rect.height),
        left: round(rect.left),
        right: round(rect.right),
      };
    };
    const readAnimations = (element: Element): MotionAnimationInfo[] => {
      let list: Animation[] = [];
      try {
        if (params.useDocument) list = typeof document.getAnimations === "function" ? document.getAnimations() : [];
        else list = typeof element.getAnimations === "function" ? element.getAnimations({ subtree: true }) : [];
      } catch {
        list = [];
      }
      return list.map((animation) => {
        const timing = animation.effect?.getComputedTiming();
        const duration = timing && typeof timing.duration === "number" ? timing.duration : 0;
        const end = timing && typeof timing.endTime === "number" ? timing.endTime : duration;
        const named = animation as Animation & { animationName?: string; transitionProperty?: string };
        const current = typeof animation.currentTime === "number" ? animation.currentTime : undefined;
        return {
          name: named.animationName ?? named.transitionProperty ?? (animation.id || "animation"),
          playState: animation.playState,
          durationMs: Math.round(duration),
          endTimeMs: Number.isFinite(end) ? Math.round(end) : 999_999_999,
          ...(current !== undefined ? { currentTimeMs: Math.round(current) } : {}),
        };
      });
    };
    const state: Record<string, unknown> = {
      active: true,
      property,
      startedAt: round(performance.now()),
      triggerTime: null,
      triggerIndex: 0,
      samples: [] as MotionSample[],
      frameDeltas: [] as number[],
      longTasks: [] as Array<{ startTime: number; duration: number }>,
      longTaskSupported: false,
      longTaskSkipped: true,
      observer: null as PerformanceObserver | null,
      raf: 0,
      lastFrame: performance.now(),
    };
    const sample = (now: number): void => {
      try {
        const samples = state.samples as MotionSample[];
        samples.push({
          t: round(now),
          value: readStyle(el),
          rect: readRect(el),
          animations: readAnimations(el),
        });
        if (samples.length > 1500) samples.splice(0, samples.length - 1500);
      } catch {
        // Element may be detached during a route transition; keep monitoring.
      }
    };
    if (
      typeof PerformanceObserver !== "undefined" &&
      Array.isArray(PerformanceObserver.supportedEntryTypes) &&
      PerformanceObserver.supportedEntryTypes.includes("longtask")
    ) {
      try {
        const observer = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            (state.longTasks as Array<{ startTime: number; duration: number }>).push({
              startTime: round(entry.startTime),
              duration: round(entry.duration),
            });
          }
        });
        observer.observe({ entryTypes: ["longtask"] });
        state.observer = observer;
        state.longTaskSupported = true;
        state.longTaskSkipped = false;
      } catch {
        state.longTaskSupported = false;
        state.longTaskSkipped = true;
      }
    }
    sample(performance.now());
    const loop = (now: number): void => {
      if (state.active !== true) return;
      const last = state.lastFrame as number;
      const delta = now - last;
      state.lastFrame = now;
      (state.frameDeltas as number[]).push(round(delta));
      sample(now);
      state.raf = requestAnimationFrame(loop);
    };
    state.raf = requestAnimationFrame(loop);
    state.poll = (): MotionPollData => ({
      now: round(performance.now()),
      triggerTime: state.triggerTime as number | null,
      animations: readAnimations(el),
    });
    state.markTrigger = (): void => {
      const now = performance.now();
      state.triggerTime = round(now);
      state.triggerIndex = (state.samples as MotionSample[]).length;
      (state.frameDeltas as number[]).length = 0;
      state.lastFrame = now;
      sample(now);
    };
    state.stop = (): MotionMonitorData => {
      const now = performance.now();
      sample(now);
      state.active = false;
      cancelAnimationFrame(state.raf as number);
      const observer = state.observer as PerformanceObserver | null;
      if (observer) {
        try {
          observer.disconnect();
        } catch {
          // Ignore observer shutdown errors.
        }
      }
      const result: MotionMonitorData = {
        triggerTime: state.triggerTime as number | null,
        triggerIndex: state.triggerIndex as number,
        stoppedAt: round(now),
        startedAt: state.startedAt as number,
        samples: [...(state.samples as MotionSample[])],
        frameDeltas: [...(state.frameDeltas as number[])],
        longTasks: [...(state.longTasks as Array<{ startTime: number; duration: number }>)],
        longTaskSupported: state.longTaskSupported as boolean,
        longTaskSkipped: state.longTaskSkipped as boolean,
      };
      delete w.__qaMotionMonitor;
      return result;
    };
    w.__qaMotionMonitor = state;
    return {
      startedAt: state.startedAt as number,
      longTaskSupported: state.longTaskSupported as boolean,
      longTaskSkipped: state.longTaskSkipped as boolean,
    };
  }, arg);
}

async function pollMonitor(page: Page): Promise<MotionPollData | null> {
  return page.evaluate(() => {
    const w = window as unknown as { __qaMotionMonitor?: { poll?: () => MotionPollData } };
    if (!w.__qaMotionMonitor || typeof w.__qaMotionMonitor.poll !== "function") return null;
    return w.__qaMotionMonitor.poll();
  });
}

async function runMidframeCapture(
  page: Page,
  options: MotionCheckOptions,
): Promise<{ image?: Uint8Array; artifact?: string; error?: string }> {
  try {
    const shot = await captureScreenshot(page, {
      waitForAnimations: false,
      waitForFonts: false,
      ...(options.maskTargets !== undefined ? { maskTargets: options.maskTargets } : {}),
    });
    let artifact: string | undefined;
    if (options.onMidframe) artifact = await options.onMidframe(shot.image);
    return { image: shot.image, ...(artifact !== undefined ? { artifact } : {}) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Command implementation for checkMotion: samples computed style + rect before / at
 * sampleAtRatio / after trigger, verifies real animations from el.getAnimations(), rAF frame
 * intervals (p95/max/freezes), longtask support (Chromium only, skipped on WebKit),
 * horizontal width drift (tabular-nums hint), teleportation detection and optional midframe screenshot.
 */
export async function checkMotionProbe(page: Page, options: MotionCheckOptions = {}): Promise<MotionProbeResult> {
  const property = options.property ?? DEFAULT_MOTION_PROPERTY;
  const ratio = clamp(options.sampleAtRatio ?? DEFAULT_SAMPLE_AT_RATIO, 0, 1);
  const maxFrameThresholdMs = options.maxFrameMs !== undefined && options.maxFrameMs > 0 ? options.maxFrameMs : DEFAULT_MAX_FRAME_MS;
  const maxHorizontalDriftPx =
    options.maxHorizontalDriftPx !== undefined && options.maxHorizontalDriftPx >= 0
      ? options.maxHorizontalDriftPx
      : DEFAULT_MAX_HORIZONTAL_DRIFT_PX;
  const durationMs = options.durationMs !== undefined && options.durationMs > 0 ? options.durationMs : DEFAULT_MOTION_DURATION_MS;
  const maxWaitMs = options.maxWaitMs !== undefined && options.maxWaitMs > 0 ? options.maxWaitMs : DEFAULT_MAX_WAIT_MS;
  const startTimeoutMs =
    options.startTimeoutMs !== undefined && options.startTimeoutMs >= 0 ? options.startTimeoutMs : DEFAULT_START_TIMEOUT_MS;
  const requestedTrigger: MotionTrigger = options.trigger ?? "auto";

  let locator: Locator | undefined;
  if (options.target) locator = await resolveLocator(page, options.target);
  const useDocument = !locator;
  let handle: ElementHandle<Element> | null = null;
  if (locator) {
    handle = (await locator.elementHandle()) as ElementHandle<Element> | null;
    if (!handle) throw new Error(`checkMotion target not found: ${JSON.stringify(options.target)}`);
  }

  await startMonitor(page, { handle, useDocument, property });
  let triggerUsed: string = requestedTrigger;
  let monitorData: MotionMonitorData | undefined;
  let stopError: string | undefined;
  const stop = async (): Promise<void> => {
    if (monitorData) return;
    try {
      monitorData = await page.evaluate(() => {
        const w = window as unknown as { __qaMotionMonitor?: { stop?: () => MotionMonitorData } };
        if (!w.__qaMotionMonitor || typeof w.__qaMotionMonitor.stop !== "function") return undefined;
        return w.__qaMotionMonitor.stop();
      });
    } catch (error) {
      stopError = error instanceof Error ? error.message : String(error);
    }
  };

  let midAtPerf: number | undefined;
  let midframeArtifact: string | undefined;
  let midframeCaptured = false;
  let midframeError: string | undefined;
  let polls: MotionAnimationInfo[] = [];
  let firstDetection:
    | { now: number; remainingFinite: number; finite: boolean; hasInfinite: boolean }
    | undefined;

  try {
    if (requestedTrigger === "auto") {
      const initial = await pollMonitor(page);
      const runningNow = (initial?.animations ?? []).some(
        (animation) => (animation.playState === "running" || animation.playState === "pending") && animation.durationMs > 0,
      );
      triggerUsed = runningNow ? "none" : locator ? "tap" : "none";
    }

    await page.evaluate(() => {
      const w = window as unknown as { __qaMotionMonitor?: { markTrigger?: () => void } };
      if (w.__qaMotionMonitor && typeof w.__qaMotionMonitor.markTrigger === "function") w.__qaMotionMonitor.markTrigger();
    });

    if (triggerUsed === "tap" || triggerUsed === "hover" || triggerUsed === "focus") {
      const triggerLocator =
        options.triggerTarget !== undefined
          ? await resolveLocator(page, options.triggerTarget)
          : locator;
      if (!triggerLocator) {
        throw new Error(`checkMotion trigger "${triggerUsed}" requires target or triggerTarget`);
      }
      if (triggerUsed === "tap") await triggerLocator.click();
      else if (triggerUsed === "hover") await triggerLocator.hover();
      else await triggerLocator.focus();
    }

    const loopStarted = Date.now();
    const deadline = loopStarted + maxWaitMs;
    let fallbackWindowEnd: number | undefined;

    while (Date.now() < deadline) {
      const poll = await pollMonitor(page);
      if (!poll) break;
      if (poll.animations.length > 0) polls = mergeAnimations(polls, poll.animations);
      const active = poll.animations.filter(
        (animation) =>
          (animation.playState === "running" || animation.playState === "pending") && animation.durationMs > 0,
      );
      const finiteActive = active.filter((animation) => animation.endTimeMs < 999_999_999);
      const infiniteActive = active.filter((animation) => animation.endTimeMs >= 999_999_999);

      if (!firstDetection && active.length > 0) {
        const remainingFinite = finiteActive.reduce(
          (max, animation) => Math.max(max, animation.endTimeMs - (animation.currentTimeMs ?? 0)),
          0,
        );
        const finite = finiteActive.length > 0;
        firstDetection = {
          now: poll.now,
          remainingFinite: Math.max(0, remainingFinite),
          finite,
          hasInfinite: infiniteActive.length > 0,
        };
        const elapsed = active.reduce((max, animation) => Math.max(max, animation.currentTimeMs ?? 0), 0);
        const windowMs = finite ? Math.max(1, remainingFinite) : durationMs;
        const trueMid = poll.now - elapsed + ratio * (elapsed + windowMs);
        const fallbackMid = poll.now + ratio * windowMs;
        midAtPerf = trueMid > poll.now + 2 ? trueMid : fallbackMid;
      }

      if (options.captureMidframe && !midframeCaptured && midAtPerf !== undefined && poll.now >= midAtPerf) {
        const shot = await runMidframeCapture(page, options);
        midframeCaptured = shot.image !== undefined;
        if (shot.artifact !== undefined) midframeArtifact = shot.artifact;
        if (shot.error !== undefined) midframeError = shot.error;
      }

      const stillRunningFinite = poll.animations.some(
        (animation) =>
          (animation.playState === "running" || animation.playState === "pending") &&
          animation.durationMs > 0 &&
          animation.endTimeMs < 999_999_999,
      );

      if (firstDetection) {
        const windowDone = firstDetection.finite
          ? !stillRunningFinite
          : poll.now >= firstDetection.now + durationMs;
        const midframeReady =
          !options.captureMidframe || midframeCaptured || midAtPerf === undefined || poll.now >= midAtPerf;
        if (windowDone && midframeReady) break;
      } else if (Date.now() - loopStarted >= startTimeoutMs) {
        fallbackWindowEnd ??= poll.now + durationMs;
        if (options.captureMidframe && !midframeCaptured && poll.triggerTime !== null) {
          const fallbackMid = poll.triggerTime + ratio * durationMs;
          if (poll.now >= fallbackMid) {
            const shot = await runMidframeCapture(page, options);
            midframeCaptured = shot.image !== undefined;
            if (shot.artifact !== undefined) midframeArtifact = shot.artifact;
            if (shot.error !== undefined) midframeError = shot.error;
          }
        }
        if (poll.now >= fallbackWindowEnd) break;
      }
      await delay(16);
    }

    if (options.captureMidframe && !midframeCaptured) {
      const shot = await runMidframeCapture(page, options);
      midframeCaptured = shot.image !== undefined;
      if (shot.artifact !== undefined) midframeArtifact = shot.artifact;
      if (shot.error !== undefined) midframeError = shot.error;
    }
    await delay(50);
  } finally {
    await stop();
  }

  if (!monitorData) {
    throw new Error(`checkMotion monitor failed to stop${stopError ? `: ${stopError}` : ""}`);
  }
  const data = monitorData;
  const samples = data.samples;
  if (samples.length === 0) throw new Error("checkMotion collected no samples");
  const triggerIndex = clamp(data.triggerIndex, 0, samples.length - 1);
  const start = samples[triggerIndex]!;
  const end = samples[samples.length - 1]!;
  const postTrigger = samples.slice(triggerIndex);

  let midTarget: number;
  if (midAtPerf !== undefined) {
    midTarget = midAtPerf;
  } else {
    const activeSamples = postTrigger.filter((sample) => sample.animations.length > 0);
    if (activeSamples.length >= 2) {
      const first = activeSamples[0]!;
      const last = activeSamples[activeSamples.length - 1]!;
      midTarget = first.t + ratio * Math.max(0, last.t - first.t);
    } else {
      midTarget = start.t + ratio * Math.max(0, end.t - start.t);
    }
  }
  let mid = start;
  let bestDistance = Math.abs(start.t - midTarget);
  for (const sample of samples) {
    const distance = Math.abs(sample.t - midTarget);
    if (distance < bestDistance) {
      bestDistance = distance;
      mid = sample;
    }
  }

  let animations: MotionAnimationInfo[] = [];
  for (const sample of postTrigger) animations = mergeAnimations(animations, sample.animations);
  animations = mergeAnimations(animations, polls);
  const realAnimations = animations.filter((animation) => animation.durationMs > 0);
  const frameStats = summarizeFrameDeltas(data.frameDeltas, maxFrameThresholdMs);
  const drift = computeHorizontalDrift(postTrigger);
  const startEqualsEnd = motionSamplesEqual(start, end);
  const midEqualsStart = motionSamplesEqual(mid, start);
  const midEqualsEnd = motionSamplesEqual(mid, end);
  const teleportation = midEqualsStart || midEqualsEnd;

  let tabularNums: boolean | null = null;
  if (handle) {
    try {
      const fontVariant = await handle.evaluate((element) => {
        try {
          return getComputedStyle(element).fontVariantNumeric || "normal";
        } catch {
          return null;
        }
      });
      if (typeof fontVariant === "string") tabularNums = fontVariant.includes("tabular-nums");
    } catch {
      tabularNums = null;
    }
  }

  const failures: string[] = [];
  if (realAnimations.length === 0) {
    failures.push("real animation did not run: el.getAnimations() returned no animation with duration > 0");
  }
  if (startEqualsEnd) failures.push("start === end: computed style value and rect did not change");
  if (teleportation) {
    failures.push(
      `teleportation: mid sample equals ${midEqualsStart && midEqualsEnd ? "both start and end" : midEqualsStart ? "start" : "end"}`,
    );
  }
  if (frameStats.freezes.length > 0) {
    failures.push(
      `frame freezes: ${frameStats.freezes.length} rAF interval(s) > maxFrameMs (${maxFrameThresholdMs}ms), worst ${frameStats.maxFrameMs}ms`,
    );
  }
  const longTaskHits = data.longTasks.filter((task) => task.duration > maxFrameThresholdMs);
  if (data.longTaskSupported && longTaskHits.length > 0) {
    failures.push(
      `long tasks: ${longTaskHits.length} task(s) > ${maxFrameThresholdMs}ms, worst ${round2(Math.max(...longTaskHits.map((task) => task.duration)))}ms`,
    );
  }
  if (drift.horizontalDriftPx > maxHorizontalDriftPx) {
    failures.push(
      `horizontal width jitter ${drift.horizontalDriftPx}px > maxHorizontalDriftPx (${maxHorizontalDriftPx}px)` +
        (tabularNums === false ? "; use font-variant-numeric: tabular-nums" : ""),
    );
  }

  const passed = failures.length === 0;
  const message = passed
    ? `Motion OK: animations=${realAnimations.length}, p95FrameMs=${frameStats.p95FrameMs}, maxFrameMs=${frameStats.maxFrameMs}, drift=${drift.horizontalDriftPx}px`
    : `checkMotion failed: ${failures.join("; ")}`;
  const details: Record<string, unknown> = {
    trigger: triggerUsed,
    property,
    sampleAtRatio: ratio,
    animationCount: realAnimations.length,
    frameDeltas: data.frameDeltas,
    freezes: frameStats.freezes,
    p95FrameMs: frameStats.p95FrameMs,
    maxFrameMs: frameStats.maxFrameMs,
    maxFrameThresholdMs,
    longTasks: data.longTasks,
    longTaskSupported: data.longTaskSupported,
    longTaskSkipped: data.longTaskSkipped,
    horizontalDriftPx: drift.horizontalDriftPx,
    widthDriftPx: drift.widthDriftPx,
    leftDriftPx: drift.leftDriftPx,
    maxHorizontalDriftPx,
    tabularNums,
    teleportation,
    startEqualsEnd,
    start,
    mid,
    end,
    ...(midframeArtifact !== undefined ? { midframeArtifact } : {}),
    midframeCaptured,
    ...(midframeError !== undefined ? { midframeError } : {}),
  };

  const result: MotionProbeResult = {
    passed,
    ...(message !== undefined ? { message } : {}),
    failures,
    property,
    trigger: triggerUsed,
    sampleAtRatio: ratio,
    start,
    mid,
    end,
    animations,
    animationCount: realAnimations.length,
    frameDeltas: data.frameDeltas,
    p95FrameMs: frameStats.p95FrameMs,
    maxFrameMs: frameStats.maxFrameMs,
    maxFrameThresholdMs,
    freezes: frameStats.freezes,
    longTasks: data.longTasks,
    longTaskSupported: data.longTaskSupported,
    longTaskSkipped: data.longTaskSkipped,
    horizontalDriftPx: drift.horizontalDriftPx,
    widthDriftPx: drift.widthDriftPx,
    leftDriftPx: drift.leftDriftPx,
    maxHorizontalDriftPx,
    tabularNums,
    teleportation,
    startEqualsEnd,
    midEqualsStart,
    midEqualsEnd,
    ...(midframeArtifact !== undefined ? { midframeArtifact } : {}),
    midframeCaptured,
    details,
  };
  return result;
}

/**
 * Emulates prefers-reduced-motion: reduce (temporarily, restoring the previous value) and checks
 * computed transition-duration / animation-duration plus running animation durations.
 */
export async function checkReducedMotionProbe(
  page: Page,
  options: ReducedMotionOptions = {},
): Promise<ReducedMotionResult> {
  const maxDurationMs = options.maxDurationMs ?? DEFAULT_REDUCED_MOTION_MAX_DURATION_MS;
  let previousReduce = false;
  try {
    previousReduce = await page.evaluate(
      () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches,
    );
  } catch {
    previousReduce = false;
  }
  let emulated = false;
  try {
    await page.emulateMedia({ reducedMotion: "reduce" });
    emulated = true;
  } catch {
    emulated = false;
  }
  try {
    let handle: ElementHandle<Element> | null = null;
    if (options.target) {
      const locator = await resolveLocator(page, options.target);
      handle = (await locator.elementHandle()) as ElementHandle<Element> | null;
      if (!handle) throw new Error(`checkReducedMotion target not found: ${JSON.stringify(options.target)}`);
    }
    const analysis = await page.evaluate(
      (arg: { handle: Element | null; maxDurationMs: number }) => {
        const root = arg.handle ?? document.body ?? document.documentElement;
        if (!root) {
          return {
            violations: [] as ReducedMotionViolation[],
            elementsChecked: 0,
            animations: [] as MotionAnimationInfo[],
            longestDurationMs: 0,
            reducedMotionActive: false,
          };
        }
        const round = (value: number): number => Math.round(value * 100) / 100;
        const parseDurations = (value: string): number[] =>
          value
            .split(",")
            .map((part) => part.trim())
            .map((part) => {
              if (part.endsWith("ms")) return Number.parseFloat(part);
              if (part.endsWith("s")) return Number.parseFloat(part) * 1000;
              return 0;
            })
            .filter((duration) => Number.isFinite(duration) && duration >= 0);
        const elements: Element[] = [root, ...Array.from(root.querySelectorAll("*"))].slice(0, 2000);
        const violations: ReducedMotionViolation[] = [];
        let longest = 0;
        const inspect = (element: Element, pseudo?: string): void => {
          const style = getComputedStyle(element, pseudo ?? null);
          const className = typeof element.className === "string" ? element.className : "";
          const describe = {
            tag: element.tagName.toLowerCase(),
            ...(element.id ? { id: element.id } : {}),
            classes: className.split(/\s+/).filter(Boolean).slice(0, 5),
            ...(element.getAttribute("data-testid") ? { testId: element.getAttribute("data-testid")! } : {}),
            ...(pseudo ? { pseudo } : {}),
          };
          for (const [cssName, propName] of [
            ["transitionDuration", "transition-duration"],
            ["animationDuration", "animation-duration"],
          ] as const) {
            const raw = style[cssName] ?? "";
            const durations = parseDurations(raw);
            const longestForProp = durations.length > 0 ? Math.max(...durations) : 0;
            if (longestForProp > longest) longest = longestForProp;
            if (longestForProp > arg.maxDurationMs) {
              violations.push({
                ...describe,
                property: propName,
                durationMs: round(longestForProp),
                value: raw,
              });
            }
          }
        };
        for (const element of elements) {
          inspect(element);
          inspect(element, "::before");
          inspect(element, "::after");
        }
        let animations: MotionAnimationInfo[] = [];
        try {
          const list = typeof document.getAnimations === "function" ? document.getAnimations() : [];
          animations = list.map((animation) => {
            const timing = animation.effect?.getComputedTiming();
            const duration = timing && typeof timing.duration === "number" ? timing.duration : 0;
            const end = timing && typeof timing.endTime === "number" ? timing.endTime : duration;
            const named = animation as Animation & { animationName?: string; transitionProperty?: string };
            const current = typeof animation.currentTime === "number" ? animation.currentTime : undefined;
            return {
              name: named.animationName ?? named.transitionProperty ?? (animation.id || "animation"),
              playState: animation.playState,
              durationMs: Math.round(duration),
              endTimeMs: Number.isFinite(end) ? Math.round(end) : 999_999_999,
              ...(current !== undefined ? { currentTimeMs: Math.round(current) } : {}),
            };
          });
        } catch {
          animations = [];
        }
        for (const animation of animations) {
          if (animation.durationMs > longest) longest = animation.durationMs;
          if (animation.durationMs > arg.maxDurationMs) {
            violations.push({
              tag: "animation",
              classes: [],
              property: "animation",
              durationMs: animation.durationMs,
              name: animation.name,
              playState: animation.playState,
            });
          }
        }
        violations.sort((a, b) => b.durationMs - a.durationMs);
        return {
          violations: violations.slice(0, 20),
          elementsChecked: elements.length,
          animations,
          longestDurationMs: round(longest),
          reducedMotionActive:
            typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)").matches : true,
        };
      },
      { handle, maxDurationMs },
    );

    const passed = analysis.violations.length === 0;
    const violations: ReducedMotionViolation[] = analysis.violations;
    const message = passed
      ? `Reduced-motion OK: longest duration ${analysis.longestDurationMs}ms <= ${maxDurationMs}ms`
      : `Reduced-motion failed: ${violations.length} duration(s) exceed maxDurationMs=${maxDurationMs}ms: ` +
        violations
          .slice(0, 3)
          .map((violation) => {
            const target =
              violation.tag === "animation"
                ? `animation ${violation.name ?? "unknown"}`
                : `<${violation.tag}${violation.classes.length > 0 ? `.${violation.classes.join(".")}` : ""}${violation.testId ? `[data-testid="${violation.testId}"]` : ""}${violation.pseudo ? violation.pseudo : ""}>`;
            return `${target} ${violation.property}=${violation.durationMs}ms`;
          })
          .join("; ");
    const details: Record<string, unknown> = {
      maxDurationMs,
      longestDurationMs: analysis.longestDurationMs,
      violations,
      animations: analysis.animations,
      elementsChecked: analysis.elementsChecked,
      reducedMotionActive: analysis.reducedMotionActive,
      reducedMotionEmulated: emulated,
    };
    return {
      passed,
      ...(message !== undefined ? { message } : {}),
      maxDurationMs,
      longestDurationMs: analysis.longestDurationMs,
      violations,
      animations: analysis.animations,
      elementsChecked: analysis.elementsChecked,
      reducedMotionActive: analysis.reducedMotionActive,
      reducedMotionEmulated: emulated,
      details,
    };
  } finally {
    if (emulated) {
      try {
        await page.emulateMedia({ reducedMotion: previousReduce ? "reduce" : "no-preference" });
      } catch {
        // Page may be closing; emulation will be discarded with the context.
      }
    }
  }
}

function motionConfig(meta: Record<string, unknown>): MotionProbeConfig {
  const raw = meta.probeMotion;
  return typeof raw === "object" && raw !== null ? (raw as MotionProbeConfig) : {};
}

function safeName(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 80) || "step";
}

const MOTION_COMMAND: QaCommand = async (context: QaHookContext) => {
  const step = context.step;
  if (!step || step.action !== "checkMotion") return {};
  const page = context.meta.page as Page | undefined;
  if (!page || page.isClosed()) throw new Error("checkMotion probe: page is not available");
  const meta = context.meta;
  const config = motionConfig(meta);
  const stepExtra = step as {
    trigger?: MotionTrigger;
    triggerTarget?: TargetLocator;
    property?: string;
    sampleAtRatio?: number;
    durationMs?: number;
    maxFrameMs?: number;
    maxHorizontalDriftPx?: number;
    captureMidframe?: boolean;
  };
  const visualConfig = meta.probeVisual as { maskTargets?: (string | TargetLocator)[] } | undefined;
  const maskTargets = config.maskTargets ?? visualConfig?.maskTargets;
  const artifacts = meta.artifacts as ArtifactStore | undefined;
  const artifactPrefix = typeof meta.artifactPrefix === "string" ? meta.artifactPrefix : context.runId;
  const stepIndex = context.stepIndex ?? 0;
  const targetTestId =
    step.target && "testId" in step.target && typeof step.target.testId === "string" ? safeName(step.target.testId) : undefined;
  const midframeName = `motion-${targetTestId ?? `step-${stepIndex + 1}`}-mid.png`;

  const options: MotionCheckOptions = {
    ...(step.target !== undefined ? { target: step.target } : {}),
    ...((stepExtra.trigger ?? config.trigger) !== undefined ? { trigger: stepExtra.trigger ?? config.trigger } : {}),
    ...((stepExtra.triggerTarget ?? config.triggerTarget) !== undefined
      ? { triggerTarget: stepExtra.triggerTarget ?? config.triggerTarget }
      : {}),
    ...((stepExtra.property ?? config.property) !== undefined ? { property: stepExtra.property ?? config.property } : {}),
    ...((stepExtra.sampleAtRatio ?? config.sampleAtRatio) !== undefined
      ? { sampleAtRatio: stepExtra.sampleAtRatio ?? config.sampleAtRatio }
      : {}),
    ...((stepExtra.durationMs ?? config.durationMs) !== undefined
      ? { durationMs: stepExtra.durationMs ?? config.durationMs }
      : {}),
    ...((stepExtra.maxFrameMs ?? config.maxFrameMs) !== undefined
      ? { maxFrameMs: stepExtra.maxFrameMs ?? config.maxFrameMs }
      : {}),
    ...((stepExtra.maxHorizontalDriftPx ?? config.maxHorizontalDriftPx) !== undefined
      ? { maxHorizontalDriftPx: stepExtra.maxHorizontalDriftPx ?? config.maxHorizontalDriftPx }
      : {}),
    captureMidframe: stepExtra.captureMidframe ?? config.captureMidframe ?? false,
    ...(config.maxWaitMs !== undefined ? { maxWaitMs: config.maxWaitMs } : {}),
    ...(config.startTimeoutMs !== undefined ? { startTimeoutMs: config.startTimeoutMs } : {}),
    ...(maskTargets !== undefined ? { maskTargets } : {}),
    onMidframe: async (image) => {
      if (!artifacts) return undefined;
      const key = artifacts.getRelativeKey(artifactPrefix, "motion", midframeName);
      await artifacts.save(key, image);
      return key;
    },
  };

  const result = await checkMotionProbe(page, options);
  meta[PROBE_MOTION_STATE_KEY] = result;
  meta.lastMotionResult = result;
  if (!result.passed) throw new Error(result.message ?? "checkMotion failed");
  return {
    ...(result.message !== undefined ? { message: result.message } : {}),
    ...(result.midframeArtifact !== undefined ? { artifact: result.midframeArtifact } : {}),
    details: result as unknown as Readonly<Record<string, unknown>>,
  };
};

const REDUCED_MOTION_COMMAND: QaCommand = async (context: QaHookContext) => {
  const step = context.step;
  if (!step || step.action !== "checkReducedMotion") return {};
  const page = context.meta.page as Page | undefined;
  if (!page || page.isClosed()) throw new Error("checkReducedMotion probe: page is not available");
  const config = motionConfig(context.meta);
  const maxDurationMs = step.maxDurationMs ?? config.reducedMotionMaxDurationMs ?? DEFAULT_REDUCED_MOTION_MAX_DURATION_MS;
  const result = await checkReducedMotionProbe(page, {
    ...(step.target !== undefined ? { target: step.target } : {}),
    maxDurationMs,
  });
  context.meta[PROBE_MOTION_STATE_KEY] = result;
  context.meta.lastReducedMotionResult = result;
  if (!result.passed) throw new Error(result.message ?? "checkReducedMotion failed");
  return {
    ...(result.message !== undefined ? { message: result.message } : {}),
    details: result as unknown as Readonly<Record<string, unknown>>,
  };
};

/**
 * Probe plugin: owns checkMotion and checkReducedMotion.
 */
export const probeMotionPlugin: QaPlugin = {
  id: PROBE_MOTION_ID,
  name: "Motion probe (sampling, animations, frames, long tasks, reduced motion)",
  version: "0.1.0",
  kind: "probe",
  defaultEnabled: true,
  hooks: {},
  commands: {
    checkMotion: MOTION_COMMAND,
    checkReducedMotion: REDUCED_MOTION_COMMAND,
  },
};
