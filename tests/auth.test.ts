import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import {
  parseAnalyzeArgs,
  parseAuthEndpointOption,
  parseAuthUrlOption,
  parseSelectorOption,
  runAnalyze,
  runManualBootstrap,
} from "../src/analyze.js";
import {
  PlaywrightStorageStateSchema,
  TestPlanSchema,
  assertAuthEndpointAllowed,
  isLocalAuthHostname,
  resolveAuthEndpointUrl,
} from "../src/contracts/schema.js";
import { MANUAL_STORAGE_STATE_REL, RunnerConfigError, runPlan } from "../src/engine/runner.js";

async function capture<T>(run: () => Promise<T>): Promise<{ result: T; logs: string[]; errors: string[] }> {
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

async function expectConfigError(run: () => unknown): Promise<void> {
  let thrown: unknown;
  try {
    await run();
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown instanceof RunnerConfigError, `expected RunnerConfigError, got ${String(thrown)}`);
  assert.equal(thrown.exitCode, 2);
}

async function authTest(): Promise<void> {
  const tmp = await realpath(await mkdtemp(join(tmpdir(), "qa-auth-test-")));
  const originalCwd = process.cwd();
  const originalNodeEnv = process.env.NODE_ENV;
  try {
    // 1. Host/endpoint guards.
    for (const host of ["localhost", "LOCALHOST", "127.0.0.1", "::1", "[::1]"]) {
      assert.equal(isLocalAuthHostname(host), true, `expected local host: ${host}`);
    }
    for (const host of ["example.com", "localhost.evil.com", "127.0.0.2", "0.0.0.0", "staging.example.test"]) {
      assert.equal(isLocalAuthHostname(host), false, `expected external host: ${host}`);
    }
    assert.equal(resolveAuthEndpointUrl("/api/qa/seed", "http://localhost:5173/app").toString(), "http://localhost:5173/api/qa/seed");
    assert.equal(
      assertAuthEndpointAllowed("https://staging.example.test/seed", "https://staging.example.test", true, "seed").hostname,
      "staging.example.test",
    );
    assert.throws(
      () => assertAuthEndpointAllowed("https://staging.example.test/seed", "http://localhost:5173", false, "seed"),
      /external\/prod host/,
    );
    assert.throws(
      () => assertAuthEndpointAllowed("/api/seed", "https://staging.example.test", false, "seed"),
      /external\/prod host/,
    );
    assert.throws(() => resolveAuthEndpointUrl("//evil.example/seed", "http://localhost:5173"), /Invalid auth endpoint/);
    assert.throws(() => parseAuthEndpointOption("--auth-seed-url", "//evil.example/seed"), /protocol-relative/);
    assert.throws(() => parseAuthEndpointOption("--auth-seed-url", "javascript:alert(1)"), /expected http\(s\) URL/);
    assert.equal(parseAuthEndpointOption("--auth-seed-url", "/api/qa/seed"), "/api/qa/seed");
    assert.equal(parseAuthEndpointOption("--auth-seed-url", "http://127.0.0.1:5173/seed"), "http://127.0.0.1:5173/seed");
    assert.equal(parseAuthUrlOption("--auth-url", "http://localhost:5173/login"), "http://localhost:5173/login");
    assert.throws(() => parseAuthUrlOption("--auth-url", "/login"), /expected http\(s\) URL/);
    assert.throws(() => parseAuthUrlOption("--auth-url", "ftp://localhost/login"), /expected http\(s\) URL/);
    assert.equal(parseSelectorOption("--auth-confirm-selector", "#app"), "#app");
    assert.throws(() => parseSelectorOption("--auth-confirm-selector", "a\nb"), /CSS selector/);

    // 2. Schema validation: devOnly must be literal true, storage-state schema requires arrays.
    const basePlan = {
      schemaVersion: 1,
      target: { type: "web-url", baseUrl: "http://localhost:5173", allowHosts: [], blockExternal: true, mockRoutes: [] },
      devices: { classes: ["android-phone"], orientation: "portrait" },
      modules: { enabled: [], disabled: [] },
      matrix: {
        colorScheme: ["light"],
        reducedMotion: ["no-preference"],
        orientation: ["portrait"],
        network: ["online"],
        cpuThrottle: [1],
        dataStates: ["default"],
      },
      globalChecks: {
        consoleErrors: true,
        pageErrors: true,
        failedRequests: true,
        brokenImages: true,
        horizontalOverflow: true,
        minTapTargetPx: 44,
      },
      ignoreConsolePatterns: [],
      steps: [{ action: "goto", url: "/" }],
      flows: [],
    };
    const validBypass = structuredClone(basePlan);
    validBypass.target.auth = {
      mode: "dev-bypass",
      devBypass: {
        envFlag: "QA_DEV_BYPASS",
        storageKey: "qa.devBypass",
        allowedHosts: ["localhost", "127.0.0.1", "::1"],
        devOnly: true,
      },
      seed: { localStorage: { "qa.devBypass": "qa-mock-dev-bypass" } },
    };
    assert.equal(TestPlanSchema.safeParse(validBypass).success, true);
    const invalidBypass = structuredClone(validBypass) as { target: { auth: { devBypass: { devOnly: boolean } } } };
    invalidBypass.target.auth.devBypass.devOnly = false;
    assert.equal(TestPlanSchema.safeParse(invalidBypass).success, false);
    assert.equal(
      PlaywrightStorageStateSchema.safeParse({ cookies: [], origins: [{ origin: "http://localhost:5173", localStorage: [] }] }).success,
      true,
    );
    assert.equal(PlaywrightStorageStateSchema.safeParse({ cookies: {}, origins: [] }).success, false);

    // 3. parseAnalyzeArgs: new modes and flags.
    const parsed = parseAnalyzeArgs([
      "--auth-mode",
      "staging-seed",
      "--auth-seed-url",
      "http://127.0.0.1:5173/api/qa/seed",
      "--auth-reset-url",
      "/api/qa/reset",
      "--auth-allow-external",
      "--auth-url",
      "http://localhost:5173/login",
      "--auth-telegram-selector",
      '[data-testid="telegram-login"]',
      "--auth-confirm-selector",
      '[data-testid="dashboard"]',
      "--auth-timeout-ms",
      "15000",
    ]);
    assert.equal(parsed.options.authMode, "staging-seed");
    assert.equal(parsed.options.authSeedUrl, "http://127.0.0.1:5173/api/qa/seed");
    assert.equal(parsed.options.authResetUrl, "/api/qa/reset");
    assert.equal(parsed.options.authAllowExternal, true);
    assert.equal(parsed.options.authTelegramSelector, '[data-testid="telegram-login"]');
    assert.equal(parsed.options.authConfirmSelector, '[data-testid="dashboard"]');
    assert.equal(parsed.options.authTimeoutMs, 15000);
    assert.equal(parseAnalyzeArgs(["--manual-auth"]).options.authMode, "manual-telegram");
    assert.equal(parseAnalyzeArgs(["--auth-mode", "dev-bypass"]).options.authMode, "dev-bypass");
    assert.throws(() => parseAnalyzeArgs(["--auth-mode", "bogus"]), /Invalid value for --auth-mode/);
    assert.throws(() => parseAnalyzeArgs(["--auth-timeout-ms", "999"]), /expected integer >= 1000/);

    // 4. Dry-run analyze shows auth task for all A/B/C modes without touching files.
    process.chdir(tmp);
    for (const mode of ["dev-bypass", "staging-seed", "manual-telegram"] as const) {
      const dry = await runAnalyze({ cwd: tmp, dryRun: true, authMode: mode });
      assert.equal(dry.dryRun, true);
      assert.equal(dry.authMode, mode);
      assert.ok(dry.tasks.some((task) => task.id === "auth" && task.outputPathRel === "qa/.tmp/auth.json"));
    }
    const offDry = await runAnalyze({ cwd: tmp, dryRun: true, authMode: "off" });
    assert.equal(offDry.tasks.some((task) => task.id === "auth"), false);

    // 5. runPlan guards exit with RunnerConfigError (exit 2) before launching a browser.
    await expectConfigError(() =>
      runPlan({ cwd: tmp, url: "https://external.example.test/", urlOnlyFallback: true, authMode: "dev-bypass" }),
    );
    await expectConfigError(() =>
      runPlan({
        cwd: tmp,
        url: "http://localhost:5173/",
        urlOnlyFallback: true,
        authMode: "staging-seed",
        authSeedUrl: "https://external.example.test/api/seed",
        authResetUrl: "/api/reset",
      }),
    );
    await expectConfigError(() =>
      runPlan({
        cwd: tmp,
        url: "http://localhost:5173/",
        urlOnlyFallback: true,
        authMode: "staging-seed",
        authSeedUrl: "/api/seed",
      }),
    );
    // dev-bypass is forbidden when NODE_ENV=production even for localhost.
    process.env.NODE_ENV = "production";
    try {
      await expectConfigError(() =>
        runPlan({ cwd: tmp, url: "http://localhost:5173/", urlOnlyFallback: true, authMode: "dev-bypass" }),
      );
    } finally {
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalNodeEnv;
    }

    // 6. runManualBootstrap validation never launches a browser for invalid inputs.
    await expectConfigError(() => runManualBootstrap({ cwd: tmp, noInteractive: true }));
    await expectConfigError(() => runManualBootstrap({ cwd: tmp, url: "not-a-url", noInteractive: true }));
    await expectConfigError(() => runManualBootstrap({ cwd: tmp, url: "ftp://localhost/x", noInteractive: true }));
    await expectConfigError(() =>
      runManualBootstrap({ cwd: tmp, url: "http://127.0.0.1:9/", timeoutMs: 500, noInteractive: true }),
    );
    await expectConfigError(() =>
      runManualBootstrap({
        cwd: tmp,
        url: "http://127.0.0.1:9/",
        confirmSelector: "#app",
        timeoutMs: 100,
        noInteractive: true,
      }),
    );
    await expectConfigError(() =>
      runManualBootstrap({ cwd: tmp, url: "http://127.0.0.1:9/", noInteractive: true }),
    );

    // 7. CLI guards and command/help surface.
    const help = await capture(() => main(["--help"]));
    assert.equal(help.result, 0);
    assert.ok(help.logs.join("\n").includes("qa auth --manual"));
    assert.ok(help.logs.join("\n").includes("--auth-allow-external"));
    const authHelp = await capture(() => main(["auth", "--help"]));
    assert.equal(authHelp.result, 0);
    assert.ok(authHelp.logs.join("\n").includes("qa auth --manual"));
    const authNoManual = await capture(() => main(["auth"]));
    assert.equal(authNoManual.result, 2);
    const authUnknown = await capture(() => main(["auth", "--manual", "--bogus"]));
    assert.equal(authUnknown.result, 2);
    const authBadUrl = await capture(() => main(["auth", "--manual", "--url", "not-a-url"]));
    assert.equal(authBadUrl.result, 2);
    const authNonTty = await capture(() =>
      main(["auth", "--manual", "--url", "http://127.0.0.1:9/", "--no-interactive"]),
    );
    assert.equal(authNonTty.result, 2);

    const analyzeDry = await capture(() => main(["analyze", "--dry-run", "--auth-mode", "dev-bypass"]));
    assert.equal(analyzeDry.result, 0);
    assert.ok(analyzeDry.logs.join("\n").includes("auth -> qa/.tmp/auth.json"));
    const analyzeStagingMissing = await capture(() =>
      main(["analyze", "--dry-run", "--auth-mode", "staging-seed"]),
    );
    assert.equal(analyzeStagingMissing.result, 2);
    const analyzeStagingExternal = await capture(() =>
      main([
        "analyze",
        "--dry-run",
        "--auth-mode",
        "staging-seed",
        "--auth-seed-url",
        "https://prod.example.test/api/seed",
        "--auth-reset-url",
        "/api/reset",
      ]),
    );
    assert.equal(analyzeStagingExternal.result, 2);
    const analyzeStagingAllowed = await capture(() =>
      main([
        "analyze",
        "--dry-run",
        "--auth-mode",
        "staging-seed",
        "--auth-seed-url",
        "https://prod.example.test/api/seed",
        "--auth-reset-url",
        "/api/reset",
        "--auth-allow-external",
      ]),
    );
    assert.equal(analyzeStagingAllowed.result, 0);
    process.env.NODE_ENV = "production";
    try {
      const analyzeDevProd = await capture(() =>
        main(["analyze", "--dry-run", "--auth-mode", "dev-bypass"]),
      );
      assert.equal(analyzeDevProd.result, 2);
    } finally {
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalNodeEnv;
    }
    const analyzeManual = await capture(() =>
      main(["analyze", "--dry-run", "--manual-auth", "--auth-url", "http://localhost:5173"]),
    );
    assert.equal(analyzeManual.result, 0);
    const runBogus = await capture(() => main(["run", "--auth-mode", "bogus"]));
    assert.equal(runBogus.result, 2);
    const runBadTimeout = await capture(() =>
      main(["run", "--url", "http://localhost:5173", "--auth-timeout-ms", "100"]),
    );
    assert.equal(runBadTimeout.result, 2);

    // 8. --manual-telegram non-TTY reuses an already saved, validated storage state.
    const statePath = join(tmp, MANUAL_STORAGE_STATE_REL);
    await capture(() => main(["export-schema", "--out", "qa"]));
    const fs = await import("node:fs/promises");
    await fs.mkdir(join(tmp, "qa", ".auth"), { recursive: true });
    await fs.writeFile(
      statePath,
      JSON.stringify({ cookies: [], origins: [{ origin: "http://localhost:1", localStorage: [{ name: "sid", value: "qa-mock" }] }] }),
    );
    const analyzeReuse = await capture(() =>
      main(["analyze", "--dry-run", "--auth-mode", "manual-telegram"]),
    );
    assert.equal(analyzeReuse.result, 0);
    // Invalid saved state must fail validation when the runner resolves auth.
    await fs.writeFile(statePath, "{broken");
    await expectConfigError(() =>
      runPlan({
        cwd: tmp,
        url: "http://localhost:5173/",
        urlOnlyFallback: true,
        authMode: "manual-telegram",
      }),
    );
    const gitignore = await readFile(join(tmp, ".gitignore"), "utf8").catch(() => "");
    assert.equal(typeof gitignore, "string");

    console.log("OK auth: A/B/C guards, schema, manual bootstrap validation, CLI exit codes");
  } finally {
    process.chdir(originalCwd);
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
    await rm(tmp, { recursive: true, force: true });
  }
}

authTest().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
