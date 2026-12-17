import type { TargetConfig } from "../contracts/schema.js";
import { normalizeBaseUrl } from "./serverManager.js";
import type { NetworkPolicy, PreparedTarget, TargetAdapter, TargetLifecycleContext } from "./types.js";

/** Live site target: never starts a server; the site origin is always allowed by the network guard. */
export class WebUrlTarget implements TargetAdapter {
  readonly type = "web-url" as const;

  async prepare(target: TargetConfig, _context: TargetLifecycleContext): Promise<PreparedTarget> {
    const baseUrl = normalizeBaseUrl(target.baseUrl);
    return {
      baseUrl,
      meta: { kind: "web-url", origin: new URL(baseUrl).origin },
    };
  }

  async cleanup(_prepared: PreparedTarget | undefined): Promise<void> {
    // Nothing was started.
  }

  defaultNetworkPolicy(target: TargetConfig): NetworkPolicy {
    const origin = new URL(normalizeBaseUrl(target.baseUrl));
    return {
      allowHosts: [origin.hostname, ...target.allowHosts],
      blockExternal: target.blockExternal ?? true,
    };
  }
}
