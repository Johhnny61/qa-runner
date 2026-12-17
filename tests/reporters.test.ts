import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalArtifactStore } from "../src/core/artifactStore.js";
import { createLocalEntitlementGate, type EntitlementGate } from "../src/core/entitlement.js";
import { createPluginRegistry, PROBE_PLUGINS, MODULE_PLUGINS } from "../src/plugins/index.js";
import {
  buildQaReport,
  CLOUD_ENDPOINT_ENV,
  cloudReporterPlugin,
  escapeHtml,
  htmlReporterPlugin,
  isRelativeStoreKey,
  jsonReporterPlugin,
  prepareCloudPayload,
  renderHtmlReport,
  REPORT_HTML_PATH,
  REPORT_JSON_PATH,
  toRelativeArtifactRoot,
  validateReportStructure,
  WEBKIT_LIMITATION_RU,
  writeHtmlReport,
  writeJsonReport,
  type ExplorerMap,
  type QaReport,
  type ReportRunStatus,
  type RunCaseResult,
} from "../src/reporters/index.js";

const XSS = `<script>alert("xss")</script><img src=x onerror="alert(2)">`;
const ATTR_XSS = `"><svg onload=alert(3)>`;

async function main(): Promise<void> {
  const tmp = await mkdtemp(join(tmpdir(), "qa-reporters-test-"));
  const store = new LocalArtifactStore(join(tmp, "qa/.runs"));
  try {
    // Artifacts for failed/motion/visual runs.
    await store.save("run-1/fail-run.webm", Buffer.from("fake-webm-video-bytes"));
    await store.save("run-1/fail-run/failure.png", Buffer.from("fake-png"));
    await store.save("run-1/fail-run/trace.zip", Buffer.from("fake-trace"));
    await store.save(
      "run-1/fail-run/failure.json",
      JSON.stringify({
        label: "fail-run",
        error: XSS,
        diagnostics: {
          consoleErrors: [`console ${XSS}`],
          pageErrors: [`pageerror ${ATTR_XSS}`],
          failedRequests: [{ url: `https://cdn.example.test/${ATTR_XSS}`, method: "GET", failure: "net::ERR_FAILED" }],
          brokenImages: [`https://cdn.example.test/broken.png?${ATTR_XSS}`],
        },
      }),
    );
    await store.save("run-1/motion-run/motion/motion-step-1-mid.png", Buffer.from("midframe"));
    await store.save("run-1/visual-run/screenshots/home.png", Buffer.from("actual"));
    await store.save("run-1/visual-run/diffs/home.diff.png", Buffer.from("diff"));

    const motionDetails = {
      trigger: "tap",
      property: "transform",
      animationCount: 2,
      frameDeltas: [16.7, 18.2, 251.4, 17.1],
      p95FrameMs: 251.4,
      maxFrameMs: 251.4,
      maxFrameThresholdMs: 200,
      horizontalDriftPx: 3.25,
      maxHorizontalDriftPx: 2,
      passed: false,
      start: { t: 10, value: "translateX(0px)", rect: { x: 0, y: 10, width: 100, height: 40, left: 0, right: 100 }, animations: [] },
      mid: { t: 35, value: "translateX(40px)", rect: { x: 40, y: 10, width: 100, height: 40, left: 40, right: 140 }, animations: [] },
      end: { t: 80, value: "translateX(100px)", rect: { x: 100, y: 10, width: 100, height: 40, left: 100, right: 200 }, animations: [] },
      midframeArtifact: "run-1/motion-run/motion/motion-step-1-mid.png",
    };

    const cases: RunCaseResult[] = [
      {
        label: "pass-run",
        flowId: "main",
        deviceClass: "android-phone",
        orientation: "portrait",
        colorScheme: "light",
        dataState: "default",
        status: "passed",
        steps: [
          { index: 0, action: "goto", status: "passed", durationMs: 12, message: "goto ok" },
          {
            index: 1,
            action: "checkLayout",
            status: "passed",
            durationMs: 8,
            message: "WARN: 1 small touch target(s) < 36px (non-fatal)",
            details: { warnings: [{ severity: "warn", message: "WARN: 1 small touch target(s) < 36px (non-fatal)" }] },
          },
        ],
      },
      {
        label: "fail-run",
        flowId: `flow-${XSS}`,
        deviceClass: "ios-phone",
        orientation: "portrait",
        colorScheme: "dark",
        dataState: "error",
        status: "failed",
        error: `checkMotion failed: ${XSS}`,
        reason: `checkMotion failed: ${XSS}`,
        failureDir: "run-1/fail-run",
        video: "run-1/fail-run.webm",
        diagnostics: {
          consoleErrors: [`console ${XSS}`],
          pageErrors: [`pageerror ${ATTR_XSS}`],
          failedRequests: [{ url: `https://cdn.example.test/${ATTR_XSS}`, method: "GET", failure: "net::ERR_FAILED" }],
          brokenImages: [`https://cdn.example.test/broken.png?${ATTR_XSS}`],
        },
        blockedExternal: [
          { url: `https://tracker.example.test/${ATTR_XSS}`, method: "GET", host: "tracker.example.test", resourceType: "script", reason: "external" },
        ],
        steps: [
          {
            index: 0,
            action: "checkMotion",
            status: "failed",
            durationMs: 300,
            message: `checkMotion failed: ${XSS}`,
            artifact: "run-1/motion-run/motion/motion-step-1-mid.png",
            details: motionDetails,
          },
        ],
      },
      {
        label: "visual-run",
        flowId: "main",
        deviceClass: "desktop",
        orientation: "landscape",
        colorScheme: "light",
        dataState: "default",
        status: "passed",
        steps: [
          {
            index: 0,
            action: "screenshot",
            status: "passed",
            durationMs: 45,
            message: "Pixel diff match",
            artifact: "run-1/visual-run/screenshots/home.png",
            details: {
              status: "DIFF",
              screenshot: "run-1/visual-run/screenshots/home.png",
              baseline: "qa/baselines/desktop/light/home.png",
              diffArtifact: "run-1/visual-run/diffs/home.diff.png",
              diff: { diffRatio: 0.0123, changedPixels: 123, totalPixels: 10000, maxDiffRatio: 0.01, dimensionsMatch: true },
            },
          },
          {
            index: 1,
            action: "waitFor",
            status: "skipped",
            durationMs: 0,
            message: "conditional skip",
          },
        ],
      },
      {
        label: "skip-run",
        flowId: "main",
        deviceClass: "ios-phone",
        orientation: "landscape",
        colorScheme: "light",
        dataState: "default",
        status: "SKIPPED",
        reason: "WebKit + cpuThrottle=4: SKIPPED (CDP only)",
        steps: [],
      },
      {
        label: "nc-run",
        flowId: "main",
        deviceClass: "android-phone",
        orientation: "portrait",
        colorScheme: "dark",
        dataState: "empty",
        status: "NOT_CONFIGURED",
        reason: "data state not described in test-plan.json",
        steps: [],
      },
    ];

    const explorer: ExplorerMap & { error?: string } = {
      enabled: true,
      artifact: "run-1/explorer__desktop__landscape__light__default__explore/explorer.json",
      startUrl: "http://localhost:5173/",
      stats: { screens: 1, transitions: 1, actions: 2, skipped: 1, durationMs: 1234, truncated: { depth: false, actions: false, time: false } },
      limits: { maxDepth: 2, maxActions: 25, maxTimeMs: 30000 },
      screens: [
        {
          id: "s1",
          url: "http://localhost:5173/",
          title: `Home ${XSS}`,
          depth: 0,
          dialogs: [],
          activeTabs: ["tab1"],
          headings: [`H1 ${ATTR_XSS}`],
          elements: [
            {
              actionKey: "a1",
              kind: "button",
              label: `Open ${XSS}`,
              tag: "button",
              role: "button",
              testId: "btn-open",
              href: "",
              disabled: false,
              external: false,
            },
          ],
        },
      ],
      transitions: [
        {
          id: "t1",
          from: "s1",
          to: "s1",
          actionKey: "a1",
          kind: "button",
          label: `Open ${XSS}`,
          href: "",
          newState: false,
        },
      ],
      skipped: [
        {
          stateId: "s1",
          url: "http://localhost:5173/",
          actionKey: "logout",
          kind: "button",
          label: `Logout ${XSS}`,
          reason: "destructive",
          detail: `blocked ${ATTR_XSS}`,
        },
      ],
    };

    const plugins = createPluginRegistry().list().map((plugin) => ({
      id: plugin.id,
      name: plugin.name,
      kind: plugin.kind,
      defaultEnabled: plugin.defaultEnabled,
    }));
    const selectedPluginIds = [
      "network-guard",
      ...PROBE_PLUGINS.map((p) => p.id),
      ...MODULE_PLUGINS.map((p) => p.id).filter((id) => id !== "module-explorer"),
      "reporter-json",
      "reporter-html",
    ];

    const report = await buildQaReport({
      cwd: tmp,
      artifactRoot: "qa/.runs",
      runId: "run-1",
      startedAt: "2026-01-02T03:04:05.000Z",
      durationMs: 4567.8,
      target: { type: "web-url", baseUrl: "http://localhost:5173/" },
      cases,
      explorer: {
        ...explorer,
        // ExplorerResult shape expected by buildQaReport (elements array is a superset field, ignored unless set).
        elements: [],
      } as never,
      matrixSummary: {
        strategy: "smoke",
        totalRuns: 5,
        maxCombinations: 60,
        skipped: 1,
        notConfigured: 1,
        notes: [],
      },
      plugins,
      selectedPluginIds,
      disabledModules: ["module-explorer"],
      artifacts: store,
    });

    // 1. Report structure + status normalization + usage.
    const structureErrors = validateReportStructure(report);
    assert.deepEqual(structureErrors, [], `structure errors: ${structureErrors.join("; ")}`);
    assert.equal(report.schemaVersion, 1);
    assert.ok(report.projectId.startsWith("qa-reporters-test-"), `projectId=${report.projectId}`);
    assert.ok(!/[\\/]/.test(report.projectId), "projectId must not contain path separators");
    assert.equal(report.runId, "run-1");
    assert.equal(report.startedAt, "2026-01-02T03:04:05.000Z");
    assert.equal(report.durationMs, 4568);
    assert.deepEqual(
      report.runs.map((run) => run.status),
      ["warn", "failed", "passed", "skipped", "not_configured"] satisfies ReportRunStatus[],
    );
    assert.equal(report.summary.total, 5);
    assert.equal(report.summary.passed, 1);
    assert.equal(report.summary.failed, 1);
    assert.equal(report.summary.warn, 1);
    assert.equal(report.summary.skipped, 1);
    assert.equal(report.summary.notConfigured, 1);
    assert.equal(report.summary.exitCode, 1);
    assert.equal(report.usage.combinationsRun, 3);
    assert.equal(report.usage.actionsExecuted, 4);
    assert.equal(report.usage.videoBytes, Buffer.byteLength("fake-webm-video-bytes"));
    assert.equal(report.usage.screenshotsCount, 3);
    assert.ok(report.engineLimitations.includes(WEBKIT_LIMITATION_RU), "WebKit limitation must be present");
    assert.ok(report.engineLimitations.some((item) => item.includes("WebKit")), "WebKit limitation text expected");
    assert.ok(report.modulesUsed.includes("module-matrix"));
    assert.ok(report.modulesUsed.includes("reporter-json"));
    const explorerModule = report.modules.find((module) => module.id === "module-explorer");
    assert.equal(explorerModule?.enabled, false);
    assert.ok(explorerModule?.reason);
    assert.equal(report.modules.find((module) => module.id === "reporter-cloud")?.enabled, false);
    assert.equal(report.matrix.length, 5);
    assert.deepEqual(report.matrix.map((row) => row.status), ["warn", "failed", "passed", "skipped", "not_configured"]);
    assert.equal(report.matrixStrategy, "smoke");
    assert.equal(report.explorerMap.enabled, true);
    assert.equal(report.explorerMap.screens.length, 1);
    assert.equal(report.explorerMap.transitions.length, 1);
    assert.equal(report.explorerMap.skipped.length, 1);
    assert.ok(report.explorerMap.artifact && isRelativeStoreKey(report.explorerMap.artifact));

    const failedRun = report.runs[1]!;
    assert.equal(failedRun.status, "failed");
    assert.equal(failedRun.artifacts.video, "run-1/fail-run.webm");
    assert.equal(failedRun.artifacts.failureScreenshot, "run-1/fail-run/failure.png");
    assert.equal(failedRun.artifacts.failureJson, "run-1/fail-run/failure.json");
    assert.equal(failedRun.artifacts.trace, "run-1/fail-run/trace.zip");
    assert.equal(failedRun.artifacts.traceCommand, "npx playwright show-trace qa/.runs/run-1/fail-run/trace.zip");
    assert.equal(failedRun.motion.length, 1);
    assert.equal(failedRun.motion[0]!.thresholdMs, 200);
    assert.equal(failedRun.motion[0]!.horizontalDriftPx, 3.25);
    assert.equal(failedRun.motion[0]!.frameDeltas.length, 4);
    assert.equal(failedRun.motion[0]!.midframeArtifact, "run-1/motion-run/motion/motion-step-1-mid.png");
    assert.equal(failedRun.diagnostics?.consoleErrors.length, 1);
    assert.equal(failedRun.blockedExternal.length, 1);
    const visualRun = report.runs[2]!;
    assert.equal(visualRun.visualDiffs.length, 1);
    assert.equal(visualRun.visualDiffs[0]!.status, "DIFF");
    assert.equal(visualRun.visualDiffs[0]!.diff, "run-1/visual-run/diffs/home.diff.png");
    assert.equal(visualRun.visualDiffs[0]!.baseline, "qa/baselines/desktop/light/home.png");

    // All artifact paths in report.json are relative, no absolute user paths or tmp dir.
    const serializedReport = JSON.stringify(report);
    assert.ok(!serializedReport.includes(tmp), "report JSON must not contain absolute tmp path");
    assert.ok(!serializedReport.includes("/Users/"), "report JSON must not contain absolute user paths");
    assert.equal(toRelativeArtifactRoot(tmp, join(tmp, "qa/.runs")), "qa/.runs");
    assert.equal(toRelativeArtifactRoot(tmp, "/somewhere/else/runs"), "runs");
    assert.equal(isRelativeStoreKey("run-1/fail-run/trace.zip"), true);
    assert.equal(isRelativeStoreKey("/abs/trace.zip"), false);
    assert.equal(isRelativeStoreKey("../escape.zip"), false);

    // 2. JSON reporter writes latest/report.json + run copy + index.
    const jsonResult = await writeJsonReport(store, report);
    assert.equal(jsonResult.latestReport, REPORT_JSON_PATH);
    assert.equal(jsonResult.runReport, "run-1/report.json");
    assert.equal(jsonResult.index, "index.json");
    const latestJsonRaw = await readFile(join(tmp, "qa/.runs/latest/report.json"), "utf8");
    assert.ok(latestJsonRaw.includes('"schemaVersion": 1'));
    const parsedJson = JSON.parse(latestJsonRaw) as QaReport;
    assert.equal(parsedJson.runId, "run-1");
    assert.equal(parsedJson.runs.length, 5);
    assert.ok(!latestJsonRaw.includes(tmp), "latest report.json must stay relative");
    const indexAfterFirst = JSON.parse(await readFile(join(tmp, "qa/.runs/index.json"), "utf8"));
    assert.equal(indexAfterFirst.schemaVersion, 1);
    assert.equal(indexAfterFirst.runs.length, 1);
    assert.equal(indexAfterFirst.runs[0].reportHtml, "run-1/report.html");
    assert.equal(indexAfterFirst.runs[0].latestReportHtml, "latest/report.html");
    await writeJsonReport(store, report);
    const indexAfterSecond = JSON.parse(await readFile(join(tmp, "qa/.runs/index.json"), "utf8"));
    assert.equal(indexAfterSecond.runs.length, 1, "index must upsert by runId");
    const secondReport: QaReport = { ...report, runId: "run-2", startedAt: "2026-01-03T00:00:00.000Z" };
    await writeJsonReport(store, secondReport);
    const indexAfterThird = JSON.parse(await readFile(join(tmp, "qa/.runs/index.json"), "utf8"));
    assert.deepEqual(indexAfterThird.runs.map((entry: { runId: string }) => entry.runId), ["run-1", "run-2"]);

    // 3. HTML reporter writes self-contained static HTML.
    const htmlResult = await writeHtmlReport(store, report);
    assert.equal(htmlResult.latestHtml, REPORT_HTML_PATH);
    assert.equal(htmlResult.runHtml, "run-1/report.html");
    const html = await readFile(join(tmp, "qa/.runs/latest/report.html"), "utf8");
    const runHtml = await readFile(join(tmp, "qa/.runs/run-1/report.html"), "utf8");
    assert.ok(runHtml.includes("<!doctype html>"));
    assert.ok(html.includes("<!doctype html>"));
    assert.ok(!/<script[^>]+src=/i.test(html), "no external scripts allowed");
    assert.ok(!/<link[^>]+href=["']https?:/i.test(html), "no CDN links allowed");
    assert.ok(!/src=["']https?:/i.test(html), "no external media URLs allowed");
    assert.ok(html.includes("<style>") && html.includes("<script>"));
    assert.ok(html.includes("WebKit"), "engine limitations banner expected");

    // XSS: raw payloads must never appear, escaped variants must.
    assert.ok(!html.includes("<script>alert(\"xss\")</script>"), "unescaped script tag leaked");
    assert.ok(!html.includes("<img src=x onerror="), "unescaped img payload leaked");
    assert.ok(!html.includes("<svg onload="), "unescaped svg payload leaked");
    assert.ok(html.includes(escapeHtml(XSS)), "escaped XSS payload expected");
    assert.ok(html.includes(escapeHtml(ATTR_XSS)), "escaped attribute payload expected");
    assert.equal(escapeHtml(`<&>"'`), "&lt;&amp;&gt;&quot;&#39;");
    assert.ok(!html.includes(tmp), "HTML must not contain absolute tmp path");
    assert.ok(!html.includes("/Users/"), "HTML must not contain absolute user paths");

    // Filters + data attributes + statuses.
    for (const key of ["device", "orientation", "theme", "state", "status"]) {
      assert.ok(html.includes(`data-matrix-filter="${key}"`), `missing filter ${key}`);
    }
    for (const status of ["passed", "failed", "warn", "skipped", "not_configured"]) {
      assert.ok(html.includes(`<option value="${status}">${status}</option>`), `missing status option ${status}`);
      assert.ok(html.includes(`data-status="${status}"`), `missing matrix row status ${status}`);
    }
    assert.ok(html.includes('data-device="ios-phone"'));
    assert.ok(html.includes('data-orientation="portrait"'));
    assert.ok(html.includes('data-theme="dark"'));
    assert.ok(html.includes('data-state="error"'));
    assert.ok(html.includes("matrix-visible-count"));

    // Engine limitations, modules active/disabled, usage.
    assert.ok(html.includes("Ограничения движков"));
    assert.ok(html.includes("module-explorer"));
    assert.ok(html.includes("disabled"));
    assert.ok(html.includes("combinationsRun"));
    assert.ok(html.includes("videoBytes"));
    assert.ok(html.includes("screenshotsCount"));
    assert.ok(html.includes("actionsExecuted"));

    // Motion SVG chart + samples + drift + midframe.
    assert.ok(html.includes("<svg"), "SVG chart expected");
    assert.ok(html.includes("<polyline"), "frameDeltas polyline expected");
    assert.ok(html.includes("chart-threshold"), "threshold line expected");
    assert.ok(html.includes("порог 200 мс"));
    assert.ok(html.includes("start") && html.includes("mid") && html.includes("end"));
    assert.ok(html.includes("horizontalDriftPx"));
    assert.ok(html.includes("3.25"));
    assert.ok(html.includes('src="../run-1/motion-run/motion/motion-step-1-mid.png"'), "relative midframe src expected");

    // Explorer map.
    assert.ok(html.includes("Карта автообхода"));
    assert.ok(html.includes("destructive"));
    assert.ok(html.includes("btn-open"));

    // Visual diff Эталон / Новый / Diff switcher + relative baseline/actual/diff images.
    assert.ok(html.includes(">Эталон<") && html.includes(">Новый<") && html.includes(">Diff<"));
    assert.ok(html.includes('data-diff-view="baseline"'));
    assert.ok(html.includes('data-diff-view="actual"'));
    assert.ok(html.includes('data-diff-view="diff"'));
    assert.ok(html.includes('src="../../baselines/desktop/light/home.png"'), "relative baseline href expected");
    assert.ok(html.includes('src="../run-1/visual-run/screenshots/home.png"'), "relative actual screenshot expected");
    assert.ok(html.includes('src="../run-1/visual-run/diffs/home.diff.png"'), "relative diff image expected");
    assert.ok(html.includes("1.230%"));

    // Failed run artifacts + exact trace command + video controls + relative paths.
    assert.ok(html.includes("<video controls"), "embedded video controls expected");
    assert.ok(html.includes('src="../run-1/fail-run.webm"'), "relative video src expected");
    assert.ok(html.includes('src="../run-1/fail-run/failure.png"'), "failure.png expected");
    assert.ok(html.includes("npx playwright show-trace qa/.runs/run-1/fail-run/trace.zip"));
    assert.ok(html.includes("blockedExternal"));
    assert.ok(html.includes("tracker.example.test"));
    assert.ok(html.includes("consoleErrors"));
    assert.ok(html.includes("failedRequests"));
    // Run-local report resolves assets without leaving the run directory.
    assert.ok(runHtml.includes('src="fail-run.webm"'));
    assert.ok(runHtml.includes('src="../../baselines/desktop/light/home.png"'));
    // Explorer JSON link for latest vs run copy.
    assert.ok(html.includes('href="../run-1/explorer__desktop__landscape__light__default__explore/explorer.json"'));
    assert.ok(runHtml.includes('href="explorer__desktop__landscape__light__default__explore/explorer.json"'));

    // 4. Explorer disabled UI and missing-data fallbacks.
    const minimal: QaReport = {
      ...report,
      runs: [],
      matrix: [],
      summary: { total: 0, passed: 0, failed: 0, warn: 0, skipped: 0, notConfigured: 0, exitCode: 0 },
      explorerMap: { enabled: false, screens: [], transitions: [], skipped: [] },
    };
    const minimalHtml = renderHtmlReport(minimal);
    assert.ok(minimalHtml.includes("--explore"));
    assert.ok(!minimalHtml.includes("<video controls"));
    assert.throws(() => renderHtmlReport({ ...minimal, schemaVersion: 2 as never }), /Unsupported report schemaVersion/);

    // 5. Cloud reporter stub: payload prep only, entitlement gate + endpoint message.
    const localGate = createLocalEntitlementGate();
    assert.equal(localGate.allows("cloudUpload"), false);
    const localPrepared = prepareCloudPayload(report, { endpoint: "", gate: localGate, now: new Date("2026-01-02T00:00:00.000Z") });
    assert.equal(localPrepared.cloudUploadAllowed, false);
    assert.equal(localPrepared.endpointConfigured, false);
    assert.ok(localPrepared.message.includes("entitlement.cloudUpload=false"));
    assert.ok(localPrepared.message.includes(CLOUD_ENDPOINT_ENV));
    assert.ok(localPrepared.message.includes("отправка не выполнялась"));
    assert.equal(localPrepared.payload.kind, "qa-cloud-upload-request");
    assert.equal(localPrepared.payload.schemaVersion, 1);
    assert.equal(localPrepared.payload.report.runId, "run-1");

    const proGate: EntitlementGate = {
      tier: "pro",
      limits: { maxDevices: Infinity, maxCombinations: Infinity, cloudUpload: true, aiRepair: true, nativeDrivers: true },
      allows: (feature) => feature === "cloudUpload",
      allowsUsage: () => true,
    };
    const proNoEndpoint = prepareCloudPayload(report, { endpoint: "", gate: proGate });
    assert.equal(proNoEndpoint.cloudUploadAllowed, true);
    assert.equal(proNoEndpoint.endpointConfigured, false);
    assert.ok(proNoEndpoint.message.includes(`${CLOUD_ENDPOINT_ENV} не настроен`));
    const proWithEndpoint = prepareCloudPayload(report, { endpoint: "https://cloud.example.test/upload", gate: proGate });
    assert.equal(proWithEndpoint.cloudUploadAllowed, true);
    assert.equal(proWithEndpoint.endpointConfigured, true);
    assert.ok(proWithEndpoint.message.includes("stub"));
    assert.ok(proWithEndpoint.message.includes("отправка не выполнялась"));

    // 6. Plugin metadata + registry wiring.
    assert.equal(jsonReporterPlugin.id, "reporter-json");
    assert.equal(jsonReporterPlugin.kind, "reporter");
    assert.equal(jsonReporterPlugin.defaultEnabled, true);
    assert.equal(htmlReporterPlugin.id, "reporter-html");
    assert.equal(htmlReporterPlugin.kind, "reporter");
    assert.equal(htmlReporterPlugin.defaultEnabled, true);
    assert.equal(cloudReporterPlugin.id, "reporter-cloud");
    assert.equal(cloudReporterPlugin.kind, "reporter");
    assert.equal(cloudReporterPlugin.defaultEnabled, false);
    const registry = createPluginRegistry();
    assert.deepEqual(registry.filter().map((plugin) => plugin.id).sort(), [
      "module-matrix",
      "network-guard",
      "probe-console-net",
      "probe-layout",
      "probe-motion",
      "probe-visual",
      "reporter-html",
      "reporter-json",
    ]);
    assert.ok(!registry.filter().some((plugin) => plugin.id === "reporter-cloud"));
    assert.ok(registry.filter({ modules: ["reporter-cloud"] }).some((plugin) => plugin.id === "reporter-cloud"));

    console.log("OK reporters: structure, relative paths, XSS escaping, filters/chart/diff/failure HTML, cloud stub");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
