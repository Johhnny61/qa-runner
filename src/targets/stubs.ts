import type { TargetConfig, TargetType } from "../contracts/schema.js";
import type { NetworkPolicy, PreparedTarget, TargetAdapter, TargetLifecycleContext } from "./types.js";

export const STUB_TARGET_TYPES = ["ios-native", "android-native", "desktop-app"] as const;
export type StubTargetType = (typeof STUB_TARGET_TYPES)[number];

export class NotImplementedTargetError extends Error {
  readonly code = "NOT_IMPLEMENTED";
  readonly targetType: StubTargetType;

  constructor(targetType: StubTargetType) {
    super(
      `Target type "${targetType}" is not implemented yet (NOT_IMPLEMENTED). ` +
        "Native app testing needs the future Appium/Maestro driver (driver-appium or driver-maestro), " +
        "which will arrive in a later part; use vite-pwa or web-url for now.",
    );
    this.name = "NotImplementedTargetError";
    this.targetType = targetType;
  }
}

export function isStubTargetType(type: TargetType): type is StubTargetType {
  return (STUB_TARGET_TYPES as readonly string[]).includes(type);
}

export class StubTarget implements TargetAdapter {
  readonly type: StubTargetType;

  constructor(type: StubTargetType) {
    this.type = type;
  }

  async prepare(_target: TargetConfig, _context: TargetLifecycleContext): Promise<PreparedTarget> {
    throw new NotImplementedTargetError(this.type);
  }

  async cleanup(_prepared: PreparedTarget | undefined): Promise<void> {
    // Nothing was started.
  }

  defaultNetworkPolicy(_target: TargetConfig): NetworkPolicy {
    return { allowHosts: [], blockExternal: true };
  }
}

/** Registry of empty adapters: every native/desktop type fails loudly with NOT_IMPLEMENTED. */
export const TARGET_STUB_REGISTRY: Readonly<Record<StubTargetType, () => TargetAdapter>> = {
  "ios-native": () => new StubTarget("ios-native"),
  "android-native": () => new StubTarget("android-native"),
  "desktop-app": () => new StubTarget("desktop-app"),
};

export function createStubTarget(type: StubTargetType): TargetAdapter {
  return TARGET_STUB_REGISTRY[type]();
}
