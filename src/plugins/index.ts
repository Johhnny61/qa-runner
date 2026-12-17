import { PluginRegistry, type QaPlugin } from "../core/pluginRegistry.js";
import { explorerPlugin, MODULE_EXPLORER_ID } from "../modules/explorer.js";
import { matrixPlugin, MODULE_MATRIX_ID } from "../modules/matrix.js";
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

export const MODULE_PLUGIN_IDS = [MODULE_MATRIX_ID, MODULE_EXPLORER_ID] as const;

export const MODULE_PLUGINS: readonly QaPlugin[] = [matrixPlugin, explorerPlugin];

export const ALL_PLUGINS: readonly QaPlugin[] = [networkGuardPlugin, ...PROBE_PLUGINS, ...MODULE_PLUGINS];

/** Builds a fresh registry containing network-guard, four probe plugins and the matrix/explorer modules. */
export function createPluginRegistry(): PluginRegistry {
  const registry = new PluginRegistry();
  for (const plugin of ALL_PLUGINS) registry.register(plugin);
  return registry;
}

export {
  explorerPlugin,
  matrixPlugin,
  MODULE_EXPLORER_ID,
  MODULE_MATRIX_ID,
  networkGuardPlugin,
  probeConsoleNetPlugin,
  probeLayoutPlugin,
  probeMotionPlugin,
  probeVisualPlugin,
};
export * from "../modules/explorer.js";
export * from "../modules/matrix.js";
export * from "./probeConsoleNet.js";
export * from "./probeLayout.js";
export * from "./probeMotion.js";
export * from "./probeVisual.js";
