import { setTimeout as delay } from "node:timers/promises";
import type { Page } from "@playwright/test";
import type { Step, TestPlan } from "../contracts/schema.js";
import type { QaHookContext, QaPlugin } from "../core/pluginRegistry.js";
import type { BlockedExternalRequest } from "./networkGuard.js";

export const PROBE_CONSOLE_NET_ID = "probe-console-net";
export const PROBE_CONSOLE_NET_STATE_KEY = "__qaProbeConsoleNet";
const MAX_EVENTS = 1000;

export type ConsoleNetEventKind = "pageerror" | "unhandledrejection" | "console-error" | "http-error";

export interface ConsoleNetEvent {
  readonly kind: ConsoleNetEventKind;
  readonly text: string;
  readonly url?: string;
  readonly status?: number;
  readonly method?: string;
  readonly timestamp: number;
  readonly pageUrl?: string;
  readonly stepIndex?: number;
  readonly stepAction?: string;
  readonly stepLabel?: string;
}

export interface ConsoleNetEventDecision extends ConsoleNetEvent {
  readonly resolved: boolean;
  readonly reason?: string;
}

export interface StepBinding {
  readonly index: number;
  readonly action: string;
  readonly label: string;
}

export interface ConsoleNetState {
  readonly meta: Record<string, unknown>;
  plan?: TestPlan | undefined;
  page?: Page | undefined;
  readonly events: ConsoleNetEvent[];
  currentStep?: StepBinding | undefined;
  lastStep?: StepBinding | undefined;
  installed: boolean;
}

interface RawUnhandled {
  readonly message?: unknown;
  readonly time?: unknown;
}

function stepDetail(step: Step): string {
  switch (step.action) {
    case "goto":
      return ` ${step.url}`;
    case "screenshot":
      return ` ${step.name}`;
    case "tap":
    case "fill":
    case "select":
    case "scrollTo":
    case "waitFor":
    case "assertVisible":
    case "assertHidden":
    case "assertText":
      return "";
    default:
      return "";
  }
}

export function formatStepBinding(step: Step, index: number): string {
  return `${index + 1}. ${step.action}${stepDetail(step)}`;
}

function bindingFromHook(context: QaHookContext): StepBinding | undefined {
  if (!context.step || context.stepIndex === undefined) return undefined;
  return { index: context.stepIndex, action: context.step.action, label: formatStepBinding(context.step, context.stepIndex) };
}

function getState(meta: Record<string, unknown>): ConsoleNetState | undefined {
  const value = meta[PROBE_CONSOLE_NET_STATE_KEY];
  if (typeof value === "object" && value !== null && Array.isArray((value as ConsoleNetState).events)) {
    return value as ConsoleNetState;
  }
  return undefined;
}

function ensureState(meta: Record<string, unknown>, plan?: TestPlan): ConsoleNetState {
  const existing = getState(meta);
  if (existing) {
    if (plan && !existing.plan) existing.plan = plan;
    return existing;
  }
  const state: ConsoleNetState = { meta, events: [], installed: false };
  if (plan) state.plan = plan;
  meta[PROBE_CONSOLE_NET_STATE_KEY] = state;
  return state;
}

function currentBinding(state: ConsoleNetState): StepBinding | undefined {
  return state.currentStep ?? state.lastStep;
}

function recordEvent(state: ConsoleNetState, event: Omit<ConsoleNetEvent, "stepIndex" | "stepAction" | "stepLabel">): void {
  const binding = currentBinding(state);
  const full: ConsoleNetEvent = {
    ...event,
    ...(binding
      ? { stepIndex: binding.index, stepAction: binding.action, stepLabel: binding.label }
      : {}),
  };
  state.events.push(full);
  if (state.events.length > MAX_EVENTS) state.events.splice(0, state.events.length - MAX_EVENTS);
}

function safePageUrl(page: Page): string | undefined {
  try {
    const url = page.url();
    return url && url !== "about:blank" ? url : undefined;
  } catch {
    return undefined;
  }
}

function blockedMatcher(meta: Record<string, unknown>): (url?: string, text?: string) => boolean {
  const raw = meta.blockedExternal;
  const entries = Array.isArray(raw) ? (raw as BlockedExternalRequest[]) : [];
  const urls = new Set<string>();
  const origins = new Set<string>();
  const hosts = new Set<string>();
  for (const entry of entries) {
    if (!entry || typeof entry.url !== "string") continue;
    urls.add(entry.url);
    try {
      const parsed = new URL(entry.url);
      origins.add(parsed.origin);
      hosts.add(parsed.host.toLowerCase());
      hosts.add(parsed.hostname.toLowerCase());
    } catch {
      // Keep exact URL matching only.
    }
  }
  const matchesUrl = (candidate: string): boolean => {
    if (urls.has(candidate)) return true;
    try {
      const parsed = new URL(candidate);
      return origins.has(parsed.origin) || hosts.has(parsed.host.toLowerCase()) || hosts.has(parsed.hostname.toLowerCase());
    } catch {
      return false;
    }
  };
  return (url, text) => {
    if (url && matchesUrl(url)) return true;
    if (!text) return false;
    for (const blockedUrl of urls) {
      if (text.includes(blockedUrl)) return true;
    }
    const embedded = text.match(/https?:\/\/[^\s"'<>)]+/g) ?? [];
    for (const candidate of embedded) {
      const trimmed = candidate.replace(/[.,;:]+$/, "");
      if (matchesUrl(trimmed)) return true;
    }
    return false;
  };
}

function compilePatterns(plan: TestPlan | undefined): RegExp[] {
  const result: RegExp[] = [];
  for (const raw of plan?.ignoreConsolePatterns ?? []) {
    try {
      result.push(new RegExp(raw));
    } catch {
      // Schema validates patterns; ignore malformed patterns from non-validated fixtures.
    }
  }
  return result;
}

function globToRegExp(pattern: string): RegExp {
  let source = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!;
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        source += ".*";
        index += 1;
      } else {
        source += "[^/]*";
      }
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`${source}$`);
}

function matchesMockUrl(pattern: string, url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (pattern.startsWith("/")) return parsed.pathname === pattern || parsed.pathname.startsWith(`${pattern}/`);
  if (pattern.includes("*") || pattern.includes("?")) {
    return globToRegExp(pattern).test(url) || globToRegExp(pattern).test(parsed.pathname);
  }
  return url === pattern || url.startsWith(`${pattern}?`) || parsed.pathname === pattern;
}

function isExpectedMockError(event: ConsoleNetEvent, plan: TestPlan | undefined): boolean {
  if (event.kind !== "http-error" || !event.url || !plan) return false;
  const method = event.method ?? "GET";
  return plan.target.mockRoutes.some(
    (route) => route.method === method && route.status >= 400 && matchesMockUrl(route.url, event.url!),
  );
}

function scenario(plan: TestPlan | undefined, meta: Record<string, unknown>): { expectedErrorOrOffline: boolean } {
  const rawState = meta.dataState;
  const dataState = typeof rawState === "string" ? rawState : plan?.matrix.dataStates[0];
  const rawNetwork = meta.network;
  const network = typeof rawNetwork === "string" ? rawNetwork : plan?.matrix.network[0];
  return { expectedErrorOrOffline: dataState === "error" || dataState === "offline" || network === "offline" };
}

/** Applies ignore patterns, blocked external hosts, expected error/offline scenarios and globalChecks flags. */
export function decideConsoleNetEvent(
  event: ConsoleNetEvent,
  plan: TestPlan | undefined,
  meta: Record<string, unknown>,
  patterns: readonly RegExp[] = compilePatterns(plan),
  isBlocked: (url?: string, text?: string) => boolean = blockedMatcher(meta),
): ConsoleNetEventDecision {
  const checks = plan?.globalChecks;
  const resolved = (reason: string): ConsoleNetEventDecision => ({ ...event, resolved: true, reason });
  const unresolved: ConsoleNetEventDecision = { ...event, resolved: false };

  if (event.kind === "console-error" && checks && !checks.consoleErrors) return resolved("globalChecks.consoleErrors=false");
  if ((event.kind === "pageerror" || event.kind === "unhandledrejection") && checks && !checks.pageErrors) {
    return resolved("globalChecks.pageErrors=false");
  }
  if (event.kind === "http-error" && checks && !checks.failedRequests) return resolved("globalChecks.failedRequests=false");

  if (patterns.some((pattern) => pattern.test(event.text))) return resolved("ignoreConsolePatterns");
  if (isBlocked(event.url, event.text)) return resolved("blockedExternal");
  if (isExpectedMockError(event, plan)) return resolved("expected mock error route");

  const { expectedErrorOrOffline } = scenario(plan, meta);
  if (expectedErrorOrOffline) {
    if (event.kind === "http-error" || event.kind === "console-error" || event.kind === "unhandledrejection") {
      return resolved("expected error/offline scenario");
    }
  }
  return unresolved;
}

function evaluateState(state: ConsoleNetState): ConsoleNetEventDecision[] {
  const patterns = compilePatterns(state.plan);
  const isBlocked = blockedMatcher(state.meta);
  return state.events.map((event) => decideConsoleNetEvent(event, state.plan, state.meta, patterns, isBlocked));
}

/** Returns all captured events with their resolved/unresolved decision. */
export function getConsoleNetEvents(meta: Record<string, unknown>): ConsoleNetEventDecision[] {
  const state = getState(meta);
  return state ? evaluateState(state) : [];
}

/** Returns events that should fail the run (unresolved after all exclusions). */
export function getUnresolvedConsoleNetEvents(meta: Record<string, unknown>): ConsoleNetEventDecision[] {
  return getConsoleNetEvents(meta).filter((event) => !event.resolved);
}

export async function drainUnhandledRejections(state: ConsoleNetState): Promise<void> {
  const page = state.page;
  if (!page || page.isClosed()) return;
  let entries: RawUnhandled[];
  try {
    entries = await page.evaluate(() => {
      const w = window as unknown as Record<string, unknown>;
      const list = Array.isArray(w.__qaProbeUnhandledRejections) ? (w.__qaProbeUnhandledRejections as unknown[]) : [];
      w.__qaProbeUnhandledRejections = [];
      return list as Array<{ message?: unknown; time?: unknown }>;
    });
  } catch {
    return;
  }
  for (const entry of entries) {
    const message = typeof entry.message === "string" && entry.message ? entry.message : "Unhandled promise rejection";
    recordEvent(state, {
      kind: "unhandledrejection",
      text: message,
      timestamp: typeof entry.time === "number" ? entry.time : Date.now(),
      ...(safePageUrl(page) ? { pageUrl: safePageUrl(page)! } : {}),
    });
  }
}

function firstLine(text: string): string {
  return text.split(/\r?\n/)[0]?.trim().slice(0, 220) ?? text.slice(0, 220);
}

export function formatUnresolvedEvents(events: readonly ConsoleNetEventDecision[], fallbackStep?: StepBinding): string {
  const parts = events.slice(0, 3).map((event) => {
    const step =
      event.stepLabel ??
      (event.stepAction ? `step ${event.stepAction}` : fallbackStep?.label ?? "context");
    const where = event.url && !event.text.includes(event.url) ? ` (${event.url})` : "";
    return `${event.kind} at ${step}: ${firstLine(event.text)}${where}`;
  });
  const more = events.length > 3 ? ` (+${events.length - 3} more)` : "";
  return `Unresolved runtime errors (${events.length}): ${parts.join(" | ")}${more}`;
}

async function installOnContext(context: QaHookContext): Promise<void> {
  const page = context.meta.page as Page | undefined;
  if (!page || context.meta.probeConsoleNetInstalled === true) return;
  const state = ensureState(context.meta, context.plan);
  state.page = page;
  if (!state.plan && context.plan) state.plan = context.plan;
  if (!state.installed) {
    state.installed = true;
    page.on("pageerror", (error) => {
      const text = error.stack ?? error.message ?? String(error);
      recordEvent(state, {
        kind: "pageerror",
        text,
        timestamp: Date.now(),
        ...(safePageUrl(page) ? { pageUrl: safePageUrl(page)! } : {}),
      });
    });
    page.on("console", (message) => {
      if (message.type() !== "error") return;
      const text = message.text();
      const locationUrl = message.location()?.url;
      recordEvent(state, {
        kind: "console-error",
        text,
        ...(locationUrl ? { url: locationUrl } : {}),
        timestamp: Date.now(),
        ...(safePageUrl(page) ? { pageUrl: safePageUrl(page)! } : {}),
      });
    });
    page.on("response", (response) => {
      const status = response.status();
      if (status < 400) return;
      const request = response.request();
      const url = response.url();
      recordEvent(state, {
        kind: "http-error",
        text: `HTTP ${status} ${request.method()} ${url}`,
        url,
        status,
        method: request.method(),
        timestamp: Date.now(),
        ...(safePageUrl(page) ? { pageUrl: safePageUrl(page)! } : {}),
      });
    });
  }
  await page.addInitScript(() => {
    const w = window as unknown as Record<string, unknown>;
    if (Array.isArray(w.__qaProbeUnhandledRejections)) return;
    const list: Array<{ message: string; time: number }> = [];
    w.__qaProbeUnhandledRejections = list;
    window.addEventListener("unhandledrejection", (event) => {
      const reason = (event as { reason?: unknown }).reason;
      let message: string;
      try {
        message =
          reason instanceof Error
            ? reason.stack ?? reason.message
            : typeof reason === "string"
              ? reason
              : JSON.stringify(reason);
      } catch {
        message = String(reason);
      }
      list.push({ message: message || "Unhandled promise rejection", time: Date.now() });
    });
  });
  context.meta.probeConsoleNetInstalled = true;
}

/**
 * Probe plugin: captures pageerror, unhandledrejection, console.error and HTTP >= 400,
 * binds each event to the active step/action and fails the run on any unresolved event
 * (so PlaywrightDriver.markFailure is invoked and failure video is retained).
 */
export const probeConsoleNetPlugin: QaPlugin = {
  id: PROBE_CONSOLE_NET_ID,
  name: "Console, page error and HTTP probe",
  version: "0.1.0",
  kind: "probe",
  defaultEnabled: true,
  hooks: {
    onContextCreate: installOnContext,
    onBeforeStep: (context) => {
      const state = ensureState(context.meta, context.plan);
      if (!state.page) state.page = context.meta.page as Page | undefined;
      if (!state.plan && context.plan) state.plan = context.plan;
      const binding = bindingFromHook(context);
      if (binding) {
        state.currentStep = binding;
        context.meta.consoleNetStep = { index: binding.index, action: binding.action, label: binding.label };
      }
    },
    onAfterStep: async (context) => {
      const state = getState(context.meta);
      if (!state) return;
      await drainUnhandledRejections(state);
      const unresolved = evaluateState(state).filter((event) => !event.resolved);
      const step = state.currentStep;
      state.lastStep = step ?? state.lastStep;
      state.currentStep = undefined;
      if (unresolved.length > 0) throw new Error(formatUnresolvedEvents(unresolved, step));
    },
    onAfterFlow: async (context) => {
      const state = getState(context.meta);
      if (!state) return;
      await drainUnhandledRejections(state);
      await delay(25);
      await drainUnhandledRejections(state);
      const unresolved = evaluateState(state).filter((event) => !event.resolved);
      state.currentStep = undefined;
      if (unresolved.length > 0) throw new Error(formatUnresolvedEvents(unresolved, state.lastStep));
    },
    onFailure: async (context) => {
      const state = getState(context.meta);
      if (!state) return;
      await drainUnhandledRejections(state);
      state.lastStep = state.currentStep ?? state.lastStep;
      state.currentStep = undefined;
    },
  },
};
