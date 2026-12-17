import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  ORIENTATIONS,
  TARGET_TYPES,
  TestPlanSchema,
  type ColorScheme,
  type DataState,
  type DeviceClass,
  type Orientation,
  type TestPlan,
  type TargetType,
} from "../contracts/schema.js";
import { LocalArtifactStore, type ArtifactStore } from "../core/artifactStore.js";
import { CleanupManager } from "../core/cleanup.js";
import { type QaHookContext, type QaPlugin, type QaPluginHooks } from "../core/pluginRegistry.js";
import { parseDeviceSelectors, resolveDeviceProfiles, type DeviceProfile } from "../drivers/devices.js";
import { PlaywrightDriver } from "../drivers/playwrightDriver.js";
import {
  createPluginRegistry,
  PROBE_CONSOLE_NET_ID,
  PROBE_LAYOUT_ID,
  runLayoutProbe,
} from "../plugins/index.js";
import { createTargetAdapter } from "../targets/index.js";
import type { NetworkPolicy, PreparedTarget } from "../targets/types.js";
import { ActionRunner, type StepResult } from "./actionRunner.js";

export interface RunOverrides {
  readonly planPath?: string;
  readonly target?: string;
  readonly url?: string;
  readonly devices?: string;
  readonly orientation?: string;
  readonly flow?: string;
  readonly modules?: string;
  readonly disableModules?: string;
  readonly headed?: boolean;
  readonly recordAll?: boolean;
  readonly updateBaselines?: boolean;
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
  readonly status: "passed" | "failed";
  readonly error?: string;
  readonly video?: string;
  readonly failureDir?: string;
  readonly steps: readonly StepResult[];
}

export interface RunSummary {
  readonly runId: string;
  readonly artifactRoot: string;
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly cases: readonly RunCaseResult[];
  readonly exitCode: 0 | 1;
}

export class RunnerConfigError extends Error {
  readonly exitCode = 2;
  constructor(message: string) {
    super(message);
    this.name = "RunnerConfigError";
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

function applyOverrides(rawPlan: TestPlan, options: RunOverrides): TestPlan {
  const plan = structuredClone(rawPlan);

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

/**
 * Minimal Part 2 orchestrator: resolves target lifecycle, devices/aliases and flows,
 * drives Playwright per device+flow using the first matrix values, retains failure artifacts,
 * and always tears down browser, video and target server through CleanupManager.
 */
export async function runPlan(options: RunOverrides = {}): Promise<RunSummary> {
  const cwd = options.cwd ?? process.cwd();
  const { plan: rawPlan, path: planPath } = await loadPlan(cwd, options.planPath);
  const overridden = applyOverrides(rawPlan, options);
  const validated = TestPlanSchema.safeParse(overridden);
  if (!validated.success) throw configErrorFromIssues(planPath, validated.error.issues);
  const plan = validated.data;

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

  const runId = options.runId ?? `run-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
  const artifactRoot = resolve(cwd, options.artifactRoot ?? ".runs");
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
  const colorScheme = plan.matrix.colorScheme[0]!;
  const reducedMotion = plan.matrix.reducedMotion[0]!;
  const network = plan.matrix.network[0]!;
  const cpuThrottle = plan.matrix.cpuThrottle[0]!;
  const dataState = plan.matrix.dataStates[0]!;
  const locale = plan.matrix.locale?.[0];
  const timezone = plan.matrix.timezone?.[0];

  try {
    adapter = createTargetAdapter(plan.target.type);
    prepared = await adapter.prepare(plan.target, { cwd, signal: abortController.signal });
    networkPolicy = adapter.defaultNetworkPolicy(plan.target);
    cleanup.register("target-cleanup", async () => {
      await adapter?.cleanup(prepared, { cwd, signal: abortController.signal });
    });

    const runMeta: Record<string, unknown> = {
      targetType: plan.target.type,
      baseUrl: prepared.baseUrl,
      networkPolicy,
      artifacts,
      baselineStore,
      updateBaselines,
      selectedPlugins: [...selectedPluginIds],
    };
    await invokeHook(selectedPlugins, "onBeforeRun", makeHookContext(runId, cwd, runMeta, plan));

    for (const profile of profiles) {
      for (const flow of flows) {
        const label = buildArtifactLabel(profile, colorScheme, dataState, flow.id);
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

        try {
          await driver.launch({
            baseUrl: prepared.baseUrl,
            deviceClass: profile.deviceClass,
            orientation: profile.orientation,
            colorScheme,
            reducedMotion,
            network,
            cpuThrottle,
            ...(locale !== undefined ? { locale } : {}),
            ...(timezone !== undefined ? { timezone } : {}),
            ...(plan.target.rootSelector !== undefined ? { rootSelector: plan.target.rootSelector } : {}),
            mockRoutes: plan.target.mockRoutes,
          });

          const hookMeta = driver.getHookMeta();
          hookMeta.networkPolicy = networkPolicy;
          hookMeta.mockRoutes = plan.target.mockRoutes;
          hookMeta.blockedExternal ??= [];
          hookMeta.artifacts = artifacts;
          hookMeta.baselineStore = baselineStore;
          hookMeta.artifactPrefix = `${runId}/${label}`;
          hookMeta.deviceClass = profile.deviceClass;
          hookMeta.orientation = profile.orientation;
          hookMeta.colorScheme = colorScheme;
          hookMeta.dataState = dataState;
          hookMeta.reducedMotion = reducedMotion;
          hookMeta.network = network;
          hookMeta.cpuThrottle = cpuThrottle;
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
          await driver.close();
          unregisterDriver();
        }

        const keys = driver.getArtifactKeys();
        cases.push({
          label,
          flowId: flow.id,
          deviceClass: profile.deviceClass,
          orientation: profile.orientation,
          colorScheme,
          dataState,
          status: passed ? "passed" : "failed",
          ...(!passed ? { error: errorMessage(failure), failureDir: keys.failureDir } : {}),
          ...(passed && options.recordAll ? { video: keys.video } : !passed ? { video: keys.video } : {}),
          steps: stepResults,
        });
      }
    }

    const reportMeta: Record<string, unknown> = {
      cases: cases.length,
      passed: cases.filter((item) => item.status === "passed").length,
    };
    await invokeHook(selectedPlugins, "onReport", makeHookContext(runId, cwd, reportMeta, plan));
  } finally {
    try {
      if (adapter) await adapter.cleanup(prepared, { cwd, signal: abortController.signal });
    } catch (cleanupError) {
      console.error(`Target cleanup error: ${errorMessage(cleanupError)}`);
    }
    await cleanup.runAll();
    cleanup.uninstall();
  }

  const passedCount = cases.filter((item) => item.status === "passed").length;
  return {
    runId,
    artifactRoot,
    total: cases.length,
    passed: passedCount,
    failed: cases.length - passedCount,
    cases,
    exitCode: passedCount === cases.length ? 0 : 1,
  };
}
