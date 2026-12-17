import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { TestPlanSchema } from "../src/contracts/schema.js";
import {
  computeCompactHash,
  destructiveKeyword,
  DESTRUCTIVE_PATTERNS,
  isDestructiveElement,
} from "../src/modules/explorer.js";
import {
  DEFAULT_MAX_COMBINATIONS,
  generateMatrixPlan,
  generatePairwiseAssignments,
  generatePairwiseTuples,
  MatrixCombinationLimitError,
  verifyPairwiseCoverage,
  type MatrixFactor,
} from "../src/modules/matrix.js";

function fixturePlan() {
  const raw = JSON.parse(readFileSync(resolve(process.cwd(), "fixtures/valid-sample-plan.json"), "utf8"));
  return TestPlanSchema.parse(raw);
}

// 1. Pairwise algorithm covers every pair of factor values without combinatorial explosion.
const factors: MatrixFactor[] = [
  { name: "device", values: ["android-phone", "ios-phone", "desktop", "ipad"] },
  { name: "orientation", values: ["portrait", "landscape"] },
  { name: "colorScheme", values: ["light", "dark"] },
  { name: "reducedMotion", values: ["no-preference", "reduce"] },
  { name: "network", values: ["online", "slow-3g", "offline"] },
  { name: "cpuThrottle", values: ["1", "4"] },
  { name: "locale", values: ["ru-RU", "en-US"] },
  { name: "dataState", values: ["default", "empty", "edge", "loading", "error", "offline"] },
];
const assignments = generatePairwiseAssignments(factors);
const coverage = verifyPairwiseCoverage(factors, assignments);
assert.equal(coverage.missing.length, 0, `pairwise missed: ${coverage.missing.slice(0, 5).join(", ")}`);
assert.equal(coverage.coveredPairs, coverage.totalPairs);
assert.ok(coverage.totalPairs > 50, "expected many pairs");
const fullProduct = factors.reduce((product, factor) => product * factor.values.length, 1);
assert.ok(assignments.length < fullProduct / 10, `pairwise too large: ${assignments.length} vs full ${fullProduct}`);
assert.equal(new Set(assignments.map((item) => item.join(","))).size, assignments.length, "duplicate pairwise rows");
const tuples = generatePairwiseTuples(factors);
assert.equal(tuples.length, assignments.length);
assert.ok(tuples.every((tuple) => tuple.length === factors.length));
console.log(`OK pairwise: ${assignments.length} rows cover ${coverage.totalPairs}/${coverage.totalPairs} pairs (full=${fullProduct})`);

// 2. Smoke defaults to one fast row; full respects hard cap and reports total.
const plan = fixturePlan();
const smoke = generateMatrixPlan(plan);
assert.equal(smoke.strategy, "smoke");
assert.equal(smoke.combinations.length, 1);
assert.equal(smoke.totalRuns, 1);

const pairwisePlan = generateMatrixPlan(plan, { strategy: "pairwise", maxCombinations: 200 });
assert.ok(pairwisePlan.combinations.length > 1);
const planCoverage = verifyPairwiseCoverage(pairwisePlan.factors, pairwisePlan.combinations.map((combo) => [
  pairwisePlan.factors[0]!.values.indexOf(combo.deviceClass),
  pairwisePlan.factors[1]!.values.indexOf(combo.orientationRequested),
  pairwisePlan.factors[2]!.values.indexOf(combo.colorScheme),
  pairwisePlan.factors[3]!.values.indexOf(combo.reducedMotion),
  pairwisePlan.factors[4]!.values.indexOf(combo.network),
  pairwisePlan.factors[5]!.values.indexOf(String(combo.cpuThrottle)),
  pairwisePlan.factors[6]!.values.indexOf(combo.locale ?? ""),
  pairwisePlan.factors[7]!.values.indexOf(combo.timezone ?? ""),
  pairwisePlan.factors[8]!.values.indexOf(combo.dataState),
]));
assert.equal(planCoverage.missing.length, 0, `plan pairwise missed: ${planCoverage.missing.slice(0, 3).join(", ")}`);
const statuses = new Set(pairwisePlan.combinations.map((combo) => combo.status));
assert.ok(statuses.has("NOT_CONFIGURED"), "unconfigured data states must be recorded, not skipped silently");
assert.ok(statuses.has("SKIPPED"), "WebKit cpuThrottle must be marked SKIPPED");
const skippedWebkit = pairwisePlan.combinations.find((combo) => combo.status === "SKIPPED");
assert.ok(skippedWebkit?.statusReason?.includes("SKIPPED"));

const expectedFull = pairwisePlan.factors.reduce((product, factor) => product * factor.values.length, 1);
assert.throws(
  () => generateMatrixPlan(plan, { strategy: "full" }),
  (error: unknown) =>
    error instanceof MatrixCombinationLimitError &&
    error.exitCode === 2 &&
    error.limit === DEFAULT_MAX_COMBINATIONS &&
    error.total === expectedFull,
);
const full = generateMatrixPlan(plan, { strategy: "full", maxCombinations: 5000 });
assert.equal(full.combinations.length, expectedFull);
assert.equal(full.totalRuns, expectedFull);
console.log(`OK matrix strategies: full total=${expectedFull}, default cap=${DEFAULT_MAX_COMBINATIONS} exitCode=2`);

// 3. Data state setup detection: described states READY, missing states NOT_CONFIGURED.
const minimal = TestPlanSchema.parse({
  schemaVersion: 1,
  target: {
    type: "web-url",
    baseUrl: "https://example.test",
    allowHosts: [],
    blockExternal: true,
    mockRoutes: [
      { url: "**/api/items?state=empty", method: "GET", status: 200, body: [] },
      { url: "**/api/items?state=edge", method: "GET", status: 200, body: { name: "x".repeat(150), delta: -5 } },
      { url: "**/api/items?state=loading", method: "GET", status: 200, delayMs: 1200, body: { ok: true } },
      { url: "**/api/items?state=error", method: "GET", status: 502, body: { error: "boom" } },
    ],
  },
  devices: { classes: ["ios-phone"], orientation: "portrait" },
  modules: { enabled: ["matrix"], disabled: [] },
  matrix: {
    colorScheme: ["light"],
    reducedMotion: ["no-preference"],
    orientation: ["portrait"],
    network: ["online"],
    cpuThrottle: [4],
    dataStates: ["default", "empty", "edge", "loading", "error", "offline"],
  },
  steps: [{ action: "goto", url: "/" }],
  globalChecks: {
    consoleErrors: true,
    pageErrors: true,
    failedRequests: true,
    brokenImages: true,
    horizontalOverflow: true,
    minTapTargetPx: 44,
  },
  ignoreConsolePatterns: [],
  flows: [],
});
const minimalMatrix = generateMatrixPlan(minimal, { strategy: "full", maxCombinations: 10 });
assert.equal(minimalMatrix.combinations.length, 6);
assert.ok(minimalMatrix.combinations.every((combo) => combo.status === "SKIPPED"));
const chromeLike = structuredClone(minimal);
chromeLike.devices.classes = ["android-phone"];
chromeLike.matrix.cpuThrottle = [1];
chromeLike.matrix.dataStates = ["default", "empty", "edge", "loading", "error", "offline"];
const chromeMatrix = generateMatrixPlan(chromeLike, { strategy: "full", maxCombinations: 10 });
assert.ok(chromeMatrix.combinations.every((combo) => combo.status === "READY"));
const loadingSetup = chromeMatrix.combinations.find((combo) => combo.dataState === "loading")?.dataStateSetup;
assert.equal(loadingSetup?.mockRoutes?.[0]?.delayMs, 2500, "loading delay normalized to 2-3s");
const missingStatePlan = structuredClone(chromeLike);
missingStatePlan.target.mockRoutes = [];
missingStatePlan.matrix.dataStates = ["empty"];
const missing = generateMatrixPlan(missingStatePlan);
assert.equal(missing.combinations[0]?.status, "NOT_CONFIGURED");
console.log("OK data states: READY / SKIPPED (WebKit) / NOT_CONFIGURED");

// 4. Destructive filter checks all required attributes and can be allowed explicitly.
const destructiveSamples = [
  { text: "Delete account" },
  { ariaLabel: "Удалить запись" },
  { title: "Sign out" },
  { name: "reset-form" },
  { href: "https://example.test/api/logout" },
  { testId: "btn-pay-now" },
  { text: "Clear filters" },
  { text: "Оплатить заказ" },
  { text: "Сбросить фильтр" },
  { text: "Выйти из профиля" },
  { text: "Remove item" },
  { text: "Buy now" },
];
for (const sample of destructiveSamples) {
  assert.equal(isDestructiveElement(sample), true, `expected destructive: ${JSON.stringify(sample)}`);
  assert.equal(isDestructiveElement(sample, { allowDestructive: true }), false);
  assert.ok(destructiveKeyword(sample) !== undefined);
}
for (const pattern of DESTRUCTIVE_PATTERNS) {
  assert.ok(isDestructiveElement({ text: ` ${pattern.toUpperCase()} ` }), `pattern not detected: ${pattern}`);
}
const safeSamples = [
  { text: "Save changes" },
  { ariaLabel: "Open settings" },
  { text: "Показать ещё" },
  { name: "search" },
  { href: "https://example.test/profile" },
  { testId: "btn-continue" },
];
for (const sample of safeSamples) {
  assert.equal(isDestructiveElement(sample), false, `unexpected destructive: ${JSON.stringify(sample)}`);
}
assert.equal(destructiveKeyword({ text: "Удалить" }), "удалить");
assert.notEqual(computeCompactHash("abc"), computeCompactHash("abd"));
assert.equal(computeCompactHash("abc"), computeCompactHash("abc"));
console.log("OK destructive filter + compact hash");
