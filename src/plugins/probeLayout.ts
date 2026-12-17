import type { Page } from "@playwright/test";
import {
  DEFAULT_LAYOUT_CHECKS,
  type LayoutCheck,
  type TargetLocator,
  type TestPlan,
} from "../contracts/schema.js";
import type { QaHookContext, QaPlugin } from "../core/pluginRegistry.js";
import type { DriverCheckResult } from "../drivers/types.js";
import { resolveLocator } from "../engine/locatorResolver.js";
import type { BlockedExternalRequest } from "./networkGuard.js";

export const PROBE_LAYOUT_ID = "probe-layout";
export const PROBE_LAYOUT_STATE_KEY = "__qaProbeLayout";
export const DEFAULT_MAX_LOADING_MS = 5000;
export const MIN_TOUCH_TARGET_PX = 36;

export interface LayoutCulprit {
  readonly tag: string;
  readonly id?: string;
  readonly classes: readonly string[];
  readonly testId?: string;
  readonly rect: { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number; readonly width: number; readonly height: number };
  readonly right: number;
  readonly overflowPx: number;
  readonly scrollWidth: number;
  readonly clientWidth: number;
  readonly text?: string;
}

export interface LayoutViolation {
  readonly check: string;
  readonly message: string;
  readonly [key: string]: unknown;
}

export interface LayoutWarning {
  readonly check: "small-touch-target";
  readonly severity: "warn";
  readonly message: string;
  readonly tag: string;
  readonly width: number;
  readonly height: number;
  readonly minPx: number;
  readonly classes: readonly string[];
  readonly testId?: string;
  readonly text?: string;
}

export interface LayoutProbeOptions {
  readonly checks?: readonly LayoutCheck[];
  readonly target?: TargetLocator;
  readonly maxLoadingMs?: number;
  readonly minTouchTargetPx?: number;
  readonly includeInternal?: boolean;
  readonly rootSelector?: string;
  readonly trigger?: "goto" | "checkLayout" | "screenshot" | "final";
}

interface LayoutProbeState {
  readonly meta: Record<string, unknown>;
  plan?: TestPlan;
  page?: Page;
  installed: boolean;
  lastResult?: DriverCheckResult;
}

function getState(meta: Record<string, unknown>): LayoutProbeState | undefined {
  const value = meta[PROBE_LAYOUT_STATE_KEY];
  if (typeof value === "object" && value !== null && "installed" in (value as Record<string, unknown>)) {
    return value as LayoutProbeState;
  }
  return undefined;
}

function ensureState(meta: Record<string, unknown>, plan?: TestPlan): LayoutProbeState {
  const existing = getState(meta);
  if (existing) {
    if (plan && !existing.plan) existing.plan = plan;
    return existing;
  }
  const state: LayoutProbeState = { meta, installed: false };
  if (plan) state.plan = plan;
  meta[PROBE_LAYOUT_STATE_KEY] = state;
  return state;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function describeElement(el: { tag: string; id?: string; classes?: readonly string[]; testId?: string }, rectRight?: number): string {
  let out = el.tag;
  if (el.id) out += `#${el.id}`;
  if (el.classes && el.classes.length > 0) out += `.${el.classes.slice(0, 4).join(".")}`;
  if (el.testId) out += `[data-testid="${el.testId}"]`;
  if (rectRight !== undefined) out += ` rect.right=${rectRight}`;
  return `<${out}>`;
}

function blockedResourceMatcher(meta: Record<string, unknown>): (url: string) => boolean {
  const raw = meta.blockedExternal;
  const entries = Array.isArray(raw) ? (raw as BlockedExternalRequest[]) : [];
  const urls = new Set<string>();
  const origins = new Set<string>();
  for (const entry of entries) {
    if (!entry || typeof entry.url !== "string") continue;
    urls.add(entry.url);
    try {
      origins.add(new URL(entry.url).origin);
    } catch {
      // Exact URL match only.
    }
  }
  return (url: string) => {
    if (urls.has(url)) return true;
    try {
      return origins.has(new URL(url).origin);
    } catch {
      return false;
    }
  };
}

async function installLoaderTracker(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as { __qaProbeLayout?: unknown };
    if (w.__qaProbeLayout) return;
    const selector = '[aria-busy="true"], [data-loading]';
    const isLoader = (el: Element): boolean => {
      if (el.getAttribute("aria-busy") === "true") return true;
      if (!el.hasAttribute("data-loading")) return false;
      const value = (el.getAttribute("data-loading") ?? "").trim().toLowerCase();
      return value !== "false" && value !== "0";
    };
    const since = new WeakMap<Element, number>();
    const track = (el: Element): void => {
      if (isLoader(el) && !since.has(el)) since.set(el, performance.now());
    };
    const untrack = (el: Element): void => {
      if (!isLoader(el)) since.delete(el);
    };
    const scanNode = (node: Node): void => {
      if (!(node instanceof Element)) return;
      if (isLoader(node)) track(node);
      else since.delete(node);
      node.querySelectorAll(selector).forEach((child) => track(child));
    };
    const scanTree = (root: Node): void => {
      scanNode(root);
      if (root instanceof Element) root.querySelectorAll(selector).forEach((child) => track(child));
    };
    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (mutation.type === "attributes") {
          if (mutation.target instanceof Element) {
            if (isLoader(mutation.target)) track(mutation.target);
            else since.delete(mutation.target);
          }
          continue;
        }
        mutation.addedNodes.forEach((node) => scanTree(node));
        mutation.removedNodes.forEach((node) => {
          if (node instanceof Element) since.delete(node);
        });
        if (mutation.target instanceof Element) {
          if (isLoader(mutation.target)) track(mutation.target);
          else since.delete(mutation.target);
        }
      }
    });
    observer.observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["aria-busy", "data-loading"] });
    document.addEventListener("DOMContentLoaded", () => scanTree(document));
    scanTree(document);

    const describe = (el: Element) => {
      const className = typeof el.className === "string" ? el.className : "";
      const testId = el.getAttribute("data-testid") ?? el.getAttribute("data-test") ?? el.getAttribute("data-qa") ?? undefined;
      return {
        tag: el.tagName.toLowerCase(),
        ...(el.id ? { id: el.id } : {}),
        classes: className.split(/\s+/).filter(Boolean).slice(0, 6),
        ...(testId ? { testId } : {}),
        text: (el.getAttribute("aria-label") ?? el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 60),
      };
    };
    w.__qaProbeLayout = {
      getStuckLoaders(maxMs: number) {
        const now = performance.now();
        const out: Array<Record<string, unknown>> = [];
        document.querySelectorAll(selector).forEach((el) => {
          if (!isLoader(el)) return;
          const start = since.get(el);
          if (start === undefined) {
            since.set(el, now);
            return;
          }
          const durationMs = now - start;
          if (durationMs > maxMs) out.push({ durationMs: Math.round(durationMs), ...describe(el) });
        });
        return out;
      },
    };
  });
}

/**
 * Runs the layout probe suite: horizontal scroll + concrete culprit, empty rootSelector,
 * stuck loaders (aria-busy/data-loading > maxLoadingMs), broken images (errors), plus
 * small touch targets on touch devices (< 36px as WARN, never failing the test).
 */
export async function runLayoutProbe(
  meta: Record<string, unknown>,
  options: LayoutProbeOptions = {},
): Promise<DriverCheckResult> {
  const state = ensureState(meta);
  const page = (state.page ?? meta.page) as Page | undefined;
  if (!page || page.isClosed()) {
    return { passed: false, message: "Layout probe: page is not available" };
  }
  state.page = page;
  const plan = state.plan;
  const checks = options.checks ?? DEFAULT_LAYOUT_CHECKS;
  const trigger = options.trigger ?? "checkLayout";
  const includeInternal = options.includeInternal ?? true;
  const minTouchTargetPx = options.minTouchTargetPx ?? MIN_TOUCH_TARGET_PX;
  const configuredMaxLoading = (meta.probeLayout as { maxLoadingMs?: unknown } | undefined)?.maxLoadingMs;
  const maxLoadingMs =
    options.maxLoadingMs ?? (typeof configuredMaxLoading === "number" ? configuredMaxLoading : DEFAULT_MAX_LOADING_MS);
  const violations: LayoutViolation[] = [];
  const warnings: LayoutWarning[] = [];
  const viewport = page.viewportSize() ?? { width: 0, height: 0 };
  let overflowInfo: Record<string, unknown> | undefined;

  if (checks.includes("no-horizontal-overflow")) {
    const overflow = await page.evaluate(() => {
      const innerWidth = window.innerWidth;
      const doc = document.documentElement;
      const body = document.body;
      const scrollWidth = Math.max(doc ? doc.scrollWidth : 0, body ? body.scrollWidth : 0);
      const round = (value: number): number => Math.round(value * 10) / 10;
      const culprits: Array<{
        tag: string;
        id?: string;
        classes: string[];
        testId?: string;
        rect: { left: number; top: number; right: number; bottom: number; width: number; height: number };
        right: number;
        overflowPx: number;
        scrollWidth: number;
        clientWidth: number;
        text?: string;
      }> = [];
      if (scrollWidth > innerWidth + 1) {
        const all = Array.from(document.querySelectorAll("body *"));
        const limit = Math.min(all.length, 4000);
        for (let index = 0; index < limit; index += 1) {
          const el = all[index]!;
          const style = getComputedStyle(el);
          if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") continue;
          const rect = el.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) continue;
          if (rect.right <= innerWidth + 1 && rect.left >= -1) continue;
          let clipped = false;
          let parent = el.parentElement;
          while (parent && parent !== document.body && parent !== document.documentElement) {
            const parentStyle = getComputedStyle(parent);
            if (
              parentStyle.overflowX === "hidden" ||
              parentStyle.overflowX === "clip" ||
              parentStyle.overflowX === "auto" ||
              parentStyle.overflowX === "scroll"
            ) {
              clipped = true;
              break;
            }
            parent = parent.parentElement;
          }
          if (clipped) continue;
          const className = typeof el.className === "string" ? el.className : "";
          const testId =
            el.getAttribute("data-testid") ?? el.getAttribute("data-test") ?? el.getAttribute("data-qa") ?? undefined;
          const text = (el.getAttribute("aria-label") ?? el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 60);
          culprits.push({
            tag: el.tagName.toLowerCase(),
            ...(el.id ? { id: el.id } : {}),
            classes: className.split(/\s+/).filter(Boolean).slice(0, 6),
            ...(testId ? { testId } : {}),
            rect: {
              left: round(rect.left),
              top: round(rect.top),
              right: round(rect.right),
              bottom: round(rect.bottom),
              width: round(rect.width),
              height: round(rect.height),
            },
            right: round(rect.right),
            overflowPx: round(Math.max(rect.right - innerWidth, -rect.left, 0)),
            scrollWidth: el.scrollWidth,
            clientWidth: el.clientWidth,
            ...(text ? { text } : {}),
          });
        }
        culprits.sort((a, b) => b.overflowPx - a.overflowPx || b.right - a.right);
      }
      return {
        innerWidth,
        scrollWidth,
        clientWidth: doc ? doc.clientWidth : innerWidth,
        overflow: scrollWidth > innerWidth + 1,
        culprits: culprits.slice(0, 5),
      };
    });
    overflowInfo = overflow;
    if (overflow.overflow) {
      const primary = overflow.culprits[0];
      const culpritText = primary ? describeElement(primary, primary.right) : "unknown element (no visible DOM culprit)";
      const message = `Horizontal overflow: scrollWidth ${overflow.scrollWidth} > innerWidth ${overflow.innerWidth} + 1; culprit: ${culpritText}`;
      violations.push({
        check: "no-horizontal-overflow",
        message,
        scrollWidth: overflow.scrollWidth,
        innerWidth: overflow.innerWidth,
        ...(primary ? { culprit: primary } : {}),
        culprits: overflow.culprits,
      });
    }
  }

  if (checks.includes("within-viewport")) {
    if (options.target) {
      const locator = await resolveLocator(page, options.target);
      const box = await locator.boundingBox();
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
        return {
          scrollWidth: root.scrollWidth,
          innerWidth: window.innerWidth,
          clientWidth: root.clientWidth,
        };
      });
      if (pageOverflow.scrollWidth > pageOverflow.innerWidth + 1) {
        violations.push({
          check: "within-viewport",
          message: `Page width ${pageOverflow.scrollWidth}px exceeds viewport width ${pageOverflow.innerWidth}px`,
          ...pageOverflow,
          viewport,
        });
      }
    }
  }

  let rootSelector: string | undefined =
    options.rootSelector ??
    plan?.target.rootSelector ??
    (typeof meta.rootSelector === "string" ? meta.rootSelector : undefined);

  if (includeInternal) {
    if (rootSelector && rootSelector.trim()) {
      const rootInfo = await page.evaluate((selector) => {
        let el: Element | null;
        try {
          el = document.querySelector(selector);
        } catch {
          return { status: "invalid" as const, selector };
        }
        if (!el) return { status: "missing" as const, selector };
        const text = (el.textContent ?? "").trim();
        const rect = el.getBoundingClientRect();
        return {
          status: "found" as const,
          selector,
          children: el.children.length,
          textLength: text.length,
          rect: {
            width: Math.round(rect.width * 10) / 10,
            height: Math.round(rect.height * 10) / 10,
          },
          empty: el.children.length === 0 && text.length === 0,
        };
      }, rootSelector);
      if (rootInfo.status !== "found") {
        violations.push({
          check: "root-selector-empty",
          message: `rootSelector "${rootSelector}" is ${rootInfo.status} in the DOM`,
          selector: rootSelector,
          status: rootInfo.status,
        });
      } else if (rootInfo.empty) {
        violations.push({
          check: "root-selector-empty",
          message: `rootSelector "${rootSelector}" is empty (no child elements or text; rect ${rootInfo.rect.width}x${rootInfo.rect.height})`,
          selector: rootSelector,
          children: rootInfo.children,
          textLength: rootInfo.textLength,
          rect: rootInfo.rect,
        });
      }
    } else {
      rootSelector = undefined;
    }

    const stuck = (await page.evaluate((maxMs) => {
      const w = window as unknown as {
        __qaProbeLayout?: { getStuckLoaders?: (ms: number) => Array<Record<string, unknown>> };
      };
      if (w.__qaProbeLayout && typeof w.__qaProbeLayout.getStuckLoaders === "function") {
        return w.__qaProbeLayout.getStuckLoaders(maxMs);
      }
      const selector = '[aria-busy="true"], [data-loading]';
      const now = performance.now();
      const out: Array<Record<string, unknown>> = [];
      if (now <= maxMs) return out;
      document.querySelectorAll(selector).forEach((el) => {
        const raw = (el.getAttribute("data-loading") ?? "").trim().toLowerCase();
        if (el.getAttribute("aria-busy") !== "true" && (raw === "false" || raw === "0")) return;
        const className = typeof el.className === "string" ? el.className : "";
        const testId = el.getAttribute("data-testid") ?? undefined;
        out.push({
          durationMs: Math.round(now),
          tag: el.tagName.toLowerCase(),
          ...(el.id ? { id: el.id } : {}),
          classes: className.split(/\s+/).filter(Boolean).slice(0, 6),
          ...(testId ? { testId } : {}),
        });
      });
      return out;
    }, maxLoadingMs)) as Array<Record<string, unknown>>;
    for (const loader of stuck) {
      const tag = typeof loader.tag === "string" ? loader.tag : "element";
      const classes = Array.isArray(loader.classes) ? (loader.classes as string[]) : [];
      const testId = typeof loader.testId === "string" ? loader.testId : undefined;
      const id = typeof loader.id === "string" ? loader.id : undefined;
      const durationMs = typeof loader.durationMs === "number" ? loader.durationMs : 0;
      violations.push({
        check: "stuck-loader",
        message: `Loader ${describeElement({ tag, ...(id ? { id } : {}), classes, ...(testId ? { testId } : {}) })} stuck for ${durationMs}ms (> maxLoadingMs=${maxLoadingMs})`,
        loader,
        maxLoadingMs,
      });
    }

    const brokenImages = await page.evaluate(() =>
      Array.from(document.images)
        .filter((image) => image.complete && image.naturalWidth === 0)
        .map((image) => ({ src: image.currentSrc || image.src, alt: image.alt || undefined })),
    );
    const isBlocked = blockedResourceMatcher(meta);
    const seenBroken = new Set<string>();
    for (const image of brokenImages) {
      if (!image.src || isBlocked(image.src) || seenBroken.has(image.src)) continue;
      seenBroken.add(image.src);
      violations.push({
        check: "broken-image",
        message: `Broken image (complete && naturalWidth === 0): ${image.src}`,
        src: image.src,
        ...(image.alt ? { alt: image.alt } : {}),
      });
    }
  }

  if (checks.includes("tap-target-size")) {
    let hasTouch = meta.hasTouch === true || meta.isMobile === true;
    if (!hasTouch) {
      try {
        hasTouch = await page.evaluate(
          () =>
            (typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches) ||
            (navigator.maxTouchPoints ?? 0) > 0,
        );
      } catch {
        hasTouch = false;
      }
    }
    if (hasTouch) {
      const smallTargets = await page.evaluate((minimum) => {
        const selector =
          'a[href],button,input,select,textarea,[role="button"],[role="link"],[tabindex]:not([tabindex="-1"])';
        const elements = Array.from(document.querySelectorAll<HTMLElement>(selector));
        const found: Array<{
          tag: string;
          classes: string[];
          testId?: string;
          width: number;
          height: number;
          text: string;
        }> = [];
        for (const element of elements) {
          if (found.length >= 30) break;
          const style = getComputedStyle(element);
          if (style.display === "none" || style.visibility === "hidden") continue;
          const rect = element.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) continue;
          if (rect.width < minimum || rect.height < minimum) {
            const className = typeof element.className === "string" ? element.className : "";
            const testId =
              element.getAttribute("data-testid") ?? element.getAttribute("data-test") ?? element.getAttribute("data-qa") ?? undefined;
            found.push({
              tag: element.tagName.toLowerCase(),
              classes: className.split(/\s+/).filter(Boolean).slice(0, 4),
              ...(testId ? { testId } : {}),
              width: Math.round(rect.width * 10) / 10,
              height: Math.round(rect.height * 10) / 10,
              text: (element.getAttribute("aria-label") ?? element.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 40),
            });
          }
        }
        return found;
      }, minTouchTargetPx);
      for (const small of smallTargets) {
        warnings.push({
          check: "small-touch-target",
          severity: "warn",
          message: `Small touch target ${describeElement(small)} is ${small.width}x${small.height}px (< ${minTouchTargetPx}px)`,
          tag: small.tag,
          width: small.width,
          height: small.height,
          minPx: minTouchTargetPx,
          classes: small.classes,
          ...(small.testId ? { testId: small.testId } : {}),
          ...(small.text ? { text: small.text } : {}),
        });
      }
    }
  }

  const passed = violations.length === 0;
  const message =
    violations.length > 0
      ? violations.map((violation) => violation.message).join("; ")
      : warnings.length > 0
        ? `WARN: ${warnings.length} small touch target(s) < ${minTouchTargetPx}px (non-fatal)`
        : undefined;
  const result: DriverCheckResult = {
    passed,
    ...(message !== undefined ? { message } : {}),
    details: {
      trigger,
      checks: [...checks],
      violations,
      warnings,
      viewport,
      rootSelector: rootSelector ?? null,
      maxLoadingMs,
      ...(overflowInfo ? { overflow: overflowInfo } : {}),
    },
  };
  state.lastResult = result;
  return result;
}

const PROBE_LAYOUT_COMMAND: NonNullable<QaPlugin["commands"]> = {
  checkLayout: async (context) => {
    const step = context.step;
    if (!step || step.action !== "checkLayout") return;
    const stepExtra = step as { maxLoadingMs?: number };
    const result = await runLayoutProbe(context.meta, {
      trigger: "checkLayout",
      ...(step.checks !== undefined ? { checks: step.checks } : {}),
      ...(step.target !== undefined ? { target: step.target } : {}),
      ...(typeof stepExtra.maxLoadingMs === "number" ? { maxLoadingMs: stepExtra.maxLoadingMs } : {}),
    });
    if (!result.passed) throw new Error(result.message ?? "Layout check failed");
    return {
      ...(result.message !== undefined ? { message: result.message } : {}),
      ...(result.details !== undefined ? { details: result.details } : {}),
    };
  },
};

async function installOnContext(context: QaHookContext): Promise<void> {
  const page = context.meta.page as Page | undefined;
  if (!page) return;
  const state = ensureState(context.meta, context.plan);
  state.page = page;
  if (!state.plan && context.plan) state.plan = context.plan;
  if (context.meta.probeLayoutInstalled === true) return;
  await installLoaderTracker(page);
  context.meta.probeLayoutInstalled = true;
}

async function runAfterGoto(context: QaHookContext): Promise<void> {
  if (context.step?.action !== "goto") return;
  const page = context.meta.page as Page | undefined;
  if (!page || page.isClosed()) return;
  try {
    await page.waitForLoadState("load", { timeout: 3000 });
  } catch {
    // Timeout is fine; check the state we have.
  }
  try {
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        }),
    );
  } catch {
    // Page may be navigating or closing; probe still evaluates what is available.
  }
  const result = await runLayoutProbe(context.meta, { trigger: "goto" });
  if (!result.passed) throw new Error(result.message ?? "Layout check after goto failed");
}

/**
 * Probe plugin: owns checkLayout, auto-runs after goto, before screenshots (called by
 * probe-visual when active) and can be re-run by the runner final overflow check.
 */
export const probeLayoutPlugin: QaPlugin = {
  id: PROBE_LAYOUT_ID,
  name: "Layout probe (overflow, root, loaders, images, touch targets)",
  version: "0.1.0",
  kind: "probe",
  defaultEnabled: true,
  hooks: {
    onContextCreate: installOnContext,
    onAfterStep: runAfterGoto,
  },
  commands: PROBE_LAYOUT_COMMAND,
};
