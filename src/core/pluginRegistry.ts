import { ModuleIdSchema, type Step, type TestPlan } from "../contracts/schema.js";

export const PLUGIN_KINDS = ["guard", "probe", "module", "reporter"] as const;
export type PluginKind = (typeof PLUGIN_KINDS)[number];

export interface QaHookContext {
  readonly runId: string;
  readonly cwd: string;
  readonly meta: Record<string, unknown>;
  readonly plan?: TestPlan;
  readonly step?: Step;
  readonly stepIndex?: number;
  readonly error?: unknown;
}

export type QaHook = (context: QaHookContext) => void | Promise<void>;

export interface QaPluginHooks {
  readonly onBeforeRun?: QaHook;
  readonly onContextCreate?: QaHook;
  readonly onBeforeStep?: QaHook;
  readonly onAfterStep?: QaHook;
  readonly onAfterFlow?: QaHook;
  readonly onFailure?: QaHook;
  readonly onReport?: QaHook;
}

export interface QaCommandResult {
  readonly message?: string;
  readonly artifact?: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export type QaCommand = (context: QaHookContext) => void | QaCommandResult | Promise<void | QaCommandResult>;

export interface QaPlugin {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly kind: PluginKind;
  readonly defaultEnabled: boolean;
  readonly hooks: QaPluginHooks;
  /** Optional step-action handlers owned by this plugin (e.g. probe-layout owns checkLayout). */
  readonly commands?: Partial<Record<Step["action"], QaCommand>>;
}

export interface PluginFilterOptions {
  readonly modules?: readonly string[];
  readonly disableModules?: readonly string[];
}

function normalizeIds(values: readonly string[] | undefined): string[] {
  if (!values) return [];
  return [...new Set(values.flatMap((value) => value.split(",")).map((value) => value.trim()).filter(Boolean))];
}

export class PluginRegistry {
  private readonly plugins = new Map<string, QaPlugin>();

  register(plugin: QaPlugin): this {
    if (!ModuleIdSchema.safeParse(plugin.id).success) throw new Error(`Invalid plugin id: ${plugin.id}`);
    if (!plugin.name.trim() || !plugin.version.trim()) throw new Error(`Plugin ${plugin.id} requires name and version`);
    if (!PLUGIN_KINDS.includes(plugin.kind)) throw new Error(`Plugin ${plugin.id} has unknown kind: ${plugin.kind}`);
    if (this.plugins.has(plugin.id)) throw new Error(`Plugin already registered: ${plugin.id}`);
    this.plugins.set(plugin.id, plugin);
    return this;
  }

  has(id: string): boolean {
    return this.plugins.has(id);
  }

  get(id: string): QaPlugin | undefined {
    return this.plugins.get(id);
  }

  list(): QaPlugin[] {
    return [...this.plugins.values()];
  }

  /** `--modules` is an optional allowlist; `--disable-modules` always wins. */
  filter(options: PluginFilterOptions = {}): QaPlugin[] {
    const allow = normalizeIds(options.modules);
    const deny = new Set(normalizeIds(options.disableModules));
    for (const id of [...allow, ...deny]) {
      if (!this.plugins.has(id)) throw new Error(`Unknown plugin: ${id}`);
    }
    const selected = allow.length > 0
      ? allow.map((id) => this.plugins.get(id)!)
      : this.list().filter((plugin) => plugin.defaultEnabled);
    return selected.filter((plugin) => !deny.has(plugin.id));
  }
}
