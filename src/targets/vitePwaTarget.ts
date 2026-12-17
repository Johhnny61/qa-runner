import type { TargetConfig } from "../contracts/schema.js";
import { ServerManager } from "./serverManager.js";
import type { NetworkPolicy, PreparedTarget, TargetAdapter, TargetLifecycleContext } from "./types.js";

/** Local PWA/Vite target: reuse an already-running baseUrl or spawn serverCommand and always stop it. */
export class VitePwaTarget implements TargetAdapter {
  readonly type = "vite-pwa" as const;
  private readonly servers = new ServerManager();

  async prepare(target: TargetConfig, context: TargetLifecycleContext): Promise<PreparedTarget> {
    const handle = await this.servers.ensure(target, context);
    return {
      baseUrl: handle.baseUrl,
      meta: { reused: handle.reused, kind: "vite-pwa" },
      dispose: () => handle.stop(),
    };
  }

  async cleanup(prepared: PreparedTarget | undefined): Promise<void> {
    try {
      await prepared?.dispose?.();
    } finally {
      await this.servers.stopAll();
    }
  }

  defaultNetworkPolicy(target: TargetConfig): NetworkPolicy {
    return {
      allowHosts: [...target.allowHosts],
      // Local PWA runs must never reach real external DB/API hosts, even if blockExternal was set false.
      blockExternal: true,
    };
  }
}
