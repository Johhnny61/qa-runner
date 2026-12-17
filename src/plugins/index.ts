import { PluginRegistry, type QaPlugin } from "../core/pluginRegistry.js";
import { explorerPlugin, MODULE_EXPLORER_ID } from "../modules/explorer.js";
import { matrixPlugin, MODULE_MATRIX_ID } from "../modules/matrix.js";
import { cloudReporterPlugin, REPORTER_CLOUD_ID } from "../reporters/cloudReporterStub.js";
import { htmlReporterPlugin, REPORTER_HTML_ID } from "../reporters/htmlReporter.js";
import { jsonReporterPlugin, REPORTER_JSON_ID } from "../reporters/jsonReporter.js";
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

export const REPORTER_PLUGIN_IDS = [REPORTER_JSON_ID, REPORTER_HTML_ID, REPORTER_CLOUD_ID] as const;

export const REPORTER_PLUGINS: readonly QaPlugin[] = [jsonReporterPlugin, htmlReporterPlugin, cloudReporterPlugin];

export const ALL_PLUGINS: readonly QaPlugin[] = [
  networkGuardPlugin,
  ...PROBE_PLUGINS,
  ...MODULE_PLUGINS,
  ...REPORTER_PLUGINS,
];

/** Builds a fresh registry containing network-guard, probe plugins, modules and reporters. */
export function createPluginRegistry(): PluginRegistry {
  const registry = new PluginRegistry();
  for (const plugin of ALL_PLUGINS) registry.register(plugin);
  return registry;
}

export {
  cloudReporterPlugin,
  explorerPlugin,
  htmlReporterPlugin,
  jsonReporterPlugin,
  matrixPlugin,
  MODULE_EXPLORER_ID,
  MODULE_MATRIX_ID,
  networkGuardPlugin,
  probeConsoleNetPlugin,
  probeLayoutPlugin,
  probeMotionPlugin,
  probeVisualPlugin,
  REPORTER_CLOUD_ID,
  REPORTER_HTML_ID,
  REPORTER_JSON_ID,
};
export * from "../modules/explorer.js";
export * from "../modules/matrix.js";
export * from "./probeConsoleNet.js";
export * from "./probeLayout.js";
export * from "./probeMotion.js";
export * from "./probeVisual.js";
