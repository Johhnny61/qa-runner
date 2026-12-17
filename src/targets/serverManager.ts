import { spawn, type ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import type { TargetConfig } from "../contracts/schema.js";
import type { TargetLifecycleContext } from "./types.js";

export interface ServerHandle {
  readonly baseUrl: string;
  readonly reused: boolean;
  stop(): Promise<void>;
}

export interface ServerManagerOptions {
  readonly readinessTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly shutdownTimeoutMs?: number;
}

const DEFAULT_READY_TIMEOUT_MS = 60_000;
const DEFAULT_POLL_INTERVAL_MS = 250;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;

export function normalizeBaseUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Target baseUrl must be http(s): ${baseUrl}`);
  }
  url.hash = "";
  return url.toString().replace(/\/$/, "");
}

export function targetHost(baseUrl: string): string {
  return new URL(baseUrl).hostname.toLowerCase();
}

async function probe(baseUrl: string, signal?: AbortSignal): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1_500);
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    await fetch(baseUrl, { method: "GET", redirect: "manual", signal: controller.signal });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

export async function isServerReady(baseUrl: string, signal?: AbortSignal): Promise<boolean> {
  return probe(baseUrl, signal);
}

function stopProcess(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      resolve();
    };
    child.once("exit", finish);
    const killTimer = setTimeout(() => {
      try {
        if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        // Process already gone.
      }
      finish();
    }, timeoutMs);
    try {
      if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGTERM");
      else child.kill("SIGTERM");
    } catch {
      finish();
    }
  });
}

export class ServerManager {
  private readonly handles = new Map<string, ServerHandle>();
  private readonly readinessTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly shutdownTimeoutMs: number;

  constructor(options: ServerManagerOptions = {}) {
    this.readinessTimeoutMs = options.readinessTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  }

  async ensure(target: TargetConfig, context: TargetLifecycleContext): Promise<ServerHandle> {
    const baseUrl = normalizeBaseUrl(target.baseUrl);
    const existing = this.handles.get(baseUrl);
    if (existing) return existing;

    if (await probe(baseUrl, context.signal)) {
      const handle: ServerHandle = { baseUrl, reused: true, stop: async () => {} };
      this.handles.set(baseUrl, handle);
      return handle;
    }

    if (!target.serverCommand) {
      throw new Error(
        `Target ${baseUrl} is not reachable and target.serverCommand is empty; start it yourself or add a server command`,
      );
    }

    const output: string[] = [];
    const child = spawn(target.serverCommand, {
      cwd: context.cwd,
      shell: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, BROWSER: "none", CI: "1" },
    });
    const remember = (chunk: Buffer) => {
      output.push(chunk.toString("utf8"));
      if (output.length > 40) output.splice(0, output.length - 40);
    };
    child.stdout?.on("data", remember);
    child.stderr?.on("data", remember);

    let exited = false;
    child.once("exit", () => {
      exited = true;
    });

    const stop = async () => {
      const handle = this.handles.get(baseUrl);
      this.handles.delete(baseUrl);
      if (handle && handle.reused) return;
      await stopProcess(child, this.shutdownTimeoutMs);
    };
    const handle: ServerHandle = { baseUrl, reused: false, stop };
    this.handles.set(baseUrl, handle);

    const startedAt = Date.now();
    try {
      while (Date.now() - startedAt < this.readinessTimeoutMs) {
        if (context.signal?.aborted) throw new Error("Target server start was aborted");
        if (exited) throw new Error(`Target server exited before becoming ready: ${baseUrl}`);
        if (await probe(baseUrl, context.signal)) return handle;
        await delay(this.pollIntervalMs);
      }
      throw new Error(
        `Target server did not become ready in ${this.readinessTimeoutMs}ms: ${baseUrl}` +
          (output.length > 0 ? `\n${output.join("").trim().split("\n").slice(-15).join("\n")}` : ""),
      );
    } catch (error) {
      await stop();
      throw error;
    }
  }

  async stopAll(): Promise<void> {
    const handles = [...this.handles.values()].reverse();
    this.handles.clear();
    for (const handle of handles) {
      try {
        await handle.stop();
      } catch {
        // Keep stopping the rest; the runner reports the primary error.
      }
    }
  }
}
