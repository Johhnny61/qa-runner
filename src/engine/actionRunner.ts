import type { Step, TestPlan } from "../contracts/schema.js";
import type { ArtifactStore } from "../core/artifactStore.js";
import type { QaCommand, QaHookContext, QaPlugin, PluginRegistry } from "../core/pluginRegistry.js";
import type { DeviceDriver, DriverCheckResult } from "../drivers/types.js";
import { describeLocator } from "./locatorResolver.js";

export type StepStatus = "passed" | "skipped" | "failed";

export interface StepResult {
  readonly index: number;
  readonly action: Step["action"];
  readonly status: StepStatus;
  readonly message?: string;
  readonly artifact?: string;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly durationMs: number;
}

export interface FlowRunResult {
  readonly flowId: string;
  readonly steps: readonly StepResult[];
  readonly ok: boolean;
  readonly error?: unknown;
}

export interface ActionRunnerOptions {
  readonly driver: DeviceDriver;
  readonly plan: TestPlan;
  readonly baseUrl: string;
  readonly artifacts: ArtifactStore;
  readonly artifactPrefix: string;
  readonly runId: string;
  readonly cwd: string;
  readonly registry?: PluginRegistry;
  readonly plugins?: readonly QaPlugin[];
  readonly hookMeta?: Record<string, unknown>;
}

/** Probe actions can be owned by an optional module plugin; when registered but not selected they SKIP cleanly. */
const ACTION_MODULES: Partial<Record<Step["action"], readonly string[]>> = {
  checkLayout: ["probe-layout"],
  checkMotion: ["probe-motion"],
  checkReducedMotion: ["probe-motion"],
  screenshot: ["probe-visual"],
};

function stepDetail(step: Step): string {
  switch (step.action) {
    case "goto":
      return ` ${step.url}`;
    case "setStorage":
      return ` ${step.area}.${step.key}`;
    case "tap":
    case "assertVisible":
    case "assertHidden":
      return ` ${describeLocator(step.target)}`;
    case "fill":
    case "select":
    case "scrollTo":
    case "waitFor":
    case "assertText":
      return ` ${describeLocator(step.target)}`;
    case "pressKey":
      return ` ${step.key}`;
    case "checkLayout":
    case "checkMotion":
    case "checkReducedMotion":
      return step.target ? ` ${describeLocator(step.target)}` : "";
    case "screenshot":
      return ` ${step.name}`;
    default:
      return "";
  }
}

function resolveNavigationUrl(baseUrl: string, raw: string): string {
  const base = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  return new URL(raw, base).toString();
}

export class ActionRunner {
  private readonly driver: DeviceDriver;
  private readonly plan: TestPlan;
  private readonly baseUrl: string;
  private readonly artifacts: ArtifactStore;
  private readonly artifactPrefix: string;
  private readonly runId: string;
  private readonly cwd: string;
  private readonly registry: PluginRegistry | undefined;
  private readonly plugins: readonly QaPlugin[];
  private readonly hookMeta: Record<string, unknown>;
  private stepLog: string[] = [];

  constructor(options: ActionRunnerOptions) {
    this.driver = options.driver;
    this.plan = options.plan;
    this.baseUrl = options.baseUrl;
    this.artifacts = options.artifacts;
    this.artifactPrefix = options.artifactPrefix;
    this.runId = options.runId;
    this.cwd = options.cwd;
    this.registry = options.registry;
    this.plugins = options.plugins ?? [];
    this.hookMeta = options.hookMeta ?? {};
  }

  private async runHooks(
    hookName: "onBeforeStep" | "onAfterStep" | "onFailure",
    context: QaHookContext,
  ): Promise<void> {
    for (const plugin of this.plugins) {
      const hook = plugin.hooks[hookName];
      if (!hook) continue;
      if (hookName === "onFailure") {
        try {
          await hook(context);
        } catch (error) {
          console.error(`Plugin ${plugin.id} ${hookName} hook failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      } else {
        await hook(context);
      }
    }
  }

  private makeHookContext(step: Step, stepIndex: number, error?: unknown): QaHookContext {
    return {
      runId: this.runId,
      cwd: this.cwd,
      meta: this.hookMeta,
      plan: this.plan,
      step,
      stepIndex,
      ...(error !== undefined ? { error } : {}),
    };
  }

  private actionOwnerIds(action: Step["action"]): string[] {
    const ids = new Set<string>(ACTION_MODULES[action] ?? []);
    if (this.registry) {
      for (const plugin of this.registry.list()) {
        if (plugin.commands?.[action]) ids.add(plugin.id);
      }
    }
    return [...ids];
  }

  private isActionDisabled(step: Step): string | undefined {
    if (!this.registry) return undefined;
    const selected = new Set(this.plugins.map((plugin) => plugin.id));
    for (const id of this.actionOwnerIds(step.action)) {
      if (this.registry.has(id) && !selected.has(id)) return `Module "${id}" is disabled`;
    }
    return undefined;
  }

  private findCommand(action: Step["action"]): { plugin: QaPlugin; command: QaCommand } | undefined {
    for (const plugin of this.plugins) {
      const command = plugin.commands?.[action];
      if (command) return { plugin, command };
    }
    return undefined;
  }

  private async checkResult(check: DriverCheckResult, label: string): Promise<void> {
    if (!check.passed) throw new Error(check.message ?? `${label} failed`);
  }

  private async executeStep(
    step: Step,
    stepIndex: number,
  ): Promise<{ message?: string; artifact?: string; details?: Readonly<Record<string, unknown>> }> {
    const { driver } = this;
    const owner = this.findCommand(step.action);
    if (owner) {
      const outcome = await owner.command(this.makeHookContext(step, stepIndex));
      return {
        ...(outcome?.message !== undefined ? { message: outcome.message } : {}),
        ...(outcome?.artifact !== undefined ? { artifact: outcome.artifact } : {}),
        ...(outcome?.details !== undefined ? { details: outcome.details } : {}),
      };
    }
    switch (step.action) {
      case "goto": {
        const url = resolveNavigationUrl(this.baseUrl, step.url);
        await driver.goto(url);
        return {};
      }
      case "reload":
        await driver.reload();
        return {};
      case "setStorage":
        await driver.setStorage(step.area, step.key, step.value);
        return {};
      case "tap":
        await driver.tap(step.target);
        return {};
      case "fill":
        await driver.fill(step.target, step.value);
        return {};
      case "select":
        await driver.select(step.target, step.value);
        return {};
      case "scrollTo":
        await driver.scrollTo(step.target, step.block ?? "nearest");
        return {};
      case "pressKey":
        await driver.pressKey(step.key, step.target);
        return {};
      case "waitFor": {
        const options = {
          ...(step.state !== undefined ? { state: step.state } : {}),
          ...(step.timeoutMs !== undefined ? { timeoutMs: step.timeoutMs } : {}),
        };
        await driver.waitFor(step.target, options);
        return {};
      }
      case "assertVisible": {
        if (!(await driver.isVisible(step.target))) {
          throw new Error(`assertVisible failed: ${describeLocator(step.target)} is not visible`);
        }
        return {};
      }
      case "assertHidden": {
        if (await driver.isVisible(step.target)) {
          throw new Error(`assertHidden failed: ${describeLocator(step.target)} is visible`);
        }
        return {};
      }
      case "assertText": {
        const actual = await driver.readText(step.target);
        const exact = step.exact ?? false;
        const passed = exact ? actual === step.text : actual.includes(step.text);
        if (!passed) {
          throw new Error(
            `assertText failed for ${describeLocator(step.target)}: expected ${exact ? "exact " : ""}` +
              `${JSON.stringify(step.text)}, got ${JSON.stringify(actual)}`,
          );
        }
        return {};
      }
      case "checkLayout": {
        const options = {
          ...(step.target !== undefined ? { target: step.target } : {}),
          ...(step.checks !== undefined ? { checks: step.checks } : {}),
        };
        const result = await driver.checkLayout(options);
        await this.checkResult(result, "checkLayout");
        return {};
      }
      case "screenshot": {
        const options = {
          ...(step.target !== undefined ? { target: step.target } : {}),
          ...(step.fullPage !== undefined ? { fullPage: step.fullPage } : {}),
        };
        const image = await driver.screenshot(options);
        const key = this.artifacts.getRelativeKey(
          this.artifactPrefix,
          "screenshots",
          `${step.name}.png`,
        );
        await this.artifacts.save(key, image);
        return { artifact: key };
      }
      case "checkMotion": {
        const result = await driver.checkMotion(step.target);
        await this.checkResult(result, "checkMotion");
        return {};
      }
      case "checkReducedMotion": {
        const result = await driver.checkReducedMotion({
          ...(step.target !== undefined ? { target: step.target } : {}),
          ...(step.maxDurationMs !== undefined ? { maxDurationMs: step.maxDurationMs } : {}),
        });
        await this.checkResult(result, "checkReducedMotion");
        return {};
      }
      default: {
        const exhaustive: never = step;
        throw new Error(`Unsupported step action: ${JSON.stringify(exhaustive)}`);
      }
    }
  }

  private async markFailure(error: unknown): Promise<void> {
    try {
      await this.driver.markFailure({ error, stepLog: [...this.stepLog] });
    } catch (markError) {
      console.error(`markFailure failed: ${markError instanceof Error ? markError.message : String(markError)}`);
    }
  }

  async runSteps(steps: readonly Step[], flowId: string): Promise<FlowRunResult> {
    this.stepLog = [];
    this.hookMeta.flowId = flowId;
    const results: StepResult[] = [];

    for (let index = 0; index < steps.length; index += 1) {
      const step = steps[index]!;
      const started = Date.now();
      this.stepLog.push(`${index + 1}. ${step.action}${stepDetail(step)}`);
      this.hookMeta.skipStep = false;
      delete this.hookMeta.skipReason;

      const disabledReason = this.isActionDisabled(step);
      if (disabledReason) {
        results.push({
          index,
          action: step.action,
          status: "skipped",
          message: disabledReason,
          durationMs: Date.now() - started,
        });
        continue;
      }

      this.hookMeta.activeStep = { index, action: step.action };
      try {
        const before = this.makeHookContext(step, index);
        await this.runHooks("onBeforeStep", before);
        if (this.hookMeta.skipStep === true) {
          const reason =
            typeof this.hookMeta.skipReason === "string" ? this.hookMeta.skipReason : "Skipped by plugin hook";
          delete this.hookMeta.skipStep;
          delete this.hookMeta.skipReason;
          delete this.hookMeta.activeStep;
          results.push({
            index,
            action: step.action,
            status: "skipped",
            message: reason,
            durationMs: Date.now() - started,
          });
          continue;
        }

        const outcome = await this.executeStep(step, index);
        await this.runHooks("onAfterStep", this.makeHookContext(step, index));
        this.hookMeta.lastStep = { index, action: step.action };
        delete this.hookMeta.activeStep;
        results.push({
          index,
          action: step.action,
          status: "passed",
          ...(outcome.message !== undefined ? { message: outcome.message } : {}),
          ...(outcome.artifact !== undefined ? { artifact: outcome.artifact } : {}),
          ...(outcome.details !== undefined ? { details: outcome.details } : {}),
          durationMs: Date.now() - started,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.hookMeta.lastStep = { index, action: step.action };
        delete this.hookMeta.activeStep;
        results.push({
          index,
          action: step.action,
          status: "failed",
          message,
          durationMs: Date.now() - started,
        });
        await this.markFailure(error);
        await this.runHooks("onFailure", this.makeHookContext(step, index, error));
        return { flowId, steps: results, ok: false, error };
      }
    }

    return { flowId, steps: results, ok: true };
  }

  getStepLog(): readonly string[] {
    return this.stepLog;
  }
}
