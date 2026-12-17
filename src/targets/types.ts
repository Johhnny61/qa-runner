import type { TargetConfig, TargetType } from "../contracts/schema.js";

export interface NetworkPolicy {
  readonly allowHosts: readonly string[];
  readonly blockExternal: boolean;
}

export interface TargetLifecycleContext {
  readonly cwd: string;
  readonly signal?: AbortSignal;
}

export interface PreparedTarget {
  readonly baseUrl: string;
  readonly meta?: Readonly<Record<string, unknown>>;
  /** Idempotent teardown for anything prepared here (server process, tunnel, etc.). */
  readonly dispose?: () => Promise<void>;
}

export interface TargetAdapter {
  readonly type: TargetType;
  prepare(target: TargetConfig, context: TargetLifecycleContext): Promise<PreparedTarget>;
  cleanup(target: PreparedTarget | undefined, context: TargetLifecycleContext): Promise<void>;
  defaultNetworkPolicy(target: TargetConfig): NetworkPolicy;
}
