import {
  DATA_STATES,
  expandDeviceSelectors,
  type ColorScheme,
  type CpuThrottle,
  type DataState,
  type DeviceClass,
  type MockRoute,
  type NetworkProfile,
  type ReducedMotion,
  type ResolvedOrientation,
  type TestPlan,
} from "../contracts/schema.js";
import type { QaPlugin } from "../core/pluginRegistry.js";
import { getDeviceProfile } from "../drivers/devices.js";

export const MODULE_MATRIX_ID = "module-matrix";
export const DEFAULT_MAX_COMBINATIONS = 60;
export const MATRIX_STRATEGIES = ["smoke", "pairwise", "full"] as const;
export type MatrixStrategy = (typeof MATRIX_STRATEGIES)[number];
export type MatrixCombinationStatus = "READY" | "SKIPPED" | "NOT_CONFIGURED";

export interface DataStateSetup {
  readonly state: DataState;
  readonly configured: boolean;
  readonly source: "builtin" | "mockRoutes" | "localStorage" | "none";
  readonly offline?: boolean;
  readonly mockRoutes?: readonly MockRoute[];
  readonly localStorage?: Readonly<Record<string, string>>;
  readonly detail?: string;
}

export interface MatrixCombination {
  readonly id: string;
  readonly deviceClass: DeviceClass;
  /** Effective orientation used for the device profile (desktop stays fixed). */
  readonly orientation: ResolvedOrientation;
  /** Orientation factor value requested before device capability normalization. */
  readonly orientationRequested: ResolvedOrientation;
  readonly colorScheme: ColorScheme;
  readonly reducedMotion: ReducedMotion;
  readonly network: NetworkProfile;
  readonly cpuThrottle: CpuThrottle;
  readonly locale?: string;
  readonly timezone?: string;
  readonly dataState: DataState;
  readonly status: MatrixCombinationStatus;
  readonly statusReason?: string;
  readonly dataStateSetup?: DataStateSetup;
}

export interface MatrixFactor {
  readonly name: string;
  readonly values: readonly string[];
}

export interface MatrixPlanOptions {
  readonly strategy?: MatrixStrategy;
  readonly maxCombinations?: number;
  readonly states?: readonly DataState[];
}

export interface MatrixPlan {
  readonly strategy: MatrixStrategy;
  readonly combinations: readonly MatrixCombination[];
  readonly totalRuns: number;
  readonly maxCombinations: number;
  readonly skipped: number;
  readonly notConfigured: number;
  readonly factors: readonly MatrixFactor[];
  readonly notes: readonly string[];
}

export class MatrixCombinationLimitError extends Error {
  readonly exitCode = 2;
  readonly total: number;
  readonly limit: number;
  constructor(total: number, limit: number, strategy: MatrixStrategy) {
    super(
      `Matrix ${strategy}: ${total} combinations exceed --max-combinations=${limit}. ` +
        `Raise --max-combinations explicitly to allow them (e.g. --max-combinations ${total}).`,
    );
    this.name = "MatrixCombinationLimitError";
    this.total = total;
    this.limit = limit;
  }
}

function isEmptyBody(body: unknown): boolean {
  if (body === undefined) return false;
  if (body === null) return true;
  if (typeof body === "string") {
    const trimmed = body.trim();
    return trimmed.length === 0 || trimmed === "[]" || trimmed === "{}" || trimmed === "null";
  }
  if (Array.isArray(body)) return body.length === 0;
  if (typeof body === "object") {
    const entries = Object.entries(body as Record<string, unknown>);
    if (entries.length === 0) return true;
    return entries.every(([, value]) =>
      Array.isArray(value) ? value.length === 0 : value === null || value === 0 || value === "" || value === false,
    );
  }
  return false;
}

function hasEdgeCharacteristics(body: unknown): boolean {
  let edge = false;
  const visit = (value: unknown, depth: number): void => {
    if (edge || depth > 6) return;
    if (typeof value === "string") {
      if (value.length >= 120 || /[<>\\\n\t\r]|[\u{1F300}-\u{1FAFF}]/u.test(value)) edge = true;
      return;
    }
    if (typeof value === "number") {
      if (value === 0 || value < 0 || Math.abs(value) >= 1_000_000) edge = true;
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    if (value !== null && typeof value === "object") {
      for (const item of Object.values(value as Record<string, unknown>)) visit(item, depth + 1);
    }
  };
  visit(body, 0);
  return edge;
}

function serializeBody(body: unknown): string {
  if (body === undefined) return "";
  if (typeof body === "string") return body;
  try {
    return JSON.stringify(body) ?? "";
  } catch {
    return "";
  }
}

function hasExplicitStateMarker(body: unknown, token: string): boolean {
  const serialized = serializeBody(body).toLowerCase();
  if (!serialized) return false;
  return (
    serialized.includes(`"state":"${token}"`) ||
    serialized.includes(`"datastate":"${token}"`) ||
    serialized.includes(`"data_state":"${token}"`) ||
    serialized.includes(`"__state":"${token}"`) ||
    serialized.includes(`"qa-state":"${token}"`) ||
    serialized.includes(`state=${token}`)
  );
}

function routeMatchesState(route: MockRoute, state: Exclude<DataState, "default" | "offline">): boolean {
  const token = state.toLowerCase();
  if (route.url.toLowerCase().includes(token)) return true;
  for (const [key, value] of Object.entries(route.headers ?? {})) {
    if (key.toLowerCase().includes(token) || value.toLowerCase().includes(token)) return true;
  }
  if (hasExplicitStateMarker(route.body, token)) return true;
  if (state === "error" && route.status >= 500) return true;
  if (state === "loading" && (route.delayMs ?? 0) >= 2000) return true;
  if (state === "empty" && isEmptyBody(route.body)) return true;
  if (state === "edge" && hasEdgeCharacteristics(route.body)) return true;
  return false;
}

function collectStorageForState(plan: TestPlan, state: DataState): Record<string, string> {
  const token = state.toLowerCase();
  const entries: Record<string, string> = {};
  const steps = [...plan.steps, ...plan.flows.flatMap((flow) => flow.steps)];
  for (const step of steps) {
    if (step.action !== "setStorage") continue;
    const valueLower = step.value.trim().toLowerCase();
    const keyLower = step.key.toLowerCase();
    const explicit = valueLower === token;
    const qualified =
      /(state|scenario|fixture|mock)/.test(keyLower) &&
      (valueLower === `state=${token}` || valueLower === `data-state=${token}` || valueLower.endsWith(`:${token}`));
    if (explicit || qualified) entries[step.key] = step.value;
  }
  return entries;
}

function adjustRoutesForState(routes: readonly MockRoute[], state: DataState): MockRoute[] {
  if (state === "loading") {
    return routes.map((route) => {
      const current = route.delayMs ?? 0;
      const delayMs = current >= 2000 && current <= 3000 ? current : 2500;
      return { ...route, delayMs };
    });
  }
  if (state === "error") {
    const hasServerError = routes.some((route) => route.status >= 500);
    if (hasServerError) return routes.map((route) => ({ ...route }));
    return routes.map((route) => ({
      ...route,
      status: 500,
      body: route.body ?? { error: "QA simulated HTTP 500" },
    }));
  }
  return routes.map((route) => ({ ...route }));
}

/** Resolves whether a data state is described by test-plan.json (mockRoutes / setStorage) or built in. */
export function findDataStateSetup(plan: TestPlan, state: DataState): DataStateSetup {
  if (state === "default") return { state, configured: true, source: "builtin" };
  if (state === "offline") return { state, configured: true, source: "builtin", offline: true };

  const matchedRoutes = plan.target.mockRoutes.filter((route) => routeMatchesState(route, state));
  const storage = collectStorageForState(plan, state);
  const hasStorage = Object.keys(storage).length > 0;
  if (matchedRoutes.length === 0 && !hasStorage) {
    return {
      state,
      configured: false,
      source: "none",
      detail:
        `Data state "${state}" is not described in test-plan.json ` +
        `(add state-scoped mockRoutes, 5xx/delay/empty/edge payloads, or setStorage setup)`,
    };
  }
  const adjusted = adjustRoutesForState(matchedRoutes, state);
  const source: DataStateSetup["source"] = matchedRoutes.length > 0 ? "mockRoutes" : "localStorage";
  return {
    state,
    configured: true,
    source,
    ...(adjusted.length > 0 ? { mockRoutes: adjusted } : {}),
    ...(hasStorage ? { localStorage: storage } : {}),
    ...(state === "loading" ? { detail: "state routes delayed by 2-3s" } : {}),
  };
}

/** State-specific mock routes go first so they win over the plan baseline routes. */
export function mergeMockRoutes(
  baseRoutes: readonly MockRoute[],
  stateRoutes?: readonly MockRoute[],
): MockRoute[] {
  if (!stateRoutes || stateRoutes.length === 0) return [...baseRoutes];
  const signature = (route: MockRoute) =>
    `${route.method}|${route.url}|${route.status}|${JSON.stringify(route.headers ?? {})}|${JSON.stringify(route.body ?? null)}|${route.delayMs ?? 0}`;
  const seen = new Set<string>();
  const merged: MockRoute[] = [];
  for (const route of [...stateRoutes, ...baseRoutes]) {
    const key = signature(route);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(route);
  }
  return merged;
}

function pairKey(fi: number, vi: number, fj: number, vj: number): string {
  return `${fi}:${vi}|${fj}:${vj}`;
}

function lexLess(left: readonly number[], right: readonly number[]): boolean {
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    if (a !== b) return a < b;
  }
  return false;
}

/**
 * Honest greedy all-pairs generator: repeatedly picks the uncovered value pair whose
 * completed assignment covers the most still-uncovered pairs, until every pair is covered.
 * Values are returned as indices into each factor's values array.
 */
export function generatePairwiseAssignments(factors: readonly MatrixFactor[]): number[][] {
  if (factors.length === 0) return [[]];
  const uncovered = new Map<string, { fi: number; vi: number; fj: number; vj: number }>();
  for (let i = 0; i < factors.length; i += 1) {
    const left = factors[i]!;
    for (let j = i + 1; j < factors.length; j += 1) {
      const right = factors[j]!;
      for (let vi = 0; vi < left.values.length; vi += 1) {
        for (let vj = 0; vj < right.values.length; vj += 1) {
          uncovered.set(pairKey(i, vi, j, vj), { fi: i, vi, fj: j, vj });
        }
      }
    }
  }
  if (uncovered.size === 0) return [factors.map(() => 0)];

  const combos: number[][] = [];
  const isUncovered = (i: number, vi: number, j: number, vj: number): boolean => {
    return i < j ? uncovered.has(pairKey(i, vi, j, vj)) : uncovered.has(pairKey(j, vj, i, vi));
  };

  while (uncovered.size > 0) {
    let bestAssignment: number[] | undefined;
    let bestGain = 0;
    const seenCandidates = new Set<string>();

    for (const pair of uncovered.values()) {
      const assignment = new Array<number>(factors.length).fill(0);
      assignment[pair.fi] = pair.vi;
      assignment[pair.fj] = pair.vj;
      const assigned = new Set<number>([pair.fi, pair.fj]);

      for (let k = 0; k < factors.length; k += 1) {
        if (assigned.has(k)) continue;
        const valueCount = factors[k]!.values.length;
        let chosen = 0;
        let chosenScore = -1;
        for (let w = 0; w < valueCount; w += 1) {
          let score = 0;
          for (const m of assigned) {
            if (k < m) {
              if (isUncovered(k, w, m, assignment[m]!)) score += 1;
            } else if (isUncovered(m, assignment[m]!, k, w)) {
              score += 1;
            }
          }
          if (score > chosenScore) {
            chosenScore = score;
            chosen = w;
          }
        }
        assignment[k] = chosen;
        assigned.add(k);
      }

      const candidateKey = assignment.join(",");
      if (seenCandidates.has(candidateKey)) continue;
      seenCandidates.add(candidateKey);

      let gain = 0;
      for (let i = 0; i < factors.length; i += 1) {
        for (let j = i + 1; j < factors.length; j += 1) {
          if (uncovered.has(pairKey(i, assignment[i]!, j, assignment[j]!))) gain += 1;
        }
      }
      if (
        bestAssignment === undefined ||
        gain > bestGain ||
        (gain === bestGain && lexLess(assignment, bestAssignment))
      ) {
        bestAssignment = assignment;
        bestGain = gain;
      }
    }

    if (!bestAssignment || bestGain <= 0) {
      throw new Error("Pairwise generation could not cover remaining factor pairs");
    }
    combos.push(bestAssignment);
    for (let i = 0; i < factors.length; i += 1) {
      for (let j = i + 1; j < factors.length; j += 1) {
        uncovered.delete(pairKey(i, bestAssignment[i]!, j, bestAssignment[j]!));
      }
    }
  }

  verifyPairwiseCoverage(factors, combos);
  return combos;
}

export function generatePairwiseTuples(factors: readonly MatrixFactor[]): string[][] {
  return generatePairwiseAssignments(factors).map((assignment) =>
    assignment.map((valueIndex, factorIndex) => factors[factorIndex]!.values[valueIndex]!),
  );
}

export function verifyPairwiseCoverage(
  factors: readonly MatrixFactor[],
  assignments: readonly (readonly number[])[],
): { totalPairs: number; coveredPairs: number; missing: string[] } {
  const covered = new Set<string>();
  for (const assignment of assignments) {
    for (let i = 0; i < factors.length; i += 1) {
      for (let j = i + 1; j < factors.length; j += 1) {
        covered.add(pairKey(i, assignment[i]!, j, assignment[j]!));
      }
    }
  }
  const missing: string[] = [];
  let totalPairs = 0;
  for (let i = 0; i < factors.length; i += 1) {
    for (let j = i + 1; j < factors.length; j += 1) {
      for (let vi = 0; vi < factors[i]!.values.length; vi += 1) {
        for (let vj = 0; vj < factors[j]!.values.length; vj += 1) {
          totalPairs += 1;
          const key = pairKey(i, vi, j, vj);
          if (!covered.has(key)) {
            missing.push(
              `(${factors[i]!.name}=${factors[i]!.values[vi]}, ${factors[j]!.name}=${factors[j]!.values[vj]})`,
            );
          }
        }
      }
    }
  }
  return { totalPairs, coveredPairs: totalPairs - missing.length, missing };
}

function cartesianAssignments(factors: readonly MatrixFactor[]): number[][] {
  const result: number[][] = [];
  const current = new Array<number>(factors.length).fill(0);
  const walk = (index: number): void => {
    if (index === factors.length) {
      result.push([...current]);
      return;
    }
    const count = factors[index]!.values.length;
    for (let value = 0; value < count; value += 1) {
      current[index] = value;
      walk(index + 1);
    }
  };
  walk(0);
  return result;
}

/** Builds the device (with orientation) x environment factors x data states matrix plan. */
export function generateMatrixPlan(plan: TestPlan, options: MatrixPlanOptions = {}): MatrixPlan {
  const strategy = options.strategy ?? "smoke";
  if (!(MATRIX_STRATEGIES as readonly string[]).includes(strategy)) {
    throw new Error(`Unknown matrix strategy: ${String(strategy)}. Valid: ${MATRIX_STRATEGIES.join(", ")}`);
  }
  const maxCombinations = options.maxCombinations ?? DEFAULT_MAX_COMBINATIONS;
  if (!Number.isInteger(maxCombinations) || maxCombinations < 1) {
    throw new Error(`maxCombinations must be a positive integer, got ${String(maxCombinations)}`);
  }
  const dataStates = options.states && options.states.length > 0 ? [...new Set(options.states)] : [...plan.matrix.dataStates];
  for (const state of dataStates) {
    if (!(DATA_STATES as readonly string[]).includes(state)) {
      throw new Error(`Unknown data state: ${String(state)}. Valid: ${DATA_STATES.join(", ")}`);
    }
  }

  const deviceClasses = expandDeviceSelectors(plan.devices.classes);
  if (deviceClasses.length === 0) throw new Error("No devices selected for matrix");
  const matrixOrientations = [
    ...new Set(
      plan.matrix.orientation.flatMap((value): ResolvedOrientation[] =>
        value === "both" ? ["portrait", "landscape"] : [value],
      ),
    ),
  ];
  if (matrixOrientations.length === 0) matrixOrientations.push("portrait");
  const orientations: readonly ResolvedOrientation[] =
    plan.devices.orientation === "both" ? matrixOrientations : [plan.devices.orientation];

  const factors: MatrixFactor[] = [
    { name: "device", values: deviceClasses },
    { name: "orientation", values: orientations },
    { name: "colorScheme", values: plan.matrix.colorScheme },
    { name: "reducedMotion", values: plan.matrix.reducedMotion },
    { name: "network", values: plan.matrix.network },
    { name: "cpuThrottle", values: plan.matrix.cpuThrottle.map(String) },
    ...(plan.matrix.locale ? [{ name: "locale", values: plan.matrix.locale }] : []),
    ...(plan.matrix.timezone ? [{ name: "timezone", values: plan.matrix.timezone }] : []),
    { name: "dataState", values: dataStates },
  ];

  let assignments: number[][];
  let totalRuns: number;
  if (strategy === "smoke") {
    assignments = [factors.map(() => 0)];
    totalRuns = 1;
  } else if (strategy === "pairwise") {
    assignments = generatePairwiseAssignments(factors);
    totalRuns = assignments.length;
  } else {
    totalRuns = factors.reduce((product, factor) => product * factor.values.length, 1);
    if (totalRuns > maxCombinations) {
      throw new MatrixCombinationLimitError(totalRuns, maxCombinations, strategy);
    }
    assignments = cartesianAssignments(factors);
  }
  if (assignments.length > maxCombinations) {
    throw new MatrixCombinationLimitError(assignments.length, maxCombinations, strategy);
  }

  const factorIndex = new Map(factors.map((factor, index) => [factor.name, index]));
  const setupCache = new Map<DataState, DataStateSetup>();
  const setupFor = (state: DataState): DataStateSetup => {
    const cached = setupCache.get(state);
    if (cached) return cached;
    const setup = findDataStateSetup(plan, state);
    setupCache.set(state, setup);
    return setup;
  };

  const combinations: MatrixCombination[] = assignments.map((assignment, index) => {
    const valueOf = (name: string): string => {
      const fi = factorIndex.get(name);
      if (fi === undefined) throw new Error(`Matrix factor missing: ${name}`);
      return factors[fi]!.values[assignment[fi]!]!;
    };
    const deviceClass = valueOf("device") as DeviceClass;
    const requestedOrientation = valueOf("orientation") as ResolvedOrientation;
    const colorScheme = valueOf("colorScheme") as ColorScheme;
    const reducedMotion = valueOf("reducedMotion") as ReducedMotion;
    const network = valueOf("network") as NetworkProfile;
    const cpuThrottle = Number(valueOf("cpuThrottle")) as CpuThrottle;
    const locale = factorIndex.has("locale") ? valueOf("locale") : undefined;
    const timezone = factorIndex.has("timezone") ? valueOf("timezone") : undefined;
    const dataState = valueOf("dataState") as DataState;
    const profile = getDeviceProfile(deviceClass, requestedOrientation);
    const setup = setupFor(dataState);

    let status: MatrixCombinationStatus = "READY";
    let statusReason: string | undefined;
    if (!setup.configured) {
      status = "NOT_CONFIGURED";
      statusReason = setup.detail ?? `Data state "${dataState}" is not described in test-plan.json`;
    } else if (cpuThrottle > 1 && profile.browserName !== "chromium") {
      status = "SKIPPED";
      statusReason = `cpuThrottle=${cpuThrottle} requires CDP on Chromium; ${profile.browserName} engine marked SKIPPED`;
    }

    return {
      id: `m${index + 1}`,
      deviceClass,
      orientation: profile.orientation,
      orientationRequested: requestedOrientation,
      colorScheme,
      reducedMotion,
      network,
      cpuThrottle,
      ...(locale !== undefined ? { locale } : {}),
      ...(timezone !== undefined ? { timezone } : {}),
      dataState,
      status,
      ...(statusReason !== undefined ? { statusReason } : {}),
      ...(setup.configured ? { dataStateSetup: setup } : {}),
    };
  });

  const skipped = combinations.filter((combo) => combo.status === "SKIPPED").length;
  const notConfigured = combinations.filter((combo) => combo.status === "NOT_CONFIGURED").length;
  const notes: string[] = [];
  if (strategy === "full") notes.push(`Full cartesian product: total runs = ${totalRuns} (max ${maxCombinations})`);
  if (skipped > 0) notes.push(`${skipped} combination(s) marked SKIPPED (WebKit CPU throttling)`);
  if (notConfigured > 0) notes.push(`${notConfigured} combination(s) marked NOT_CONFIGURED (data state not described in plan)`);

  return {
    strategy,
    combinations,
    totalRuns,
    maxCombinations,
    skipped,
    notConfigured,
    factors,
    notes,
  };
}

export function generateMatrixCombinations(
  plan: TestPlan,
  options: MatrixPlanOptions = {},
): MatrixCombination[] {
  return [...generateMatrixPlan(plan, options).combinations];
}

/** Maps a requested data state to the mockRoutes/localStorage overrides applied before a run. */
export function applyDataStateSetup(
  plan: TestPlan,
  state: DataState,
): { setup: DataStateSetup; mockRoutes: MockRoute[] } {
  const setup = findDataStateSetup(plan, state);
  return {
    setup,
    mockRoutes: mergeMockRoutes(plan.target.mockRoutes, setup.configured ? setup.mockRoutes : undefined),
  };
}

export const matrixPlugin: QaPlugin = {
  id: MODULE_MATRIX_ID,
  name: "Matrix combinations (smoke/pairwise/full) and data states",
  version: "0.1.0",
  kind: "module",
  defaultEnabled: true,
  hooks: {},
};
