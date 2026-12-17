export const ENTITLEMENT_TIERS = ["local-free", "pro", "team"] as const;
export type EntitlementTier = (typeof ENTITLEMENT_TIERS)[number];

export type GatedFeature = "cloudUpload" | "aiRepair" | "nativeDrivers";

export interface EntitlementLimits {
  readonly maxDevices: number;
  readonly maxCombinations: number;
  readonly cloudUpload: boolean;
  readonly aiRepair: boolean;
  readonly nativeDrivers: boolean;
}

export interface EntitlementUsage {
  readonly devices: number;
  readonly combinations: number;
}

export interface EntitlementGate {
  readonly tier: EntitlementTier;
  readonly limits: EntitlementLimits;
  allows(feature: GatedFeature): boolean;
  allowsUsage(usage: EntitlementUsage): boolean;
}

/** Local tier: no device/combination caps, native drivers allowed; cloud and AI are gated. */
export const LOCAL_FREE_LIMITS: Readonly<EntitlementLimits> = Object.freeze({
  maxDevices: Number.POSITIVE_INFINITY,
  maxCombinations: Number.POSITIVE_INFINITY,
  cloudUpload: false,
  aiRepair: false,
  nativeDrivers: true,
});

export class LocalEntitlementGate implements EntitlementGate {
  readonly tier: EntitlementTier = "local-free";
  readonly limits: EntitlementLimits = { ...LOCAL_FREE_LIMITS };

  allows(feature: GatedFeature): boolean {
    return this.limits[feature];
  }

  allowsUsage(usage: EntitlementUsage): boolean {
    return usage.devices <= this.limits.maxDevices && usage.combinations <= this.limits.maxCombinations;
  }
}

export function createLocalEntitlementGate(): EntitlementGate {
  return new LocalEntitlementGate();
}
