import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { LocalArtifactStore } from "../src/core/artifactStore.js";
import {
  detectProject,
  findDefaultPlanPath,
  initProject,
  loadProjectConfig,
  resolveRunOverrides,
} from "../src/projectConfig.js";
import { buildPrompt, readFailedRunsSummary, resolvePackageRoot } from "../src/prompts.js";
import {
  buildCopyForAiPrompt,
  buildQaReport,
  renderHtmlReport,
  type RunCaseResult,
} from "../src/reporters/index.js";

const MARKDOWN_CHARS = /[#*`]/;

async function captureConsole<T>(run: () => Promise<T>): Promise<{ result: T; logs: string[]; errors: string[] }> {
  const logs: string[] = [];
  const errors: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  try {
    const result = await run();
    return { result, logs, errors };
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
}

async function mainTest(): Promise<void> {
  const tmp = await realpath(await mkdtemp(join(tmpdir(), "qa-usability-test-")));
  const repoRoot = await realpath(resolvePackageRoot());
  const originalCwd = process.cwd();
  try {
    // 1. qa init: Vite detection, schema/config creation, .gitignore safety, preservation rules.
    const viteProj = join(tmp, "vite-proj");
    await mkdir(join(viteProj, "qa"), { recursive: true });
    await writeFile(
      join(viteProj, "package.json"),
      JSON.stringify({ name: "demo", scripts: { dev: "vite" }, devDependencies: { vite: "^7.0.0" } }),
    );
    await writeFile(join(viteProj, ".gitignore"), "node_modules/");
    const planText = '{"schemaVersion":1,"note":"keep-me"}\n';
    await writeFile(join(viteProj, "qa/test-plan.json"), planText);
    const first = await initProject(viteProj);
    assert.equal(first.detection.targetType, "vite-pwa");
    assert.equal(first.configWritten, true);
    assert.equal(first.configExisted, false);
    assert.equal(first.gitignoreAdded, true);
    assert.deepEqual(first.existingPlans, ["qa/test-plan.json"]);
    const schema = JSON.parse(await readFile(join(viteProj, "qa/schema.json"), "utf8"));
    assert.equal(schema.type, "object");
    assert.ok(schema.properties?.steps, "schema.json must be an actual plan schema");
    const config = JSON.parse(await readFile(join(viteProj, "qa/config.json"), "utf8"));
    assert.equal(config.schemaVersion, 1);
    assert.equal(config.targetType, "vite-pwa");
    assert.deepEqual(config.devices, ["all"]);
    assert.equal(config.orientation, "portrait");
    assert.equal(config.serverCommand, "npm run dev -- --port 5173");
    assert.equal(config.baseUrl, "http://localhost:5173");
    assert.deepEqual(config.disabledModules, []);
    assert.equal(await readFile(join(viteProj, "qa/test-plan.json"), "utf8"), planText);
    assert.equal(await readFile(join(viteProj, ".gitignore"), "utf8"), "node_modules/\nqa/.runs/\n");

    await writeFile(join(viteProj, "qa/config.json"), JSON.stringify({ schemaVersion: 1, devices: ["desktop"] }));
    const second = await initProject(viteProj);
    assert.equal(second.configWritten, false);
    assert.equal(second.configExisted, true);
    assert.equal(second.gitignoreAdded, false);
    assert.deepEqual(JSON.parse(await readFile(join(viteProj, "qa/config.json"), "utf8")).devices, ["desktop"]);
    const forced = await initProject(viteProj, { force: true });
    assert.equal(forced.configWritten, true);
    assert.equal(forced.configExisted, true);
    assert.equal(await readFile(join(viteProj, "qa/test-plan.json"), "utf8"), planText);
    assert.equal(await readFile(join(viteProj, ".gitignore"), "utf8"), "node_modules/\nqa/.runs/\n");

    const viteConfigProj = join(tmp, "vite-config-only");
    await mkdir(viteConfigProj, { recursive: true });
    await writeFile(join(viteConfigProj, "vite.config.mts"), "export default {};\n");
    assert.equal((await detectProject(viteConfigProj)).targetType, "vite-pwa");

    const webProj = join(tmp, "web-proj");
    await mkdir(webProj, { recursive: true });
    await writeFile(join(webProj, "package.json"), JSON.stringify({ name: "site", scripts: { start: "node server.js" } }));
    const webInit = await initProject(webProj);
    assert.equal(webInit.detection.targetType, "web-url");
    const webConfig = JSON.parse(await readFile(join(webProj, "qa/config.json"), "utf8"));
    assert.equal(webConfig.targetType, "web-url");
    assert.equal(webConfig.baseUrl, "");
    assert.equal(webConfig.serverCommand, "");
    assert.equal(await readFile(join(webProj, ".gitignore"), "utf8"), "qa/.runs/\n");

    // 2. Config loading + merge precedence: CLI > preset > qa/config.json.
    const cfgDir = join(tmp, "config-proj");
    await mkdir(join(cfgDir, "qa"), { recursive: true });
    const configRaw = {
      schemaVersion: 1,
      targetType: "vite-pwa",
      devices: ["ios-phone", "android-phone"],
      orientation: "landscape",
      baseUrl: "http://localhost:4321",
      serverCommand: "npm run dev",
      disabledModules: ["probe-motion", "module-explorer"],
    };
    await writeFile(join(cfgDir, "qa/config.json"), JSON.stringify(configRaw));
    const loaded = await loadProjectConfig(cfgDir);
    assert.ok(loaded);
    assert.deepEqual(loaded.devices, ["ios-phone", "android-phone"]);
    assert.equal(loaded.orientation, "landscape");
    assert.equal(loaded.baseUrl, "http://localhost:4321");
    assert.equal(loaded.serverCommand, "npm run dev");
    assert.deepEqual(loaded.disabledModules, ["probe-motion", "module-explorer"]);

    const fromConfig = resolveRunOverrides({}, loaded, undefined);
    assert.equal(fromConfig.target, "vite-pwa");
    assert.equal(fromConfig.baseUrl, "http://localhost:4321");
    assert.equal(fromConfig.serverCommand, "npm run dev");
    assert.equal(fromConfig.devices, "ios-phone,android-phone");
    assert.equal(fromConfig.orientation, "landscape");
    assert.equal(fromConfig.disableModules, "probe-motion,module-explorer");

    const fast = resolveRunOverrides({}, loaded, "fast");
    assert.equal(fast.devices, "ios-phone,android-phone");
    assert.equal(fast.orientation, "portrait");
    assert.equal(fast.matrix, "smoke");
    assert.equal(fast.explore, undefined);
    assert.equal(fast.disableModules, "probe-motion,module-explorer");

    const full = resolveRunOverrides({}, loaded, "full");
    assert.equal(full.devices, "all");
    assert.equal(full.orientation, "both");
    assert.equal(full.matrix, "pairwise");
    assert.equal(full.explore, true);
    assert.equal(full.disableModules, "probe-motion", "full enables explore but keeps other disabled modules");

    const fullExplicitDisable = resolveRunOverrides({ disableModules: "module-explorer" }, loaded, "full");
    assert.equal(fullExplicitDisable.explore, true);
    assert.equal(fullExplicitDisable.disableModules, "module-explorer", "explicit --disable-modules wins");

    const explicitExplore = resolveRunOverrides({ explore: true }, loaded, "fast");
    assert.equal(explicitExplore.explore, true);
    assert.equal(explicitExplore.disableModules, "probe-motion", "explicit --explore re-enables module-explorer");

    const fullCli = resolveRunOverrides(
      {
        devices: "desktop",
        orientation: "portrait",
        matrix: "smoke",
        disableModules: "probe-layout",
        url: "https://staging.example.test",
      },
      loaded,
      "full",
    );
    assert.equal(fullCli.devices, "desktop");
    assert.equal(fullCli.orientation, "portrait");
    assert.equal(fullCli.matrix, "smoke");
    assert.equal(fullCli.explore, true);
    assert.equal(fullCli.disableModules, "probe-layout");
    assert.equal(fullCli.target, undefined, "config target must not override --url");
    assert.equal(fullCli.baseUrl, undefined);
    assert.equal(fullCli.serverCommand, undefined);
    assert.equal(fullCli.url, "https://staging.example.test");

    await writeFile(join(cfgDir, "qa/config.json"), "{not json");
    await assert.rejects(() => loadProjectConfig(cfgDir), /Config error: qa\/config\.json/);
    await writeFile(join(cfgDir, "qa/config.json"), JSON.stringify({ baseUrl: "not-a-url" }));
    await assert.rejects(() => loadProjectConfig(cfgDir), /baseUrl/);
    await writeFile(join(cfgDir, "qa/config.json"), JSON.stringify({ devices: ["unknown-device"] }));
    await assert.rejects(() => loadProjectConfig(cfgDir), /devices/);
    await writeFile(join(cfgDir, "qa/config.json"), JSON.stringify({ orientation: "diagonal" }));
    await assert.rejects(() => loadProjectConfig(cfgDir), /orientation/);

    // 3. Default plan discovery: qa/test-plan.json first, then legacy root test-plan.json.
    assert.equal(findDefaultPlanPath(webProj), undefined);
    await writeFile(join(webProj, "test-plan.json"), "{}");
    assert.equal(findDefaultPlanPath(webProj), "test-plan.json");
    await mkdir(join(webProj, "qa"), { recursive: true });
    await writeFile(join(webProj, "qa/test-plan.json"), "{}");
    assert.equal(findDefaultPlanPath(webProj), "qa/test-plan.json");

    // 4. Plain-text AI prompts with real paths, validation, git diff and failed run ids.
    const generate = await buildPrompt("generate", { cwd: viteProj, packageRoot: repoRoot });
    assert.ok(!MARKDOWN_CHARS.test(generate), "generate prompt must not contain markdown markers");
    assert.ok(generate.includes(`Текущая папка проекта: ${viteProj}`));
    assert.ok(generate.includes(`Пакет qa-runner: ${repoRoot}`));
    assert.ok(generate.includes(`${viteProj}/qa/schema.json`));
    assert.ok(generate.includes(`${repoRoot}/prompts/GENERATOR.md`));
    assert.ok(generate.includes(`${viteProj}/qa/test-plan.json`));
    assert.ok(generate.includes("qa validate qa/test-plan.json"));
    assert.ok(generate.includes("data-testid"));
    assert.ok(generate.includes("Не выдумывай поля"));

    const update = await buildPrompt("update", { cwd: viteProj, packageRoot: repoRoot });
    assert.ok(!MARKDOWN_CHARS.test(update), "update prompt must not contain markdown markers");
    assert.ok(update.includes("git diff"));
    assert.ok(update.includes(`${viteProj}/qa/test-plan.json`));
    assert.ok(update.includes("qa validate qa/test-plan.json"));

    const noReport = await buildPrompt("fix", { cwd: webProj, packageRoot: repoRoot });
    assert.ok(!MARKDOWN_CHARS.test(noReport), "fix prompt must not contain markdown markers");
    assert.ok(noReport.includes("Файл отчёта пока не найден"));
    assert.ok(noReport.includes(`${webProj}/qa/.runs/latest/report.json`));
    assert.ok(noReport.includes(`${repoRoot}/prompts/FIX_BUGS.md`));
    assert.ok(noReport.includes("не удаляй тесты") || noReport.includes("Не удаляй тесты"));
    assert.ok(noReport.includes("перезапусти только упавший flow"));

    const reportPath = join(webProj, "qa/.runs/latest/report.json");
    await mkdir(join(webProj, "qa/.runs/latest"), { recursive: true });
    await writeFile(
      reportPath,
      JSON.stringify({
        runs: [
          { label: "ios-phone__portrait__light__default__main", status: "failed" },
          { label: "android-phone__portrait__light__default__main", status: "passed" },
          { id: "failed-by-id", status: "failed" },
        ],
      }),
    );
    const summary = await readFailedRunsSummary(reportPath);
    assert.deepEqual(summary.failedIds, ["ios-phone__portrait__light__default__main", "failed-by-id"]);
    const fix = await buildPrompt("fix", { cwd: webProj, packageRoot: repoRoot });
    assert.ok(fix.includes("Упавшие прогоны (2): ios-phone__portrait__light__default__main, failed-by-id"));

    // 5. HTML report: collapsible "Как читать отчет" + copy-for-AI button/prompt on failed runs.
    const htmlProj = join(tmp, "html-proj");
    const store = new LocalArtifactStore(join(htmlProj, "qa/.runs"));
    await store.save("run-9/fail-label.webm", Buffer.from("video"));
    await store.save("run-9/fail-label/failure.png", Buffer.from("png"));
    await store.save("run-9/fail-label/trace.zip", Buffer.from("trace"));
    await store.save("run-9/fail-label/failure.json", JSON.stringify({ label: "fail-label" }));
    const xss = `Ошибка <script>alert("xss")</script>`;
    const cases: RunCaseResult[] = [
      {
        label: "fail-label",
        flowId: "login",
        deviceClass: "ios-phone",
        orientation: "portrait",
        colorScheme: "light",
        dataState: "default",
        status: "failed",
        error: xss,
        reason: xss,
        failureDir: "run-9/fail-label",
        video: "run-9/fail-label.webm",
        steps: [],
      },
    ];
    const report = await buildQaReport({
      cwd: htmlProj,
      artifactRoot: "qa/.runs",
      runId: "run-9",
      startedAt: "2026-01-02T03:04:05.000Z",
      durationMs: 100,
      target: { type: "web-url", baseUrl: "https://example.test/" },
      cases,
      plugins: [],
      selectedPluginIds: ["reporter-html"],
      artifacts: store,
    });
    const html = renderHtmlReport(report, { reportDir: "latest", artifactRoot: "qa/.runs" });
    assert.ok(html.includes('<details class="card help-card" id="how-to-read">'));
    assert.ok(html.includes("<summary>Как читать отчет</summary>"));
    assert.ok(!html.includes('<details class="card help-card" id="how-to-read" open'));
    assert.ok(html.includes("blockedExternal") && html.includes("WebKit"));
    assert.ok(html.includes("qa run --preset fast") && html.includes("qa report") && html.includes("qa prompt fix --copy"));
    assert.ok(html.includes('class="copy-ai-button"') && html.includes("Скопировать для ИИ"));
    assert.ok(html.includes('data-copy-ai-target="ai-prompt-1"'));
    assert.ok(html.includes('id="ai-prompt-1"'));
    assert.ok(!/<script[^>]+src=/i.test(html), "no external scripts allowed");
    assert.ok(!html.includes("<script>alert(\"xss\")</script>"), "error must be escaped in HTML");

    const failedRun = report.runs[0]!;
    const aiPrompt = buildCopyForAiPrompt(failedRun, report);
    assert.ok(aiPrompt.includes("Тест: fail-label"));
    assert.ok(aiPrompt.includes("Устройство: ios-phone"));
    assert.ok(aiPrompt.includes(xss));
    assert.ok(aiPrompt.includes("qa/.runs/latest/report.json"));
    assert.ok(aiPrompt.includes("qa/.runs/run-9/fail-label.webm"));
    assert.ok(aiPrompt.includes("qa/.runs/run-9/fail-label/failure.png"));
    assert.ok(aiPrompt.includes("qa/.runs/run-9/fail-label/trace.zip"));
    assert.ok(aiPrompt.includes("qa run --flow login --devices ios-phone --orientation portrait"));
    assert.ok(!aiPrompt.includes(htmlProj), "copy prompt must use relative artifact paths");
    assert.ok(html.includes("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;"));

    // Passing-only report has no copy button.
    const passingReport = await buildQaReport({
      cwd: htmlProj,
      artifactRoot: "qa/.runs",
      runId: "run-10",
      startedAt: "2026-01-02T03:04:05.000Z",
      durationMs: 100,
      target: { type: "web-url", baseUrl: "https://example.test/" },
      cases: [{ ...cases[0]!, label: "pass-label", status: "passed", error: undefined, reason: undefined, failureDir: undefined, video: undefined }],
      plugins: [],
      selectedPluginIds: ["reporter-html"],
      artifacts: store,
    });
    const passingHtml = renderHtmlReport(passingReport);
    assert.ok(!passingHtml.includes("data-copy-ai-target="));
    assert.ok(!passingHtml.includes(">Скопировать для ИИ<"));
    assert.ok(!passingHtml.includes('id="ai-prompt-'));

    // 6. CLI smoke: --help exit 0, missing plan hint exit 2, init prints next steps.
    const help = await captureConsole(() => main(["--help"]));
    assert.equal(help.result, 0);
    assert.ok(help.logs.join("\n").includes("qa init"));
    assert.ok(help.logs.join("\n").includes("--preset fast"));
    assert.ok(help.logs.join("\n").includes("qa prompt"));

    const noPlanDir = join(tmp, "cli-no-plan");
    await mkdir(noPlanDir, { recursive: true });
    process.chdir(noPlanDir);
    const noPlan = await captureConsole(() => main(["run"]));
    assert.equal(noPlan.result, 2);
    const errText = noPlan.errors.join("\n");
    assert.ok(errText.includes("qa init"));
    assert.ok(errText.includes("qa prompt generate"));
    assert.ok(errText.includes("qa run --url"));

    const badUrl = await captureConsole(() => main(["run", "--url", "not-a-url"]));
    assert.equal(badUrl.result, 2);
    assert.ok(badUrl.errors.join("\n").includes("Invalid baseUrl"));

    const validateHelp = await captureConsole(() => main(["validate", "--help"]));
    assert.equal(validateHelp.result, 0);
    assert.ok(!validateHelp.logs.join("\n").includes("\\n"), "help must contain real newlines");

    const freshCliDir = join(tmp, "cli-init");
    await mkdir(freshCliDir, { recursive: true });
    process.chdir(freshCliDir);
    const initCli = await captureConsole(() => main(["init"]));
    assert.equal(initCli.result, 0);
    const initOut = initCli.logs.join("\n");
    assert.ok(initOut.includes("qa prompt generate"));
    assert.ok(initOut.includes("qa run"));
    assert.ok(initOut.includes("qa report"));
    assert.ok((await readFile(join(freshCliDir, "qa/config.json"), "utf8")).includes('"devices"'));
    assert.ok((await readFile(join(freshCliDir, "qa/schema.json"), "utf8")).includes('"schemaVersion"'));

    console.log("OK usability: init, config precedence, presets, plain prompts, HTML help + copy-for-AI, CLI hints");
  } finally {
    process.chdir(originalCwd);
    await rm(tmp, { recursive: true, force: true });
  }
}

mainTest().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
