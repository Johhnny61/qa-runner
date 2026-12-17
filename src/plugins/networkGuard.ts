import { setTimeout as delay } from "node:timers/promises";
import type { Page, Route } from "@playwright/test";
import type { MockRoute } from "../contracts/schema.js";
import type { QaPlugin } from "../core/pluginRegistry.js";
import type { NetworkPolicy } from "../targets/types.js";

export interface BlockedExternalRequest {
  readonly url: string;
  readonly method: string;
  readonly host: string;
  readonly resourceType: string;
  readonly reason: "external";
}

export interface NetworkGuardOptions {
  readonly policy: NetworkPolicy;
  readonly mockRoutes?: readonly MockRoute[];
  readonly blockedExternal?: BlockedExternalRequest[];
  readonly maxBlockedRecords?: number;
}

export interface NetworkGuardState {
  readonly installed: boolean;
  readonly blockedExternal: readonly BlockedExternalRequest[];
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const MAX_BLOCKED_RECORDS = 500;

function normalizeAllowHost(value: string): string {
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return "";
  if (trimmed.startsWith("*.")) return trimmed;
  if (trimmed.includes("://")) {
    try {
      return new URL(trimmed).hostname.toLowerCase();
    } catch {
      return "";
    }
  }
  try {
    return new URL(`http://${trimmed}`).hostname.toLowerCase();
  } catch {
    return trimmed.split(":")[0] ?? trimmed;
  }
}

export function isHostAllowed(hostname: string, policy: NetworkPolicy): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (LOOPBACK_HOSTS.has(host) || LOOPBACK_HOSTS.has(`[${host}]`)) return true;
  for (const raw of policy.allowHosts) {
    const allowed = normalizeAllowHost(raw).replace(/^\[|\]$/g, "");
    if (!allowed) continue;
    if (allowed.startsWith("*.")) {
      const suffix = allowed.slice(1);
      if (host.endsWith(suffix) || host === allowed.slice(2)) return true;
    } else if (allowed.startsWith(".")) {
      if (host === allowed.slice(1) || host.endsWith(allowed)) return true;
    } else if (host === allowed) {
      return true;
    }
  }
  return false;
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
  const parsed = new URL(url);
  if (pattern.startsWith("/")) return parsed.pathname === pattern || parsed.pathname.startsWith(`${pattern}/`);
  if (pattern.includes("*") || pattern.includes("?")) {
    return globToRegExp(pattern).test(url) || globToRegExp(pattern).test(parsed.pathname);
  }
  return url === pattern || url.startsWith(`${pattern}?`) || parsed.pathname === pattern;
}

function findMockRoute(routes: readonly MockRoute[], method: string, url: string): MockRoute | undefined {
  return routes.find((route) => route.method === method && matchesMockUrl(route.url, url));
}

function mockBody(route: MockRoute): string {
  if (route.body === undefined) return "";
  if (typeof route.body === "string") return route.body;
  return JSON.stringify(route.body);
}

async function fulfillMock(route: Route, mock: MockRoute): Promise<void> {
  if (mock.delayMs && mock.delayMs > 0) await delay(mock.delayMs);
  const body = mockBody(mock);
  const headers = { ...(mock.headers ?? {}) };
  if (body && !Object.keys(headers).some((key) => key.toLowerCase() === "content-type")) {
    headers["content-type"] = "application/json; charset=utf-8";
  }
  await route.fulfill({
    status: mock.status,
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    body,
  });
}

/** Installs a default-deny route guard. Blocked requests are recorded, never reported as test failures. */
export async function installNetworkGuard(page: Page, options: NetworkGuardOptions): Promise<NetworkGuardState> {
  const policy = options.policy;
  const mockRoutes = options.mockRoutes ?? [];
  const blocked = options.blockedExternal ?? [];
  const limit = options.maxBlockedRecords ?? MAX_BLOCKED_RECORDS;
  if (!policy.blockExternal && mockRoutes.length === 0) {
    return { installed: false, blockedExternal: blocked };
  }

  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = request.url();
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      await route.continue();
      return;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      await route.continue();
      return;
    }

    const mock = findMockRoute(mockRoutes, request.method(), url);
    if (mock) {
      await fulfillMock(route, mock);
      return;
    }

    if (policy.blockExternal && !isHostAllowed(parsed.hostname, policy)) {
      if (blocked.length < limit) {
        blocked.push({
          url,
          method: request.method(),
          host: parsed.hostname,
          resourceType: request.resourceType(),
          reason: "external",
        });
      }
      await route.abort("blockedbyclient");
      return;
    }

    await route.continue();
  });

  return { installed: true, blockedExternal: blocked };
}

export function blockedExternalFromContext(meta: Record<string, unknown>): BlockedExternalRequest[] {
  const value = meta.blockedExternal;
  return Array.isArray(value) ? (value as BlockedExternalRequest[]) : [];
}

/**
 * Guard plugin. The Playwright driver puts `page`, `networkPolicy`, `mockRoutes` and a shared
 * `blockedExternal` array into hook meta; this plugin installs the route handler before navigation.
 */
export const networkGuardPlugin: QaPlugin = {
  id: "network-guard",
  name: "Default-deny network guard",
  version: "0.1.0",
  kind: "guard",
  defaultEnabled: true,
  hooks: {
    onContextCreate: async (context) => {
      const page = context.meta.page as Page | undefined;
      if (!page || context.meta.networkGuardInstalled === true) return;
      const policy = (context.meta.networkPolicy as NetworkPolicy | undefined) ?? {
        allowHosts: context.plan?.target.allowHosts ?? [],
        blockExternal: context.plan?.target.blockExternal ?? true,
      };
      const mockRoutes =
        (context.meta.mockRoutes as readonly MockRoute[] | undefined) ?? context.plan?.target.mockRoutes ?? [];
      const blocked = blockedExternalFromContext(context.meta);
      context.meta.blockedExternal = blocked;
      await installNetworkGuard(page, { policy, mockRoutes, blockedExternal: blocked });
      context.meta.networkGuardInstalled = true;
    },
  },
};
