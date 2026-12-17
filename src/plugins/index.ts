import { PluginRegistry, type QaPlugin } from "../core/pluginRegistry.js";
import { networkGuardPlugin } from "./networkGuard.js";
import { probeConsoleNetPlugin } from "./probeConsoleNet.js";
import { probeLayoutPlugin } from "./probeLayout.js";
import { probeMotionPlugin } from "./probeMotion.js";
import { probeVisualPlugin } from "./probeVisual.js";

export const PROBE_PLUGIN_IDS = [
  "probe-console-net",
  "probe-layout",
  "probe-motion",
  "probe-visual",
] as const;

export const PROBE_PLUGINS: readonly QaPlugin[] = [
  probeConsoleNetPlugin,
  probeLayoutPlugin,
  probeMotionPlugin,
  probeVisualPlugin,
];

export const ALL_PLUGINS: readonly QaPlugin[] = [networkGuardPlugin, ...PROBE_PLUGINS];

/** Builds a fresh registry containing network-guard plus all four independent probe plugins. */
export function createPluginRegistry(): PluginRegistry {
  const registry = new PluginRegistry();
  for (const plugin of ALL_PLUGINS) registry.register(plugin);
  return registry;
}

export { networkGuardPlugin, probeConsoleNetPlugin, probeLayoutPlugin, probeMotionPlugin, probeVisualPlugin };
export * from "./probeConsoleNet.js";
export * from "./probeLayout.js";
export * from "./probeMotion.js";
export * from "./probeVisual.js";
