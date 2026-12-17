import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, relative, resolve as resolvePath, sep } from "node:path";
import type { ArtifactStore } from "../core/artifactStore.js";
import type { PluginKind } from "../core/pluginRegistry.js";
import { getDeviceProfile } from "../drivers/devices.js";
import type { StepResult } from "../engine/actionRunner.js";
import type { RunCaseResult, RunExplorerResult, RunMatrixSummary } from "../engine/runner.js";
import type { ExplorerLimits, ExplorerStats } from "../modules/explorer.js";

export const REPORT_SCHEMA_VERSION = 1 as const;
export const REPORT_LATEST_DIR = "latest";
export const REPORT_JSON_PATH = "latest/report.json";
export const REPORT_HTML_PATH = "latest/report.html";
export const REPORT_INDEX_PATH = "index.json";

export const WEBKIT_LIMITATION_RU =
  "WebKit в Playwright не заменяет реальный iOS Safari и железо: нет iOS-версии, Apple GPU, нативной клавиатуры, инерции скролла и реальной производительности.";

export const REPORT_RUN_STATUSES = ["passed", "failed", "warn", "skipped", "not_configured"] as const;
export type ReportRunStatus = (typeof REPORT_RUN_STATUSES)[number];

export interface ReportUsage {
  readonly combinationsRun: number;
  readonly actionsExecuted: number;
  readonly videoBytes: number;
  readonly screenshotsCount: number;
}

export interface ReportModuleInfo {
  readonly id: string;
  readonly name: string;
  readonly kind: PluginKind;
  readonly enabled: boolean;
  readonly defaultEnabled: boolean;
  readonly reason?: string;
}

export interface ReportSummary {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly warn: number;
  readonly skipped: number;
  readonly notConfigured: number;
  readonly exitCode: 0 | 1;
}

export interface ReportMatrixRow {
  readonly id: string;
  readonly label: string;
  readonly flowId: string;
  readonly device: string;
  readonly orientation: string;
  readonly colorScheme: string;
  readonly dataState: string;
  readonly status: ReportRunStatus;
  readonly reducedMotion?: string;
  readonly network?: string;
  readonly cpuThrottle?: number;
  readonly locale?: string;
  readonly timezone?: string;
  readonly error?: string;
  readonly reason?: string;
}

export interface ExplorerMapElement {
  readonly actionKey: string;
  readonly kind: string;
  readonly label: string;
  readonly tag: string;
  readonly role: string;
  readonly testId: string;
  readonly href: string;
  readonly disabled: boolean;
  readonly external: boolean;
}

export interface ExplorerMapScreen {
  readonly id: string;
  readonly url: string;
  readonly title: string;
  readonly depth: number;
  readonly dialogs: readonly string[];
  readonly activeTabs: readonly string[];
  readonly headings: readonly string[];
  readonly elements: readonly ExplorerMapElement[];
}

export interface ExplorerMapTransition {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly actionKey: string;
  readonly kind: string;
  readonly label: string;
  readonly href: string;
  readonly newState: boolean;
}

export interface ExplorerMapSkipped {
  readonly stateId: string;
  readonly url: string;
  readonly actionKey: string;
  readonly kind: string;
  readonly label: string;
  readonly reason: string;
  readonly detail?: string;
}

export interface ExplorerMap {
  readonly enabled: boolean;
  readonly artifact?: string;
  readonly startUrl?: string;
  readonly error?: string;
  readonly stats?: ExplorerStats;
  readonly limits?: ExplorerLimits;
  readonly screens: readonly ExplorerMapScreen[];
  readonly transitions: readonly ExplorerMapTransition[];
  readonly skipped: readonly ExplorerMapSkipped[];
}

export interface ReportStep {
  readonly index: number;
  readonly action: string;
  readonly status: "passed" | "failed" | "skipped";
  readonly durationMs: number;
  readonly message?: string;
  readonly artifact?: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface ReportMotionSnapshot {
  readonly t: number;
  readonly value: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly left: number;
  readonly right: number;
}

export interface ReportMotionData {
  readonly stepIndex: number;
  readonly frameDeltas: readonly number[];
  readonly thresholdMs: number;
  readonly p95FrameMs?: number;
  readonly maxFrameMs?: number;
  readonly horizontalDriftPx: number;
  readonly maxHorizontalDriftPx: number;
  readonly passed: boolean;
  readonly trigger?: string;
  readonly property?: string;
  readonly animationCount?: number;
  readonly message?: string;
  readonly start?: ReportMotionSnapshot;
  readonly mid?: ReportMotionSnapshot;
  readonly end?: ReportMotionSnapshot;
  readonly midframeArtifact?: string;
}

export interface ReportVisualDiff {
  readonly stepIndex: number;
  readonly name: string;
  readonly status: "MATCH" | "DIFF" | "NEW_BASELINE" | "UPDATED_BASELINE";
  /** Relative key in the baseline ArtifactStore (qa/baselines/...). */
  readonly baseline: string;
  /** Relative key in the run ArtifactStore. */
  readonly screenshot: string;
  readonly diff?: string;
  readonly diffRatio?: number;
  readonly changedPixels?: number;
  readonly totalPixels?: number;
  readonly maxDiffRatio?: number;
  readonly dimensionsMatch?: boolean;
  readonly message?: string;
}

export interface ReportFailedRequest {
  readonly url: string;
  readonly method: string;
  readonly failure?: string;
}

export interface ReportDiagnostics {
  readonly consoleErrors: readonly string[];
  readonly pageErrors: readonly string[];
  readonly failedRequests: readonly ReportFailedRequest[];
  readonly brokenImages: readonly string[];
}

export interface ReportBlockedRequest {
  readonly url: string;
  readonly method: string;
  readonly host: string;
  readonly resourceType?: string;
  readonly reason?: string;
}

export interface ReportRunArtifacts {
  readonly video?: string;
  readonly failureScreenshot?: string;
  readonly failureJson?: string;
  readonly trace?: string;
  /** Ready-to-copy relative command, e.g. npx playwright show-trace qa/.runs/<runId>/<label>/trace.zip */
  readonly traceCommand?: string;
  readonly screenshots: readonly string[];
}

export interface ReportRun {
  readonly label: string;
  readonly flowId: string;
  readonly status: ReportRunStatus;
  readonly device: string;
  readonly orientation: string;
  readonly colorScheme: string;
  readonly dataState: string;
  readonly reducedMotion?: string;
  readonly network?: string;
  readonly cpuThrottle?: number;
  readonly locale?: string;
  readonly timezone?: string;
  readonly error?: string;
  readonly reason?: string;
  readonly warnings: readonly string[];
  readonly steps: readonly ReportStep[];
  readonly motion: readonly ReportMotionData[];
  readonly visualDiffs: readonly ReportVisualDiff[];
  readonly artifacts: ReportRunArtifacts;
  readonly diagnostics?: ReportDiagnostics;
  readonly blockedExternal: readonly ReportBlockedRequest[];
}

export interface QaReport {
  readonly schemaVersion: 1;
  readonly projectId: string;
  readonly runId: string;
  readonly startedAt: string;
  readonly durationMs: number;
  /** Relative artifacts directory label (never an absolute user path). */
  readonly artifactRoot: string;
  readonly target: { readonly type: string; readonly baseUrl: string };
  readonly summary: ReportSummary;
  readonly usage: ReportUsage;
  readonly engineLimitations: readonly string[];
  readonly modulesUsed: readonly string[];
  readonly modules: readonly ReportModuleInfo[];
  readonly matrixStrategy?: string;
  readonly matrix: readonly ReportMatrixRow[];
  readonly explorerMap: ExplorerMap;
  readonly runs: readonly ReportRun[];
}

export interface ReportIndexEntry {
  readonly runId: string;
  readonly projectId: string;
  readonly startedAt: string;
  readonly durationMs: number;
  readonly status: "passed" | "failed";
  readonly summary: ReportSummary;
  readonly reportJson: string;
  readonly reportHtml: string;
  readonly latestReportJson: string;
  readonly latestReportHtml: string;
}

export interface ReportIndex {
  readonly schemaVersion: 1;
  readonly updatedAt: string;
  readonly runs: readonly ReportIndexEntry[];
}

export interface BuildReportPluginInfo {
  readonly id: string;
  readonly name: string;
  readonly kind: PluginKind;
  readonly defaultEnabled: boolean;
}

export interface BuildReportInput {
  readonly cwd: string;
  readonly artifactRoot: string;
  readonly projectId?: string;
  readonly runId: string;
  readonly startedAt: string;
  readonly durationMs: number;
  readonly target: { readonly type: string; readonly baseUrl: string };
  readonly cases: readonly RunCaseResult[];
  readonly explorer?: RunExplorerResult;
  readonly matrixSummary?: RunMatrixSummary;
  readonly plugins: readonly BuildReportPluginInfo[];
  readonly selectedPluginIds: readonly string[];
  readonly disabledModules?: readonly string[];
  readonly allowedModules?: readonly string[];
  readonly artifacts: ArtifactStore;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function toJsonSafe(value: unknown, depth = 0, seen?: WeakSet<object>): unknown {
  if (value === null) return null;
  if (typeof value === "string") return value.length > 50_000 ? `${value.slice(0, 50_000)}…` : value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean") return value;
  if (typeof value !== "object") return undefined;
  if (depth > 8) return "[truncated]";
  const set = seen ?? new WeakSet<object>();
  if (set.has(value)) return "[circular]";
  set.add(value);
  try {
    if (Array.isArray(value)) return value.slice(0, 5000).map((item) => toJsonSafe(item, depth + 1, set) ?? null);
    if (value instanceof Error) return { name: value.name, message: value.message };
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const clean = toJsonSafe(item, depth + 1, set);
      if (clean !== undefined) out[key] = clean;
    }
    return out;
  } finally {
    set.delete(value);
  }
}

export function toRelativeArtifactRoot(cwd: string, artifactRootAbs: string): string {
  let rel = relative(cwd, artifactRootAbs).split(sep).join("/");
  rel = rel.replace(/\\/g, "/");
  if (!rel || rel === ".") return ".";
  if (isAbsolute(rel) || rel.startsWith("..") || /^[A-Za-z]:/.test(rel) || rel.startsWith("/")) {
    return basename(artifactRootAbs) || ".";
  }
  return rel.replace(/^\.\//, "");
}

function joinRelativePath(root: string, key: string): string {
  const cleanRoot = root.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (!cleanRoot || cleanRoot === ".") return key;
  return `${cleanRoot}/${key}`;
}

async function readArtifact(store: ArtifactStore, key: string): Promise<{ exists: boolean; bytes?: Uint8Array }> {
  if (typeof store.read !== "function") return { exists: true };
  try {
    const data = await store.read(key);
    return data === undefined ? { exists: false } : { exists: true, bytes: data };
  } catch {
    return { exists: false };
  }
}

function parseMotionSample(value: unknown): ReportMotionSnapshot | undefined {
  if (!isRecord(value)) return undefined;
  const rect = isRecord(value.rect) ? value.rect : {};
  return {
    t: finiteNumber(value.t) ?? 0,
    value: typeof value.value === "string" ? value.value.slice(0, 500) : "",
    x: finiteNumber(rect.x) ?? 0,
    y: finiteNumber(rect.y) ?? 0,
    width: finiteNumber(rect.width) ?? 0,
    height: finiteNumber(rect.height) ?? 0,
    left: finiteNumber(rect.left) ?? 0,
    right: finiteNumber(rect.right) ?? 0,
  };
}

function parseMotionChecks(steps: readonly StepResult[]): ReportMotionData[] {
  const checks: ReportMotionData[] = [];
  for (const step of steps) {
    if (step.action !== "checkMotion") continue;
    const details = isRecord(step.details) ? step.details : undefined;
    if (!details) continue;
    const frameDeltas = Array.isArray(details.frameDeltas)
      ? details.frameDeltas.filter((item): item is number => typeof item === "number" && Number.isFinite(item) && item >= 0)
      : [];
    const start = parseMotionSample(details.start);
    const mid = parseMotionSample(details.mid);
    const end = parseMotionSample(details.end);
    const midframeArtifact = typeof details.midframeArtifact === "string" ? details.midframeArtifact : undefined;
    if (frameDeltas.length === 0 && !start && !mid && !end && !midframeArtifact) continue;
    const p95 = finiteNumber(details.p95FrameMs);
    const max = finiteNumber(details.maxFrameMs);
    const animationCount = finiteNumber(details.animationCount);
    checks.push({
      stepIndex: step.index,
      frameDeltas,
      thresholdMs: finiteNumber(details.maxFrameThresholdMs) ?? 200,
      ...(p95 !== undefined ? { p95FrameMs: p95 } : {}),
      ...(max !== undefined ? { maxFrameMs: max } : {}),
      horizontalDriftPx: finiteNumber(details.horizontalDriftPx) ?? 0,
      maxHorizontalDriftPx: finiteNumber(details.maxHorizontalDriftPx) ?? 2,
      passed: typeof details.passed === "boolean" ? details.passed : step.status === "passed",
      ...(typeof details.trigger === "string" ? { trigger: details.trigger } : {}),
      ...(typeof details.property === "string" ? { property: details.property } : {}),
      ...(animationCount !== undefined ? { animationCount } : {}),
      ...(typeof details.message === "string"
        ? { message: details.message }
        : typeof step.message === "string"
          ? { message: step.message }
          : {}),
      ...(start ? { start } : {}),
      ...(mid ? { mid } : {}),
      ...(end ? { end } : {}),
      ...(midframeArtifact !== undefined ? { midframeArtifact } : {}),
    });
  }
  return checks;
}

function parseVisualDiffs(steps: readonly StepResult[]): ReportVisualDiff[] {
  const diffs: ReportVisualDiff[] = [];
  for (const step of steps) {
    if (step.action !== "screenshot") continue;
    const details = isRecord(step.details) ? step.details : undefined;
    if (!details) continue;
    const baseline = typeof details.baseline === "string" ? details.baseline : undefined;
    const screenshot =
      typeof details.screenshot === "string"
        ? details.screenshot
        : typeof step.artifact === "string"
          ? step.artifact
          : undefined;
    if (!baseline || !screenshot) continue;
    const diffInfo = isRecord(details.diff) ? details.diff : undefined;
    const rawStatus = typeof details.status === "string" ? details.status : undefined;
    const status: ReportVisualDiff["status"] =
      rawStatus === "MATCH" || rawStatus === "DIFF" || rawStatus === "NEW_BASELINE" || rawStatus === "UPDATED_BASELINE"
        ? rawStatus
        : step.status === "failed"
          ? "DIFF"
          : "MATCH";
    const diffArtifact =
      typeof details.diffArtifact === "string"
        ? details.diffArtifact
        : diffInfo && typeof diffInfo.diffArtifact === "string"
          ? diffInfo.diffArtifact
          : undefined;
    const diffRatio = finiteNumber(diffInfo?.diffRatio);
    const changedPixels = finiteNumber(diffInfo?.changedPixels);
    const totalPixels = finiteNumber(diffInfo?.totalPixels);
    const maxDiffRatio = finiteNumber(diffInfo?.maxDiffRatio);
    const dimensionsMatch = typeof diffInfo?.dimensionsMatch === "boolean" ? diffInfo.dimensionsMatch : undefined;
    const name =
      basename(baseline.replace(/\\/g, "/")).replace(/\.png$/i, "") ||
      basename(screenshot.replace(/\\/g, "/")).replace(/\.png$/i, "") ||
      `step-${step.index + 1}`;
    diffs.push({
      stepIndex: step.index,
      name,
      status,
      baseline,
      screenshot,
      ...(diffArtifact !== undefined ? { diff: diffArtifact } : {}),
      ...(diffRatio !== undefined ? { diffRatio } : {}),
      ...(changedPixels !== undefined ? { changedPixels } : {}),
      ...(totalPixels !== undefined ? { totalPixels } : {}),
      ...(maxDiffRatio !== undefined ? { maxDiffRatio } : {}),
      ...(dimensionsMatch !== undefined ? { dimensionsMatch } : {}),
      ...(typeof step.message === "string" ? { message: step.message } : {}),
    });
  }
  return diffs;
}

function collectWarnings(steps: readonly StepResult[]): string[] {
  const warnings: string[] = [];
  const add = (text: string): void => {
    const clean = text.trim();
    if (clean && !warnings.includes(clean)) warnings.push(clean);
  };
  for (const step of steps) {
    if (typeof step.message === "string" && /^WARN\b/i.test(step.message)) add(step.message);
    const details = isRecord(step.details) ? step.details : undefined;
    if (!details || !Array.isArray(details.warnings)) continue;
    for (const warning of details.warnings) {
      if (typeof warning === "string") add(warning);
      else if (isRecord(warning) && typeof warning.message === "string") add(warning.message);
    }
  }
  return warnings;
}

function classifyStatus(runStatus: RunCaseResult["status"], warnings: readonly string[]): ReportRunStatus {
  if (runStatus === "failed") return "failed";
  if (runStatus === "SKIPPED") return "skipped";
  if (runStatus === "NOT_CONFIGURED") return "not_configured";
  return warnings.length > 0 ? "warn" : "passed";
}

function parseDiagnostics(value: unknown): ReportDiagnostics | undefined {
  if (!isRecord(value)) return undefined;
  const strings = (raw: unknown): string[] =>
    Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string") : [];
  const failedRequests: ReportFailedRequest[] = Array.isArray(value.failedRequests)
    ? value.failedRequests.filter(isRecord).map((item) => ({
        url: typeof item.url === "string" ? item.url : "",
        method: typeof item.method === "string" ? item.method : "GET",
        ...(typeof item.failure === "string" ? { failure: item.failure } : {}),
      }))
    : [];
  return {
    consoleErrors: strings(value.consoleErrors),
    pageErrors: strings(value.pageErrors),
    failedRequests,
    brokenImages: strings(value.brokenImages),
  };
}

function parseBlocked(value: unknown): ReportBlockedRequest[] {
  if (!Array.isArray(value)) return [];
  const out: ReportBlockedRequest[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.url !== "string" || !item.url) continue;
    out.push({
      url: item.url,
      method: typeof item.method === "string" ? item.method : "GET",
      host: typeof item.host === "string" ? item.host : "",
      ...(typeof item.resourceType === "string" ? { resourceType: item.resourceType } : {}),
      ...(typeof item.reason === "string" ? { reason: item.reason } : {}),
    });
  }
  return out;
}

function buildExplorerMap(explorer: RunExplorerResult | undefined): ExplorerMap {
  if (!explorer) return { enabled: false, screens: [], transitions: [], skipped: [] };
  return {
    enabled: true,
    ...(explorer.artifact !== undefined ? { artifact: explorer.artifact } : {}),
    startUrl: explorer.startUrl,
    ...(explorer.error !== undefined ? { error: explorer.error } : {}),
    stats: { ...explorer.stats, truncated: { ...explorer.stats.truncated } },
    limits: { ...explorer.limits },
    screens: explorer.screens.map((screen) => ({
      id: screen.id,
      url: screen.url,
      title: screen.title,
      depth: screen.depth,
      dialogs: [...screen.dialogs],
      activeTabs: [...screen.activeTabs],
      headings: [...screen.headings],
      elements: screen.elements.map((element) => ({
        actionKey: element.actionKey,
        kind: element.kind,
        label: element.label || element.text || element.ariaLabel || element.title || element.testId || element.name || element.href,
        tag: element.tag,
        role: element.role,
        testId: element.testId,
        href: element.href,
        disabled: element.disabled,
        external: element.external,
      })),
    })),
    transitions: explorer.transitions.map((transition) => ({
      id: transition.id,
      from: transition.from,
      to: transition.to,
      actionKey: transition.actionKey,
      kind: transition.kind,
      label: transition.label,
      href: transition.href,
      newState: transition.newState,
    })),
    skipped: explorer.skipped.map((skip) => ({
      stateId: skip.stateId,
      url: skip.url,
      actionKey: skip.actionKey,
      kind: skip.kind,
      label: skip.label,
      reason: skip.reason,
      ...(skip.detail !== undefined ? { detail: skip.detail } : {}),
    })),
  };
}

/** Builds the versioned report model. All file paths are relative ArtifactStore keys. */
export async function buildQaReport(input: BuildReportInput): Promise<QaReport> {
  const selected = new Set(input.selectedPluginIds);
  const deny = new Set(input.disabledModules ?? []);
  const allow = input.allowedModules ?? [];
  const modules: ReportModuleInfo[] = input.plugins.map((plugin) => {
    const enabled = selected.has(plugin.id);
    let reason: string | undefined;
    if (!enabled) {
      if (deny.has(plugin.id)) reason = "отключён флагом --disable-modules";
      else if (allow.length > 0) reason = "не входит в allowlist --modules";
      else if (!plugin.defaultEnabled) reason = "отключён по умолчанию";
      else reason = "не выбран";
    }
    return {
      id: plugin.id,
      name: plugin.name,
      kind: plugin.kind,
      enabled,
      defaultEnabled: plugin.defaultEnabled,
      ...(reason !== undefined ? { reason } : {}),
    };
  });

  const limitations = new Set<string>([WEBKIT_LIMITATION_RU]);
  for (const item of input.cases) {
    try {
      const orientation = item.orientation === "portrait" ? "portrait" : "landscape";
      const profile = getDeviceProfile(item.deviceClass, orientation);
      limitations.add(profile.engineLimitations);
    } catch {
      // Unknown device classes are reported by the runner; skip the limitation lookup here.
    }
  }

  const screenshotKeys = new Set<string>();
  let videoBytes = 0;
  const runs: ReportRun[] = [];

  for (const item of input.cases) {
    const warnings = collectWarnings(item.steps);
    const status = classifyStatus(item.status, warnings);
    const steps: ReportStep[] = item.steps.map((step) => {
      const cleanDetails = step.details !== undefined ? toJsonSafe(step.details) : undefined;
      return {
        index: step.index,
        action: step.action,
        status: step.status,
        durationMs: Number.isFinite(step.durationMs) ? step.durationMs : 0,
        ...(step.message !== undefined ? { message: step.message } : {}),
        ...(step.artifact !== undefined ? { artifact: step.artifact } : {}),
        ...(isRecord(cleanDetails) ? { details: cleanDetails } : {}),
      };
    });
    const motion = parseMotionChecks(item.steps);
    const visualDiffs = parseVisualDiffs(item.steps);

    const runScreenshots: string[] = [];
    const addScreenshot = (key: string | undefined): void => {
      if (!key || runScreenshots.includes(key)) return;
      runScreenshots.push(key);
      screenshotKeys.add(key);
    };

    for (const step of item.steps) {
      if (step.action === "screenshot" || step.action === "checkMotion") addScreenshot(step.artifact);
    }
    for (const check of motion) addScreenshot(check.midframeArtifact);

    const failureDir = typeof item.failureDir === "string" ? item.failureDir : undefined;
    const failureScreenshotKey = failureDir ? `${failureDir}/failure.png` : undefined;
    const failureJsonKey = failureDir ? `${failureDir}/failure.json` : undefined;
    const traceKey = failureDir ? `${failureDir}/trace.zip` : undefined;

    let failureScreenshot: string | undefined;
    let failureJson: string | undefined;
    let trace: string | undefined;
    let failureParsed: Record<string, unknown> | undefined;

    if (item.status === "failed") {
      if (failureScreenshotKey) {
        const shot = await readArtifact(input.artifacts, failureScreenshotKey);
        if (shot.exists) {
          failureScreenshot = failureScreenshotKey;
          addScreenshot(failureScreenshotKey);
        }
      }
      if (failureJsonKey) {
        const jsonArtifact = await readArtifact(input.artifacts, failureJsonKey);
        if (jsonArtifact.exists) {
          failureJson = failureJsonKey;
          if (jsonArtifact.bytes) {
            try {
              const parsed: unknown = JSON.parse(Buffer.from(jsonArtifact.bytes).toString("utf8"));
              if (isRecord(parsed)) failureParsed = parsed;
            } catch {
              // Keep the relative key even if failure.json is malformed.
            }
          }
        }
      }
      if (traceKey) {
        const traceArtifact = await readArtifact(input.artifacts, traceKey);
        if (traceArtifact.exists) trace = traceKey;
      }
    }

    let video: string | undefined;
    if (typeof item.video === "string" && item.video) {
      const videoArtifact = await readArtifact(input.artifacts, item.video);
      if (videoArtifact.exists) {
        video = item.video;
        if (videoArtifact.bytes) videoBytes += videoArtifact.bytes.byteLength;
      }
    }

    const diagnosticsSource = item.diagnostics ?? failureParsed?.diagnostics;
    const diagnostics = item.status === "failed" ? parseDiagnostics(diagnosticsSource) : undefined;
    const blockedSource = item.blockedExternal ?? failureParsed?.blockedExternal;
    const blockedExternal = parseBlocked(blockedSource);

    runs.push({
      label: item.label,
      flowId: item.flowId,
      status,
      device: item.deviceClass,
      orientation: item.orientation,
      colorScheme: item.colorScheme,
      dataState: item.dataState,
      ...(item.reducedMotion !== undefined ? { reducedMotion: item.reducedMotion } : {}),
      ...(item.network !== undefined ? { network: item.network } : {}),
      ...(item.cpuThrottle !== undefined ? { cpuThrottle: item.cpuThrottle } : {}),
      ...(item.locale !== undefined ? { locale: item.locale } : {}),
      ...(item.timezone !== undefined ? { timezone: item.timezone } : {}),
      ...(item.error !== undefined ? { error: item.error } : {}),
      ...(item.reason !== undefined ? { reason: item.reason } : {}),
      warnings,
      steps,
      motion,
      visualDiffs,
      artifacts: {
        ...(video !== undefined ? { video } : {}),
        ...(failureScreenshot !== undefined ? { failureScreenshot } : {}),
        ...(failureJson !== undefined ? { failureJson } : {}),
        ...(trace !== undefined
          ? {
              trace,
              traceCommand: `npx playwright show-trace ${joinRelativePath(input.artifactRoot, trace)}`,
            }
          : {}),
        screenshots: runScreenshots,
      },
      ...(diagnostics !== undefined ? { diagnostics } : {}),
      blockedExternal,
    });
  }

  const matrix: ReportMatrixRow[] = runs.map((run) => ({
    id: run.label,
    label: run.label,
    flowId: run.flowId,
    device: run.device,
    orientation: run.orientation,
    colorScheme: run.colorScheme,
    dataState: run.dataState,
    status: run.status,
    ...(run.reducedMotion !== undefined ? { reducedMotion: run.reducedMotion } : {}),
    ...(run.network !== undefined ? { network: run.network } : {}),
    ...(run.cpuThrottle !== undefined ? { cpuThrottle: run.cpuThrottle } : {}),
    ...(run.locale !== undefined ? { locale: run.locale } : {}),
    ...(run.timezone !== undefined ? { timezone: run.timezone } : {}),
    ...(run.error !== undefined ? { error: run.error } : {}),
    ...(run.reason !== undefined ? { reason: run.reason } : {}),
  }));

  const passed = runs.filter((run) => run.status === "passed").length;
  const failed = runs.filter((run) => run.status === "failed").length;
  const warn = runs.filter((run) => run.status === "warn").length;
  const skipped = runs.filter((run) => run.status === "skipped").length;
  const notConfigured = runs.filter((run) => run.status === "not_configured").length;
  const combinationsRun = passed + warn + failed;
  const actionsExecuted = runs.reduce(
    (total, run) => total + run.steps.filter((step) => step.status === "passed" || step.status === "failed").length,
    0,
  );
  const projectIdRaw = input.projectId?.trim() || process.env.QA_PROJECT_ID?.trim() || basename(input.cwd) || "project";
  const projectId = projectIdRaw.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "project";

  const built: QaReport = {
    schemaVersion: REPORT_SCHEMA_VERSION,
    projectId,
    runId: input.runId,
    startedAt: input.startedAt,
    durationMs: Math.max(0, Math.round(input.durationMs)),
    artifactRoot: input.artifactRoot,
    target: { type: input.target.type, baseUrl: input.target.baseUrl },
    summary: {
      total: runs.length,
      passed,
      failed,
      warn,
      skipped,
      notConfigured,
      exitCode: failed > 0 ? 1 : 0,
    },
    usage: {
      combinationsRun,
      actionsExecuted,
      videoBytes,
      screenshotsCount: screenshotKeys.size,
    },
    engineLimitations: [...limitations],
    modulesUsed: [...input.selectedPluginIds],
    modules,
    ...(input.matrixSummary?.strategy !== undefined ? { matrixStrategy: input.matrixSummary.strategy } : {}),
    matrix,
    explorerMap: buildExplorerMap(input.explorer),
    runs,
  };
  return sanitizeUnknownStrings(built, createPathSanitizer(input.cwd, input.artifactRoot)) as QaReport;
}

/**
 * Builds a text sanitizer that rewrites absolute machine/user paths (artifact root, cwd,
 * home, temp) into relative or symbolic forms so reports never leak absolute user paths.
 */
export function createPathSanitizer(cwd: string, artifactRootRel: string): (text: string) => string {
  const pairs: Array<[string, string]> = [];
  const push = (from: string, to: string): void => {
    const clean = from.replace(/[\\/]+$/, "");
    if (clean.length > 1) pairs.push([clean, to]);
  };
  const relRoot = artifactRootRel.replace(/^\.\//, "").replace(/[\\/]+$/, "");
  if (relRoot && relRoot !== "." && !isAbsolute(relRoot)) push(resolvePath(cwd, relRoot), relRoot);
  push(cwd, ".");
  const home = homedir();
  if (home) push(home, "~");
  const tmp = tmpdir();
  if (tmp) push(tmp, "<tmp>");
  pairs.sort((a, b) => b[0].length - a[0].length);
  return (text: string): string => {
    let out = text;
    for (const [from, to] of pairs) {
      const variants = new Set([from, from.replace(/\\/g, "/")]);
      for (const variant of variants) {
        if (!variant) continue;
        out = out.split(`${variant}/`).join(to === "." ? "" : `${to}/`);
        out = out.split(`${variant}\\`).join(to === "." ? "" : `${to}\\`);
        out = out.split(variant).join(to);
      }
    }
    return out;
  };
}

function sanitizeUnknownStrings(value: unknown, sanitize: (text: string) => string, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") return sanitize(value);
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeUnknownStrings(item, sanitize, seen));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    out[key] = sanitizeUnknownStrings(item, sanitize, seen);
  }
  return out;
}

export function isRelativeStoreKey(key: string): boolean {
  if (!key || key.includes("\0") || key.includes("\\")) return false;
  if (isAbsolute(key) || key.startsWith("/") || /^[A-Za-z]:/.test(key) || key.startsWith("~")) return false;
  if (key.includes("://")) return false;
  const segments = key.split("/");
  return segments.every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

/** Lightweight runtime validation of the report structure and relative-path invariant. */
export function validateReportStructure(value: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(value)) return ["report must be an object"];
  if (value.schemaVersion !== REPORT_SCHEMA_VERSION) errors.push("schemaVersion must be 1");
  for (const field of ["projectId", "runId", "startedAt", "artifactRoot"] as const) {
    if (typeof value[field] !== "string" || !(value[field] as string).trim()) errors.push(`${field} must be a non-empty string`);
  }
  if (typeof value.artifactRoot === "string" && (isAbsolute(value.artifactRoot) || /^[A-Za-z]:/.test(value.artifactRoot))) {
    errors.push("artifactRoot must be relative");
  }
  if (typeof value.durationMs !== "number" || !Number.isFinite(value.durationMs) || value.durationMs < 0) {
    errors.push("durationMs must be a non-negative number");
  }
  if (!isRecord(value.usage)) {
    errors.push("usage must be an object");
  } else {
    for (const field of ["combinationsRun", "actionsExecuted", "videoBytes", "screenshotsCount"] as const) {
      const item = value.usage[field];
      if (typeof item !== "number" || !Number.isFinite(item) || item < 0) errors.push(`usage.${field} must be a non-negative number`);
    }
  }
  for (const field of ["engineLimitations", "modulesUsed", "matrix", "runs"] as const) {
    if (!Array.isArray(value[field])) errors.push(`${field} must be an array`);
  }
  if (!isRecord(value.explorerMap)) {
    errors.push("explorerMap must be an object");
  } else {
    for (const field of ["screens", "transitions", "skipped"] as const) {
      if (!Array.isArray(value.explorerMap[field])) errors.push(`explorerMap.${field} must be an array`);
    }
    const artifact = value.explorerMap.artifact;
    if (artifact !== undefined && (typeof artifact !== "string" || !isRelativeStoreKey(artifact))) {
      errors.push("explorerMap.artifact must be a relative ArtifactStore key");
    }
  }

  const checkPath = (label: string, path: unknown): void => {
    if (typeof path !== "string" || !isRelativeStoreKey(path)) errors.push(`${label} must be a relative ArtifactStore key`);
  };

  if (typeof value.artifactRoot === "string" && value.artifactRoot !== "." && !isRelativeStoreKey(value.artifactRoot)) {
    errors.push("artifactRoot must be a relative path without '..'");
  }

  if (Array.isArray(value.runs)) {
    value.runs.forEach((run, runIndex) => {
      if (!isRecord(run)) {
        errors.push(`runs[${runIndex}] must be an object`);
        return;
      }
      if (!isRecord(run.artifacts)) {
        errors.push(`runs[${runIndex}].artifacts must be an object`);
      } else {
        for (const field of ["video", "failureScreenshot", "failureJson", "trace"] as const) {
          const path = run.artifacts[field];
          if (path !== undefined) checkPath(`runs[${runIndex}].artifacts.${field}`, path);
        }
        if (Array.isArray(run.artifacts.screenshots)) {
          run.artifacts.screenshots.forEach((path, index) => checkPath(`runs[${runIndex}].artifacts.screenshots[${index}]`, path));
        } else {
          errors.push(`runs[${runIndex}].artifacts.screenshots must be an array`);
        }
        const traceCommand = run.artifacts.traceCommand;
        if (traceCommand !== undefined) {
          if (typeof traceCommand !== "string") {
            errors.push(`runs[${runIndex}].artifacts.traceCommand must be a string`);
          } else {
            const match = /^npx playwright show-trace (.+)$/.exec(traceCommand);
            if (!match) errors.push(`runs[${runIndex}].artifacts.traceCommand has unexpected format`);
            else if (!isRelativeStoreKey(match[1]!)) errors.push(`runs[${runIndex}].artifacts.traceCommand must use a relative path`);
          }
        }
      }
      if (Array.isArray(run.steps)) {
        run.steps.forEach((step, stepIndex) => {
          if (isRecord(step) && step.artifact !== undefined) checkPath(`runs[${runIndex}].steps[${stepIndex}].artifact`, step.artifact);
        });
      } else {
        errors.push(`runs[${runIndex}].steps must be an array`);
      }
      if (Array.isArray(run.motion)) {
        run.motion.forEach((motion, motionIndex) => {
          if (isRecord(motion) && motion.midframeArtifact !== undefined) {
            checkPath(`runs[${runIndex}].motion[${motionIndex}].midframeArtifact`, motion.midframeArtifact);
          }
        });
      } else {
        errors.push(`runs[${runIndex}].motion must be an array`);
      }
      if (Array.isArray(run.visualDiffs)) {
        run.visualDiffs.forEach((diff, diffIndex) => {
          if (!isRecord(diff)) return;
          checkPath(`runs[${runIndex}].visualDiffs[${diffIndex}].baseline`, diff.baseline);
          checkPath(`runs[${runIndex}].visualDiffs[${diffIndex}].screenshot`, diff.screenshot);
          if (diff.diff !== undefined) checkPath(`runs[${runIndex}].visualDiffs[${diffIndex}].diff`, diff.diff);
        });
      } else {
        errors.push(`runs[${runIndex}].visualDiffs must be an array`);
      }
    });
  }

  return errors;
}
