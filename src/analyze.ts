import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { PlaywrightStorageStateSchema, TestPlanSchema } from "./contracts/schema.js";
import { RunnerConfigError } from "./engine/runner.js";
import { createUi, truncateAnsi, type Ui } from "./ui.js";

export const ANALYZE_DEFAULT_MODEL = "opencode/deepseek-v4.1-flash-free";
export const AUTH_MODES = ["off", "auto", "mock-session", "storage-state"] as const;
export type AuthMode = (typeof AUTH_MODES)[number];
export const ANALYZE_DEFAULT_AUTH_MODE: AuthMode = "off";
export const ANALYZE_DEFAULT_CONCURRENCY = 2;
export const ANALYZE_DEFAULT_MAX_FIX_ATTEMPTS = 2;
/** 0 disables the per-worker time limit: opencode runs until it exits or fails. */
export const ANALYZE_DEFAULT_TIMEOUT_MS = 0;
export const ANALYZE_MODELS_TIMEOUT_MS = 5_000;
export const OPENCODE_VERSION_TIMEOUT_MS = 5_000;
export const OPENCODE_INSTALL_TIMEOUT_MS = 10 * 60_000;
export const OPENCODE_INSTALL_SCRIPT_URL = "https://opencode.ai/v2/install";
export const OPENCODE_BREW_FORMULA = "anomalyco/tap/opencode-v2";
const PROGRESS_HEARTBEAT_MS = 15_000;

const TMP_REL = "qa/.tmp";
const AUTH_DIR_REL = "qa/.auth";
const AUTH_MOCK_SESSION_REL = "qa/.auth/mock-session.json";
const AUTH_STORAGE_STATE_REL = "qa/.auth/storage-state.json";
const SCHEMA_REL = "qa/schema.json";
const PLAN_REL = "qa/test-plan.json";
const MAX_OUTPUT_CHARS = 200_000;
const FLOW_ID_RE = /^[a-z][a-z0-9]*(?:[-_.][a-z0-9]+)*$/;
const ALLOWED_HOST_RE = /^\S+$/;

const DEFAULT_ACTIONS = [
  "goto",
  "reload",
  "setStorage",
  "tap",
  "fill",
  "select",
  "scrollTo",
  "pressKey",
  "waitFor",
  "assertVisible",
  "assertHidden",
  "assertText",
  "checkLayout",
  "screenshot",
  "checkMotion",
  "checkReducedMotion",
];

export interface AnalyzeOptions {
  model?: string;
  concurrency?: number;
  maxFixAttempts?: number;
  keepTmp?: boolean;
  dryRun?: boolean;
  cwd?: string;
  timeoutMs?: number;
  opencodeBin?: string;
  installOpencode?: boolean;
  noInteractive?: boolean;
  authMode?: AuthMode;
  onProgress?: (message: string) => void;
  onStatus?: (message: string) => void;
}

export type OpencodeAvailabilityStatus = "found" | "installed" | "missing";

export interface OpencodeAvailability {
  readonly status: OpencodeAvailabilityStatus;
  readonly path?: string;
  readonly version?: string;
  readonly installed: boolean;
}

export interface EnsureOpencodeOptions {
  opencodeBin?: string;
  cwd?: string;
  installOpencode?: boolean;
  noInteractive?: boolean;
  interactive?: boolean;
  onStatus?: (message: string) => void;
}

export interface ParsedAnalyzeArgs {
  help: boolean;
  options: AnalyzeOptions;
  wizard: boolean;
  noInteractive: boolean;
}

export interface OpencodeModelsResult {
  readonly models: string[];
  readonly fallback: boolean;
  readonly error?: string;
}

export interface MissingTestId {
  suggestedTestId?: string;
  screen?: string;
  element?: string;
  reason?: string;
}

export interface AnalyzeResult {
  dryRun: boolean;
  model: string;
  concurrency: number;
  maxFixAttempts: number;
  keepTmp: boolean;
  timeoutMs: number;
  tmpDirRel: string;
  planPathRel: string;
  planPath: string;
  tasks: Array<{ id: string; outputPathRel: string }>;
  validated: boolean;
  validationAttempts: number;
  fixAttemptsUsed: number;
  steps: number;
  flows: number;
  missingTestIds: MissingTestId[];
  stats: { routes: number; api: number; testIds: number; flows: number; steps: number };
  tmpRemoved: boolean;
  authMode?: AuthMode;
  authDetected?: boolean;
  authGenerated?: string[];
  authSummary?: string;
}

type JsonObject = { [key: string]: unknown };

interface AnalysisTask {
  id: "stack-routes" | "selectors" | "flows" | "auth";
  outputPath: string;
  outputRel: string;
  logPath: string;
  logRel: string;
  prompt: string;
}

interface InvocationBase {
  command: string;
  model: string;
  cwd: string;
  timeoutMs: number;
}

interface OpencodeResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  spawnError: string | null;
  durationMs: number;
}

interface ValidationOutcome {
  ok: boolean;
  data: unknown;
  errors: string[];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePositiveInteger(flag: string, value: string, min: number): number {
  if (!/^\d+$/.test(value)) {
    throw new RunnerConfigError(`Invalid value for ${flag}: "${value}" (expected integer >= ${min})`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min) {
    throw new RunnerConfigError(`Invalid value for ${flag}: "${value}" (expected integer >= ${min})`);
  }
  return parsed;
}

export function parseAuthMode(value: string): AuthMode {
  if ((AUTH_MODES as readonly string[]).includes(value)) return value as AuthMode;
  throw new RunnerConfigError(
    `Invalid value for --auth-mode: "${value}" (expected ${AUTH_MODES.join(" | ")})`,
  );
}

export function parseAnalyzeArgs(args: readonly string[]): ParsedAnalyzeArgs {
  const options: AnalyzeOptions = {
    model: ANALYZE_DEFAULT_MODEL,
    concurrency: ANALYZE_DEFAULT_CONCURRENCY,
    maxFixAttempts: ANALYZE_DEFAULT_MAX_FIX_ATTEMPTS,
    keepTmp: false,
    dryRun: false,
    authMode: ANALYZE_DEFAULT_AUTH_MODE,
  };
  let wizard = false;
  let noInteractive = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "-h" || arg === "--help") {
      return { help: true, options, wizard, noInteractive };
    }
    if (arg === "--wizard" || arg === "-i") {
      wizard = true;
      continue;
    }
    if (arg === "--no-interactive") {
      noInteractive = true;
      continue;
    }
    if (arg === "--keep-tmp") {
      options.keepTmp = true;
      continue;
    }
    if (arg === "--dry-run") {
      options.dryRun = true;
      continue;
    }
    if (arg === "--install-opencode") {
      options.installOpencode = true;
      continue;
    }
    const equals = arg.indexOf("=");
    const flag = arg.startsWith("--") && equals >= 0 ? arg.slice(0, equals) : arg;
    const inlineValue = arg.startsWith("--") && equals >= 0 ? arg.slice(equals + 1) : undefined;
    if (
      flag === "--model" ||
      flag === "--concurrency" ||
      flag === "--max-fix-attempts" ||
      flag === "--task-timeout-ms" ||
      flag === "--auth-mode"
    ) {
      let value = inlineValue;
      if (value === undefined) {
        index += 1;
        value = args[index];
      }
      if (!value) {
        throw new RunnerConfigError(`Option ${flag} requires a value`);
      }
      if (flag === "--model") {
        if (!/^\S+\/\S+$/.test(value)) {
          throw new RunnerConfigError(
            `Invalid value for --model: "${value}" (expected <provider/model>)`,
          );
        }
        options.model = value;
      } else if (flag === "--concurrency") {
        options.concurrency = parsePositiveInteger(flag, value, 1);
      } else if (flag === "--max-fix-attempts") {
        options.maxFixAttempts = parsePositiveInteger(flag, value, 0);
      } else if (flag === "--auth-mode") {
        options.authMode = parseAuthMode(value);
      } else {
        options.timeoutMs = parsePositiveInteger(flag, value, 0);
      }
      continue;
    }
    if (arg.startsWith("-")) {
      throw new RunnerConfigError(`Unknown option for qa analyze: ${arg}`);
    }
    throw new RunnerConfigError(`Unexpected argument for qa analyze: ${arg}`);
  }

  return { help: false, options, wizard, noInteractive };
}

function resolveTimeoutMs(options: AnalyzeOptions): number {
  if (
    options.timeoutMs !== undefined &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs >= 0
  ) {
    return Math.floor(options.timeoutMs);
  }
  const fromEnv = process.env.QA_ANALYZE_TIMEOUT_MS;
  if (fromEnv !== undefined && /^\d+$/.test(fromEnv.trim())) {
    const parsed = Number(fromEnv.trim());
    if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed;
  }
  return ANALYZE_DEFAULT_TIMEOUT_MS;
}

function formatTimeout(timeoutMs: number): string {
  return timeoutMs > 0 ? `${timeoutMs}ms` : "без ограничения";
}

function formatExitStatus(code: number | null, signal: NodeJS.Signals | null): string {
  const parts: string[] = [];
  if (code !== null) parts.push(`exit ${code}`);
  if (signal !== null) parts.push(`signal ${signal}`);
  return parts.length > 0 ? parts.join(", ") : "exit null";
}

function envPathValue(): string {
  return process.env.PATH ?? process.env.Path ?? "";
}

function expandHomePath(raw: string): string {
  if (raw === "~") return homedir();
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return resolve(homedir(), raw.slice(2));
  return raw;
}

function uniqueDirs(dirs: readonly string[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of dirs) {
    if (!raw) continue;
    const dir = resolve(expandHomePath(raw));
    if (seen.has(dir)) continue;
    seen.add(dir);
    result.push(dir);
  }
  return result;
}

function knownOpencodeDirs(): string[] {
  const home = homedir();
  const dirs: string[] = [];
  const installDir = process.env.OPENCODE_INSTALL_DIR?.trim();
  if (installDir) dirs.push(installDir);
  dirs.push(
    resolve(home, ".opencode", "bin"),
    resolve(home, ".local", "bin"),
    resolve(home, "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
  );
  return uniqueDirs(dirs);
}

function executableNames(name: string): string[] {
  if (process.platform !== "win32") return [name];
  const names = new Set<string>([name]);
  const exts = (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
    .split(";")
    .map((ext) => ext.trim())
    .filter(Boolean);
  for (const ext of exts) names.add(`${name}${ext.startsWith(".") ? ext : `.${ext}`}`);
  names.add(`${name}.exe`);
  names.add(`${name}.cmd`);
  names.add(`${name}.bat`);
  return [...names];
}

function isExecutableFile(file: string): boolean {
  try {
    const stat = statSync(file);
    if (!stat.isFile()) return false;
    if (process.platform !== "win32") accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findInDirs(name: string, dirs: readonly string[]): string | undefined {
  for (const dir of uniqueDirs(dirs)) {
    for (const candidate of executableNames(name)) {
      const file = resolve(dir, candidate);
      if (isExecutableFile(file)) return file;
    }
  }
  return undefined;
}

function findExecutable(nameOrPath: string, extraDirs: readonly string[] = []): string | undefined {
  const value = expandHomePath(nameOrPath.trim());
  if (!value) return undefined;
  if (isAbsolute(value) || value.includes("/") || value.includes("\\")) {
    const file = resolve(value);
    return isExecutableFile(file) ? file : undefined;
  }
  const pathDirs = envPathValue().split(delimiter);
  return findInDirs(value, [...pathDirs, ...extraDirs]);
}

export function findOpencodeExecutable(options: { opencodeBin?: string } = {}): string | undefined {
  const configured = options.opencodeBin?.trim() || process.env.QA_OPENCODE_BIN?.trim();
  if (configured) return findExecutable(configured, knownOpencodeDirs());
  return findExecutable("opencode", knownOpencodeDirs());
}

/** Makes a discovered/installed binary visible to workers and child processes via PATH. */
export function addExecutableDirToPath(commandPath: string): void {
  const absolute = resolve(expandHomePath(commandPath));
  const dir = dirname(absolute);
  const parts = envPathValue().split(delimiter).filter((part) => part.length > 0);
  const normalized = new Set(parts.map((part) => resolve(expandHomePath(part))));
  if (!normalized.has(dir)) {
    process.env.PATH = [dir, ...parts].join(delimiter);
  }
  if (!process.env.QA_OPENCODE_BIN?.trim()) {
    process.env.QA_OPENCODE_BIN = absolute;
  }
}

function resolveOpencodeCommand(options: AnalyzeOptions): string {
  if (options.opencodeBin && options.opencodeBin.trim()) {
    return findExecutable(options.opencodeBin.trim(), knownOpencodeDirs()) ?? options.opencodeBin.trim();
  }
  const fromEnv = process.env.QA_OPENCODE_BIN;
  if (fromEnv && fromEnv.trim()) {
    return findExecutable(fromEnv.trim(), knownOpencodeDirs()) ?? fromEnv.trim();
  }
  return (
    findExecutable("opencode", knownOpencodeDirs()) ??
    (process.platform === "win32" ? "opencode.cmd" : "opencode")
  );
}

interface SimpleRunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  spawnError: string | null;
  timedOut: boolean;
}

function runSimpleProcess(
  command: string,
  args: readonly string[],
  options: { cwd?: string; timeoutMs?: number } = {},
): Promise<SimpleRunResult> {
  return new Promise((resolvePromise) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let spawnError: string | null = null;
    let child: ReturnType<typeof spawn> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      try {
        child?.stdout?.destroy();
        child?.stderr?.destroy();
      } catch {
        // Streams may already be closed.
      }
      resolvePromise({ code, signal, stdout, stderr, spawnError, timedOut });
    };

    try {
      child = spawn(command, [...args], {
        cwd: options.cwd ?? process.cwd(),
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env },
        detached: process.platform !== "win32",
      });
    } catch (error) {
      resolvePromise({
        code: null,
        signal: null,
        stdout: "",
        stderr: "",
        spawnError: errorMessage(error),
        timedOut: false,
      });
      return;
    }

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout = appendCapped(stdout, chunk);
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr = appendCapped(stderr, chunk);
    });
    child.once("error", (error: Error) => {
      spawnError = errorMessage(error);
      finish(null, null);
    });
    child.once("close", (code: number | null, signal: NodeJS.Signals | null) => {
      finish(code, signal);
    });

    if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        if (child?.pid !== undefined) {
          try {
            if (process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
            else child.kill("SIGKILL");
          } catch {
            try {
              child.kill("SIGKILL");
            } catch {
              // Process may already be gone.
            }
          }
        } else {
          finish(null, "SIGKILL");
        }
      }, Math.max(1, options.timeoutMs));
    }
  });
}

export async function getOpencodeVersion(
  command: string,
  options: { cwd?: string; timeoutMs?: number } = {},
): Promise<{ ok: boolean; version?: string; output: string; error?: string }> {
  const result = await runSimpleProcess(command, ["--version"], {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    timeoutMs: options.timeoutMs ?? OPENCODE_VERSION_TIMEOUT_MS,
  });
  if (result.spawnError !== null) {
    return { ok: false, output: result.stdout, error: result.spawnError };
  }
  if (result.timedOut) {
    return {
      ok: false,
      output: result.stdout,
      error: `timeout ${options.timeoutMs ?? OPENCODE_VERSION_TIMEOUT_MS}ms`,
    };
  }
  if (result.code !== 0 || result.signal !== null) {
    return {
      ok: false,
      output: result.stdout,
      error: formatExitStatus(result.code, result.signal),
    };
  }
  const output = [result.stdout, result.stderr].map((part) => part.trim()).filter(Boolean).join("\n");
  const version = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean)
    ?.slice(0, 200);
  return {
    ok: true,
    output,
    ...(version !== undefined && version.length > 0 ? { version } : {}),
  };
}

export async function inspectOpencode(
  options: { opencodeBin?: string; cwd?: string } = {},
): Promise<OpencodeAvailability> {
  const path = findOpencodeExecutable(options.opencodeBin !== undefined ? { opencodeBin: options.opencodeBin } : {});
  if (!path) return { status: "missing", installed: false };
  const versionResult = await getOpencodeVersion(
    path,
    options.cwd !== undefined ? { cwd: options.cwd } : {},
  );
  return {
    status: "found",
    installed: false,
    path,
    ...(versionResult.ok && versionResult.version !== undefined ? { version: versionResult.version } : {}),
  };
}

function opencodeInstallCommands(): string {
  return [
    `  brew install ${OPENCODE_BREW_FORMULA}`,
    `  curl -fsSL ${OPENCODE_INSTALL_SCRIPT_URL} | bash`,
  ].join("\n  или\n");
}

function opencodeInstallHint(): string {
  return [
    "Установите opencode CLI вручную:",
    `  ${opencodeInstallCommands()}`,
    "Затем перезапустите команду или задайте QA_OPENCODE_BIN=/путь/к/opencode.",
  ].join("\n");
}

function missingOpencodeMessage(): string {
  return [
    "opencode CLI не найден в PATH и известных каталогах (~/.opencode/bin, ~/.local/bin, /opt/homebrew/bin, /usr/local/bin).",
    opencodeInstallHint(),
    "Автоустановка: запустите qa analyze (или qa doctor) в TTY или явно добавьте флаг --install-opencode.",
  ].join("\n");
}

async function confirmOpencodeInstall(): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(
      "opencode не найден. Установить его сейчас (brew или официальный скрипт)? [y/N] ",
    );
    return /^(?:y|yes|д|да)$/i.test(answer.trim());
  } catch {
    return false;
  } finally {
    rl.close();
  }
}

async function installOpencode(onStatus: (message: string) => void): Promise<{
  ok: boolean;
  method: "brew" | "script";
  error?: string;
}> {
  const brew = findExecutable("brew");
  if (brew) {
    onStatus(`opencode не найден. Устанавливаю через Homebrew: brew install ${OPENCODE_BREW_FORMULA}`);
    const result = await runSimpleProcess(brew, ["install", OPENCODE_BREW_FORMULA], {
      timeoutMs: OPENCODE_INSTALL_TIMEOUT_MS,
    });
    const brewOk =
      result.spawnError === null && !result.timedOut && result.code === 0 && result.signal === null;
    if (brewOk) return { ok: true, method: "brew" };
    const reason = result.spawnError ??
      (result.timedOut ? `timeout ${OPENCODE_INSTALL_TIMEOUT_MS}ms` : formatExitStatus(result.code, result.signal));
    onStatus(`Homebrew установка не удалась (${reason}); пробую официальный скрипт установки.`);
  }

  onStatus(`Устанавливаю opencode официальным скриптом: curl -fsSL ${OPENCODE_INSTALL_SCRIPT_URL} | bash`);
  const bash = findExecutable("bash", ["/bin", "/usr/bin"]);
  if (!bash) {
    return { ok: false, method: "script", error: "bash не найден в PATH" };
  }
  const result = await runSimpleProcess(
    bash,
    ["-c", `curl -fsSL ${OPENCODE_INSTALL_SCRIPT_URL} | bash`],
    { timeoutMs: OPENCODE_INSTALL_TIMEOUT_MS },
  );
  if (result.spawnError !== null) return { ok: false, method: "script", error: result.spawnError };
  if (result.timedOut) {
    return { ok: false, method: "script", error: `timeout ${OPENCODE_INSTALL_TIMEOUT_MS}ms` };
  }
  if (result.code !== 0 || result.signal !== null) {
    const details = tailText(result.stderr) || tailText(result.stdout);
    return {
      ok: false,
      method: "script",
      error: `${formatExitStatus(result.code, result.signal)}${details ? `: ${details}` : ""}`,
    };
  }
  return { ok: true, method: "script" };
}

/** Finds opencode, or optionally installs it after confirmation/--install-opencode. */
export async function ensureOpencodeAvailable(
  options: EnsureOpencodeOptions = {},
): Promise<OpencodeAvailability> {
  const onStatus = options.onStatus ?? (() => {});
  const cwd = options.cwd ?? process.cwd();
  const findOptions = options.opencodeBin !== undefined ? { opencodeBin: options.opencodeBin } : {};
  const existing = findOpencodeExecutable(findOptions);
  if (existing) {
    addExecutableDirToPath(existing);
    const versionResult = await getOpencodeVersion(existing, { cwd });
    return {
      status: "found",
      installed: false,
      path: existing,
      ...(versionResult.ok && versionResult.version !== undefined ? { version: versionResult.version } : {}),
    };
  }

  const installFlag = options.installOpencode === true;
  const interactive = options.interactive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const canPrompt = interactive && options.noInteractive !== true;
  if (!installFlag) {
    if (!canPrompt) {
      throw new RunnerConfigError(missingOpencodeMessage());
    }
    const confirmed = await confirmOpencodeInstall();
    if (!confirmed) {
      throw new RunnerConfigError(`Установка opencode отменена. ${opencodeInstallHint()}`);
    }
  } else if (canPrompt) {
    onStatus("opencode не найден; установка запущена по флагу --install-opencode.");
  }

  const installed = await installOpencode(onStatus);
  if (!installed.ok) {
    throw new RunnerConfigError(
      `Не удалось установить opencode (${installed.method === "brew" ? "Homebrew" : "официальный скрипт"}): ${installed.error ?? "unknown error"}.\n${opencodeInstallHint()}`,
    );
  }

  const installedPath = findOpencodeExecutable(findOptions);
  if (!installedPath) {
    throw new RunnerConfigError(
      `opencode установлен, но не найден в PATH и известных каталогах. Добавьте каталог установки в PATH или задайте QA_OPENCODE_BIN.\n${opencodeInstallHint()}`,
    );
  }
  addExecutableDirToPath(installedPath);
  const versionResult = await getOpencodeVersion(installedPath, { cwd });
  if (!versionResult.ok) {
    throw new RunnerConfigError(
      `opencode установлен (${installedPath}), но проверка "opencode --version" не удалась: ${versionResult.error ?? "unknown error"}.`,
    );
  }
  onStatus(
    `opencode установлен: ${installedPath}${versionResult.version !== undefined ? ` (${versionResult.version})` : ""}`,
  );
  return {
    status: "installed",
    installed: true,
    path: installedPath,
    ...(versionResult.version !== undefined ? { version: versionResult.version } : {}),
  };
}

function orderModelsWithDefault(models: readonly string[]): string[] {
  const ordered: string[] = [ANALYZE_DEFAULT_MODEL];
  for (const model of models) {
    if (model !== ANALYZE_DEFAULT_MODEL && !ordered.includes(model)) ordered.push(model);
  }
  return ordered;
}

export function parseOpencodeModels(output: string): string[] {
  const clean = output.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    for (const rawToken of line.split(/\s+/)) {
      const token = rawToken
        .replace(/^[\s([{"']+/, "")
        .replace(/[\s)\]},;"']+$/, "");
      if (!token || token.includes("://") || /[{}"']/.test(token)) continue;
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._:@+\/-]*$/.test(token)) continue;
      if (!seen.has(token)) {
        seen.add(token);
        ids.push(token);
      }
    }
  }
  return ids;
}

/** Best-effort `opencode models` lookup with a short timeout; always offers the default model. */
export function listOpencodeModels(options: {
  opencodeBin?: string;
  cwd?: string;
  timeoutMs?: number;
} = {}): Promise<OpencodeModelsResult> {
  const command = resolveOpencodeCommand({
    ...(options.opencodeBin !== undefined ? { opencodeBin: options.opencodeBin } : {}),
  });
  const requestedMs =
    options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs)
      ? Math.floor(options.timeoutMs)
      : ANALYZE_MODELS_TIMEOUT_MS;
  const timeoutMs = Math.max(1, Math.min(requestedMs, ANALYZE_MODELS_TIMEOUT_MS));
  const cwd = resolve(options.cwd ?? process.cwd());

  return new Promise((resolvePromise) => {
    let stdout = "";
    let settled = false;
    let child: ReturnType<typeof spawn> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (models: readonly string[], fallback: boolean, error?: string): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      try {
        child?.stdout?.destroy();
        child?.stderr?.destroy();
      } catch {
        // Streams may already be closed.
      }
      resolvePromise({
        models: orderModelsWithDefault(models),
        fallback,
        ...(error !== undefined ? { error } : {}),
      });
    };

    timer = setTimeout(() => {
      try {
        child?.kill("SIGKILL");
      } catch {
        // Process may already be gone.
      }
      finish([], true, `timeout ${timeoutMs}ms`);
    }, timeoutMs);

    try {
      child = spawn(command, ["models"], {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env },
      });
    } catch (error) {
      finish([], true, errorMessage(error));
      return;
    }

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout = appendCapped(stdout, chunk);
    });
    child.stderr?.resume();
    child.once("error", (error: Error) => {
      finish([], true, errorMessage(error));
    });
    child.once("close", (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      if (code !== 0) {
        finish([], true, `exit ${code ?? signal ?? "null"}`);
        return;
      }
      const parsed = parseOpencodeModels(stdout);
      if (parsed.length === 0) {
        finish([], true, "empty output");
        return;
      }
      finish(parsed, false);
    });
  });
}

function readPath(obj: unknown, path: readonly string[]): unknown {
  let current: unknown = obj;
  for (const key of path) {
    if (!isObject(current)) return undefined;
    current = current[key];
  }
  return current;
}

function stringEnum(obj: unknown, path: readonly string[]): string[] {
  const value = readPath(obj, path);
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function extractAllowedActions(schema: JsonObject): string[] {
  const oneOf = readPath(schema, ["properties", "steps", "items", "oneOf"]);
  if (Array.isArray(oneOf)) {
    const actions: string[] = [];
    for (const entry of oneOf) {
      const action = readPath(entry, ["properties", "action", "const"]);
      if (typeof action === "string" && !actions.includes(action)) actions.push(action);
    }
    if (actions.length > 0) return actions;
  }
  return [...DEFAULT_ACTIONS];
}

function buildTaskDefinitions(
  cwd: string,
  schemaActions: readonly string[],
  authMode: AuthMode = ANALYZE_DEFAULT_AUTH_MODE,
): AnalysisTask[] {
  const tmpDir = resolve(cwd, TMP_REL);
  const stackRel = `${TMP_REL}/stack-routes.json`;
  const selectorsRel = `${TMP_REL}/selectors.json`;
  const flowsRel = `${TMP_REL}/flows.json`;
  const authRel = `${TMP_REL}/auth.json`;
  const stackLogRel = `${TMP_REL}/stack-routes.log`;
  const selectorsLogRel = `${TMP_REL}/selectors.log`;
  const flowsLogRel = `${TMP_REL}/flows.log`;
  const authLogRel = `${TMP_REL}/auth.log`;
  const actionsText = schemaActions.join(", ");

  const stackPrompt = [
    "You are an isolated headless QA analysis worker with fresh context.",
    `Project working directory: ${cwd}`,
    `Read the project's package.json, vite.config.* / build config, router/route definitions and API sources as needed.`,
    "Do not modify any project file. Do not start servers, install packages or run destructive commands.",
    `Your ONLY write target is this file: ${stackRel}`,
    "Write strictly valid JSON (UTF-8, no markdown fences, no comments) with this shape:",
    "{",
    '  "targetType": "vite-pwa | web-url | ios-native | android-native | desktop-app",',
    '  "baseUrl": "http://127.0.0.1:4173",',
    '  "serverCommand": "npm run dev -- --host 127.0.0.1 --port 4173 (or null)",',
    '  "rootSelector": "optional string",',
    '  "blockExternal": true,',
    '  "allowHosts": [],',
    '  "mockRoutes": [{"url": "/api/example", "method": "GET", "status": 200, "body": {}}],',
    '  "stack": ["vite", "react"],',
    '  "routes": [{"path": "/", "name": "home", "description": "..."}],',
    '  "api": [{"method": "GET", "url": "/api/items", "description": "..."}],',
    '  "notes": "short notes"',
    "}",
    "Detect stack frameworks, target type, dev server URL/command, all routes/screens and all API endpoints you can find.",
    "If something is unknown, use an empty array or empty string; keep keys valid.",
    "After writing the file, reply with a one-line confirmation only.",
  ].join("\n");

  const selectorsPrompt = [
    "You are an isolated headless QA analysis worker with fresh context.",
    `Project working directory: ${cwd}`,
    "Analyze UI source files (HTML, JSX/TSX, Vue/Svelte templates, etc.) for interactive elements and accessible names.",
    "Do not modify any project file. Do not start servers, install packages or run destructive commands.",
    `Your ONLY write target is this file: ${selectorsRel}`,
    "Write strictly valid JSON (UTF-8, no markdown fences, no comments) with this shape:",
    "{",
    '  "testIds": ["every existing data-testid value"],',
    '  "roles": [{"role": "button", "name": "accessible name"}],',
    '  "labels": ["form labels"],',
    '  "texts": ["visible button/link/heading texts"],',
    '  "missingTestIds": [{"screen": "/", "element": "description of control", "suggestedTestId": "kebab-case-id", "reason": "why it needs testId"}],',
    '  "notes": "short notes"',
    "}",
    "List ALL existing data-testid attributes. For key interactive elements (buttons, inputs, nav links, tabs) lacking a data-testid, add an entry to missingTestIds with a stable suggestedTestId.",
    "After writing the file, reply with a one-line confirmation only.",
  ].join("\n");

  const flowsPrompt = [
    "You are an isolated headless QA analysis worker with fresh context.",
    `Project working directory: ${cwd}`,
    "Read qa/schema.json for allowed step actions and locator shapes. Inspect the project's UI/routes to understand key screens.",
    "Do not modify any project file. Do not start servers, install packages or run destructive commands.",
    `Your ONLY write target is this file: ${flowsRel}`,
    "Write strictly valid JSON (UTF-8, no markdown fences, no comments) with this shape:",
    "{",
    '  "steps": [{"action": "goto", "url": "/"}],',
    '  "flows": [{"id": "main-flow", "name": "Main flow", "description": "short description", "steps": [{"action": "goto", "url": "/"}, {"action": "checkLayout", "checks": ["no-horizontal-overflow"]}]}],',
    '  "notes": "short notes"',
    "}",
    "Rules:",
    "- Produce short flows for key screens (typically 2-8 flows, 1-5 steps each, at most 500 steps total).",
    `- Use ONLY actions defined in qa/schema.json: ${actionsText}.`,
    '- Use ONLY locator shapes allowed by qa/schema.json: {"testId":"..."} or {"role":"...","name":"..."} or {"label":"..."} or {"text":"...","nth":0}.',
    "- Never use CSS selectors, XPath, querySelector, placeholder keys or any other locator properties.",
    "- Flow ids must match ^[a-z][a-z0-9]*(?:[-_.][a-z0-9]+)*$ (max 64 chars).",
    "- Start each flow with goto; avoid destructive actions.",
    "- Top-level 'steps' is the main smoke flow; each flow must have at least one step.",
    "After writing the file, reply with a one-line confirmation only.",
  ].join("\n");

  const authPrompt = [
    "You are an isolated headless QA analysis worker with fresh context.",
    `Project working directory: ${cwd}`,
    `Test auth mode requested: ${authMode}.`,
    "Inspect the project's source code only to locate authentication guards/middleware, protected routes, auth/login/logout/refresh routes and API endpoints, and the exact localStorage/sessionStorage/cookie keys and cookie names used for authentication.",
    "Do NOT query any database. Do NOT call external OAuth/SSO/network endpoints. Do NOT run servers, install packages or run destructive commands. Do NOT read .env files, secrets directories, private keys or credential dumps.",
    "Never copy real tokens, passwords or secrets: use synthetic placeholder values prefixed with qa-mock- and never real credentials.",
    "Do not modify any project file.",
    `Your ONLY write target is this file: ${authRel}`,
    "Write strictly valid JSON (UTF-8, no markdown fences, no comments) with this shape:",
    "{",
    '  "authDetected": true,',
    '  "authGuards": ["middleware or file/guard description"],',
    '  "storageKeys": [{"area": "local | session | cookie", "key": "storage key name"}],',
    '  "cookieNames": ["cookie name"],',
    '  "authRoutes": ["/login", "/api/auth/login"],',
    '  "loginRoute": "/login",',
    '  "protectedRoutes": ["/dashboard"],',
    '  "recommendedMode": "mock-session | storage-state",',
    '  "mockRoutes": [{"url": "/api/auth/session", "method": "GET", "status": 200, "body": {"authenticated": true, "user": {"id": "qa-mock-user", "email": "qa-mock@example.test"}, "token": "qa-mock-session-token-not-a-secret"}}],',
    '  "seed": {"localStorage": {"authToken": "qa-mock-session-token-not-a-secret"}, "sessionStorage": {}, "cookies": [{"name": "session", "value": "qa-mock-session-not-a-secret", "path": "/"}]},',
    '  "notes": "short notes"',
    "}",
    "Include exact storage/cookie key names found in code, synthetic seed values for them, and mockRoutes for the auth API endpoints so E2E can run without a real backend or OAuth.",
    "After writing the file, reply with a one-line confirmation only.",
  ].join("\n");

  const tasks: AnalysisTask[] = [
    {
      id: "stack-routes",
      outputPath: resolve(tmpDir, "stack-routes.json"),
      outputRel: stackRel,
      logPath: resolve(tmpDir, "stack-routes.log"),
      logRel: stackLogRel,
      prompt: stackPrompt,
    },
    {
      id: "selectors",
      outputPath: resolve(tmpDir, "selectors.json"),
      outputRel: selectorsRel,
      logPath: resolve(tmpDir, "selectors.log"),
      logRel: selectorsLogRel,
      prompt: selectorsPrompt,
    },
    {
      id: "flows",
      outputPath: resolve(tmpDir, "flows.json"),
      outputRel: flowsRel,
      logPath: resolve(tmpDir, "flows.log"),
      logRel: flowsLogRel,
      prompt: flowsPrompt,
    },
  ];
  if (authMode !== "off") {
    tasks.push({
      id: "auth",
      outputPath: resolve(tmpDir, "auth.json"),
      outputRel: authRel,
      logPath: resolve(tmpDir, "auth.log"),
      logRel: authLogRel,
      prompt: authPrompt,
    });
  }
  return tasks;
}

function appendCapped(current: string, chunk: string): string {
  const next = current + chunk;
  return next.length > MAX_OUTPUT_CHARS ? next.slice(next.length - MAX_OUTPUT_CHARS) : next;
}

function runOpencode(invocation: InvocationBase & { prompt: string; signal: AbortSignal | undefined }): Promise<OpencodeResult> {
  return new Promise((resolvePromise) => {
    const startedAt = Date.now();
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let spawnError: string | null = null;
    let child: ReturnType<typeof spawn> | undefined;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let forceTimer: ReturnType<typeof setTimeout> | undefined;

    const clearTimers = (): void => {
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      if (forceTimer !== undefined) clearTimeout(forceTimer);
      timeoutTimer = undefined;
      killTimer = undefined;
      forceTimer = undefined;
    };

    const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      clearTimers();
      invocation.signal?.removeEventListener("abort", onAbort);
      try {
        child?.stdout?.destroy();
        child?.stderr?.destroy();
      } catch {
        // Streams may already be closed.
      }
      resolvePromise({
        code,
        signal,
        stdout,
        stderr,
        timedOut,
        aborted,
        spawnError,
        durationMs: Date.now() - startedAt,
      });
    };

    const killTree = (signal: NodeJS.Signals): void => {
      if (!child || child.pid === undefined) return;
      try {
        if (process.platform !== "win32") {
          process.kill(-child.pid, signal);
        } else {
          child.kill(signal);
        }
      } catch {
        try {
          child.kill(signal);
        } catch {
          // Process already gone.
        }
      }
    };

    const onAbort = (): void => {
      if (settled) return;
      aborted = true;
      killTree("SIGKILL");
      if (forceTimer === undefined) {
        forceTimer = setTimeout(() => finish(null, "SIGKILL"), 2000);
      }
    };

    if (invocation.signal?.aborted) {
      resolvePromise({
        code: null,
        signal: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        aborted: true,
        spawnError: null,
        durationMs: 0,
      });
      return;
    }

    try {
      child = spawn(invocation.command, ["run", "--model", invocation.model, invocation.prompt], {
        cwd: invocation.cwd,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env },
        detached: process.platform !== "win32",
      });
    } catch (error) {
      resolvePromise({
        code: null,
        signal: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        aborted: false,
        spawnError: errorMessage(error),
        durationMs: Date.now() - startedAt,
      });
      return;
    }

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout = appendCapped(stdout, chunk);
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr = appendCapped(stderr, chunk);
    });
    child.once("error", (error: Error) => {
      spawnError = errorMessage(error);
      finish(null, null);
    });
    child.once("close", (code, signal) => {
      finish(code, signal);
    });

    invocation.signal?.addEventListener("abort", onAbort, { once: true });
    if (invocation.signal?.aborted) onAbort();

    if (invocation.timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        killTree("SIGTERM");
        killTimer = setTimeout(() => {
          killTree("SIGKILL");
        }, 1000);
        forceTimer = setTimeout(() => finish(null, "SIGKILL"), 3000);
      }, Math.max(1, invocation.timeoutMs));
    }
  });
}

function stripCodeFence(text: string): string {
  const trimmed = text.trim();
  const match = /^```(?:json)?\s*([\s\S]*?)```$/i.exec(trimmed);
  return match?.[1]?.trim() ?? trimmed;
}

function tryParseJson(text: string): unknown | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

function extractBalancedJson(text: string, start: number): string | undefined {
  const open = text[start];
  if (open !== "{" && open !== "[") return undefined;
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const ch = text[index]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  return undefined;
}

function parseJsonLoose(text: string): unknown | undefined {
  const cleaned = stripCodeFence(text).trim();
  const direct = tryParseJson(cleaned);
  if (direct !== undefined) return direct;
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fenceMatch?.[1]) {
    const fenced = tryParseJson(fenceMatch[1]);
    if (fenced !== undefined) return fenced;
  }
  for (let index = 0; index < cleaned.length; index += 1) {
    const ch = cleaned[index];
    if (ch !== "{" && ch !== "[") continue;
    const candidate = extractBalancedJson(cleaned, index);
    if (!candidate) continue;
    const parsed = tryParseJson(candidate);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

function tailText(text: string, max = 800): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  return `...${trimmed.slice(trimmed.length - max)}`;
}

function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

class AnalyzeProgress {
  private readonly tty: boolean;
  private readonly ui: Ui;
  private readonly onProgress: ((message: string) => void) | undefined;
  private readonly write: (text: string) => void;
  private readonly startedAt = Date.now();
  private readonly frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  private readonly active = new Map<string, number>();
  private total = 0;
  private completed = 0;
  private model = "";
  private phaseLabel = "Идёт анализ...";
  private frameIndex = 0;
  private spinner: ReturnType<typeof setInterval> | undefined;
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private lineActive = false;
  private stopped = false;
  private readonly onProcessExit = (): void => {
    if (this.tty && !this.stopped) process.stderr.write("\u001b[?25h");
  };

  constructor(options: { readonly onProgress?: ((message: string) => void) | undefined }) {
    this.ui = createUi(process.stderr);
    this.tty = Boolean(process.stderr.isTTY) && process.env.TERM !== "dumb";
    this.onProgress = options.onProgress;
    this.write = (text) => {
      process.stderr.write(text);
    };
  }

  start(total: number, concurrency: number, model: string, timeoutMs: number): void {
    this.total = total;
    this.completed = 0;
    this.model = model;
    this.phaseLabel = "Идёт анализ...";
    this.emit(
      `[analyze] ${total} изолированные задачи, concurrency=${Math.max(1, Math.min(concurrency, total))}, model=${model}, timeout=${formatTimeout(timeoutMs)}`,
    );
    if (this.tty) {
      process.once("exit", this.onProcessExit);
      this.write("\u001b[?25l");
      this.render();
      this.spinner = setInterval(() => {
        this.frameIndex = (this.frameIndex + 1) % this.frames.length;
        this.render();
      }, 90);
      this.spinner.unref();
    } else {
      this.heartbeat = setInterval(() => {
        this.emit(this.plainStatus());
      }, PROGRESS_HEARTBEAT_MS);
      this.heartbeat.unref();
    }
  }

  taskStart(id: string): void {
    this.active.set(id, Date.now());
    this.emit(`[analyze] ${id}: запуск opencode run (${this.model})`);
    this.render();
  }

  taskDone(id: string, message: string): void {
    this.active.delete(id);
    this.completed += 1;
    this.emit(message);
    this.render();
  }

  taskFailed(id: string, message: string): void {
    this.active.delete(id);
    this.emit(message);
    this.render();
  }

  beginFix(attempt: number, maxAttempts: number): void {
    this.active.clear();
    this.active.set(`fix-${attempt}`, Date.now());
    this.phaseLabel = `Исправление qa validate (${attempt}/${maxAttempts})...`;
    this.emit(`[analyze] qa validate: ошибка, точечное исправление ${attempt}/${maxAttempts}`);
    this.render();
  }

  endFix(attempt: number, failed: boolean, statusText: string, logRel: string): void {
    this.active.delete(`fix-${attempt}`);
    this.phaseLabel = "Проверка qa/test-plan.json...";
    if (failed) {
      this.emit(`[analyze] исправление ${attempt}: ошибка opencode (${statusText}), лог: ${logRel}`);
    } else {
      this.emit(`[analyze] исправление ${attempt}: завершено`);
    }
    this.render();
  }

  setPhase(label: string): void {
    this.phaseLabel = label;
    this.active.clear();
    this.render();
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.spinner !== undefined) {
      clearInterval(this.spinner);
      this.spinner = undefined;
    }
    if (this.heartbeat !== undefined) {
      clearInterval(this.heartbeat);
      this.heartbeat = undefined;
    }
    if (this.tty) {
      process.removeListener("exit", this.onProcessExit);
      if (this.lineActive) this.write("\r\u001b[2K");
      this.write("\u001b[?25h");
      this.lineActive = false;
    }
  }

  private emit(message: string): void {
    if (this.onProgress !== undefined) {
      this.onProgress(message);
      return;
    }
    if (!this.tty) this.write(`${message}\n`);
  }

  private activeList(): string {
    const ids = [...this.active.keys()];
    return ids.length > 0 ? ids.join(", ") : "нет";
  }

  private plainStatus(): string {
    const elapsed = formatElapsed(Date.now() - this.startedAt);
    return `[analyze] ${this.phaseLabel} ${elapsed} · активны: ${this.activeList()} · готово ${this.completed}/${this.total}`;
  }

  private render(): void {
    if (!this.tty || this.stopped) return;
    const frame = this.frames[this.frameIndex] ?? "⠋";
    const parts = [
      `${this.ui.cyan(frame)} ${this.ui.bold(this.phaseLabel)}`,
      this.ui.dim(formatElapsed(Date.now() - this.startedAt)),
    ];
    if (this.total > 0) {
      parts.push(this.ui.dim(`активны: ${this.activeList()}`));
      parts.push(this.ui.dim(`готово ${this.completed}/${this.total}`));
    }
    const rawColumns = process.stderr.columns;
    const columns = rawColumns !== undefined && rawColumns > 0 ? rawColumns : 80;
    const clipped = truncateAnsi(parts.join(" · "), Math.max(20, columns - 1));
    this.write(`\r\u001b[2K${clipped}`);
    this.lineActive = true;
  }
}

async function executeTask(
  task: AnalysisTask,
  base: InvocationBase,
  signal: AbortSignal | undefined,
  progress: AnalyzeProgress,
): Promise<unknown> {
  progress.taskStart(task.id);
  const result = await runOpencode({
    command: base.command,
    model: base.model,
    cwd: base.cwd,
    timeoutMs: base.timeoutMs,
    prompt: task.prompt,
    signal,
  });

  const logText = [
    `task: ${task.id}`,
    `model: ${base.model}`,
    `timeoutMs: ${base.timeoutMs}`,
    `durationMs: ${result.durationMs}`,
    `exitCode: ${result.code ?? "null"}`,
    `signal: ${result.signal ?? "null"}`,
    `timedOut: ${result.timedOut}`,
    `aborted: ${result.aborted}`,
    `spawnError: ${result.spawnError ?? ""}`,
    "--- stdout ---",
    result.stdout,
    "--- stderr ---",
    result.stderr,
    "",
  ].join("\n");
  try {
    await writeFile(task.logPath, logText, "utf8");
  } catch {
    // Logging must never hide the real task result.
  }

  let fileRaw: string | null = null;
  try {
    fileRaw = await readFile(task.outputPath, "utf8");
  } catch {
    fileRaw = null;
  }

  let parsed: unknown;
  let hadInvalidFile = false;
  if (fileRaw !== null) {
    parsed = parseJsonLoose(fileRaw);
    if (parsed === undefined) hadInvalidFile = true;
  }
  if (parsed === undefined) {
    const fromStdout = parseJsonLoose(result.stdout);
    if (fromStdout !== undefined) parsed = fromStdout;
  }

  if (parsed !== undefined) {
    try {
      await writeFile(task.outputPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
    } catch {
      // The worker's own file is already present; continue.
    }
    progress.taskDone(
      task.id,
      `[analyze] ${task.id}: готово${result.timedOut ? " (ответ получен до таймаута)" : ""}`,
    );
    return parsed;
  }

  const logNote = `лог: ${task.logRel}`;
  if (result.spawnError) {
    progress.taskFailed(task.id, `[analyze] ${task.id}: ошибка запуска (${logNote})`);
    throw new Error(`failed to start opencode (${base.command}): ${result.spawnError} (${logNote})`);
  }
  if (result.timedOut) {
    progress.taskFailed(task.id, `[analyze] ${task.id}: таймаут ${base.timeoutMs}ms (${logNote})`);
    throw new Error(`opencode run timed out after ${base.timeoutMs}ms for task ${task.id} (${logNote})`);
  }
  if (result.aborted) {
    progress.taskFailed(task.id, `[analyze] ${task.id}: отменено (${logNote})`);
    throw new Error(`opencode run was cancelled for task ${task.id} (${logNote})`);
  }
  if (result.code !== 0 || result.signal !== null) {
    const status = formatExitStatus(result.code, result.signal);
    const details = tailText(result.stderr) || tailText(result.stdout);
    progress.taskFailed(task.id, `[analyze] ${task.id}: ошибка opencode (${status}), ${logNote}`);
    throw new Error(
      `opencode run failed for task ${task.id} (${status}), ${logNote}${details ? `: ${details}` : ""}`,
    );
  }
  if (hadInvalidFile) {
    progress.taskFailed(task.id, `[analyze] ${task.id}: некорректный JSON (${logNote})`);
    throw new Error(`worker ${task.id} wrote invalid JSON to ${task.outputRel} (${logNote})`);
  }
  progress.taskFailed(task.id, `[analyze] ${task.id}: файл не создан (${logNote})`);
  throw new Error(`worker ${task.id} did not write ${task.outputRel} (${logNote})`);
}

async function runAnalysisTasks(
  tasks: readonly AnalysisTask[],
  base: InvocationBase,
  concurrency: number,
  progress: AnalyzeProgress,
): Promise<unknown[]> {
  const controller = new AbortController();
  const results: unknown[] = new Array(tasks.length);
  let nextIndex = 0;
  let firstError: unknown;
  const workerCount = Math.max(1, Math.min(concurrency, tasks.length));

  const worker = async (): Promise<void> => {
    while (!controller.signal.aborted) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= tasks.length) return;
      const task = tasks[index]!;
      try {
        results[index] = await executeTask(task, base, controller.signal, progress);
      } catch (error) {
        if (firstError === undefined) {
          firstError = error;
          controller.abort();
        }
        return;
      }
    }
  };

  const workers: Array<Promise<void>> = [];
  for (let index = 0; index < workerCount; index += 1) workers.push(worker());
  await Promise.all(workers);
  if (firstError !== undefined) throw firstError;
  return results;
}

function requiredString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  if (value.trim().length === 0 || value.length > maxLength) return undefined;
  return value;
}

function truncateString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLength);
}

function optionalString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  if (value.length > maxLength) return undefined;
  return value;
}

function optInteger(value: unknown, min: number, max: number): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max
    ? value
    : undefined;
}

function optNumber(value: unknown, min: number, max: number): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max
    ? value
    : undefined;
}

function normalizeTarget(raw: unknown): JsonObject | undefined {
  if (!isObject(raw)) return undefined;
  const testId = requiredString(raw.testId, 256);
  if (testId !== undefined) return { testId };
  const role = requiredString(raw.role, 64);
  const name = requiredString(raw.name, 500);
  if (role !== undefined && name !== undefined) return { role, name };
  const label = requiredString(raw.label, 500);
  if (label !== undefined) return { label };
  const text = requiredString(raw.text, 2000);
  if (text !== undefined) {
    const target: JsonObject = { text };
    const nth = optInteger(raw.nth, 0, 10000);
    if (nth !== undefined) target.nth = nth;
    return target;
  }
  return undefined;
}

function normalizeChecks(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const allowed = new Set(["no-horizontal-overflow", "within-viewport", "tap-target-size"]);
  const checks: string[] = [];
  for (const item of raw) {
    if (typeof item === "string" && allowed.has(item) && !checks.includes(item)) {
      checks.push(item);
    }
  }
  return checks.length > 0 ? checks.slice(0, 3) : undefined;
}

function normalizeStep(raw: unknown): JsonObject | undefined {
  if (!isObject(raw) || typeof raw.action !== "string") return undefined;
  const action = raw.action;
  switch (action) {
    case "goto": {
      const url = requiredString(raw.url, 2048);
      return url === undefined ? undefined : { action, url };
    }
    case "reload":
      return { action };
    case "setStorage": {
      const area = raw.area === "local" || raw.area === "session" ? raw.area : undefined;
      const key = requiredString(raw.key, 512);
      if (area === undefined || key === undefined) return undefined;
      const value = typeof raw.value === "string" ? raw.value.slice(0, 100000) : "";
      return { action, area, key, value };
    }
    case "tap": {
      const target = normalizeTarget(raw.target);
      return target === undefined ? undefined : { action, target };
    }
    case "fill": {
      const target = normalizeTarget(raw.target);
      if (target === undefined) return undefined;
      if (typeof raw.value !== "string") return undefined;
      return { action, target, value: raw.value.slice(0, 100000) };
    }
    case "select": {
      const target = normalizeTarget(raw.target);
      if (target === undefined) return undefined;
      if (typeof raw.value === "string") return { action, target, value: raw.value };
      if (Array.isArray(raw.value)) {
        const values = raw.value.filter((item): item is string => typeof item === "string").slice(0, 100);
        if (values.length === 0) return undefined;
        return { action, target, value: values };
      }
      return undefined;
    }
    case "scrollTo": {
      const target = normalizeTarget(raw.target);
      if (target === undefined) return undefined;
      const block =
        raw.block === "start" || raw.block === "center" || raw.block === "end" || raw.block === "nearest"
          ? raw.block
          : undefined;
      const step: JsonObject = { action, target };
      if (block !== undefined) step.block = block;
      return step;
    }
    case "pressKey": {
      const key = requiredString(raw.key, 64);
      if (key === undefined) return undefined;
      const step: JsonObject = { action, key };
      const target = normalizeTarget(raw.target);
      if (target !== undefined) step.target = target;
      return step;
    }
    case "waitFor": {
      const target = normalizeTarget(raw.target);
      if (target === undefined) return undefined;
      const step: JsonObject = { action, target };
      if (raw.state === "visible" || raw.state === "hidden" || raw.state === "attached" || raw.state === "detached") {
        step.state = raw.state;
      }
      const timeoutMs = optInteger(raw.timeoutMs, 0, 600000);
      if (timeoutMs !== undefined) step.timeoutMs = timeoutMs;
      return step;
    }
    case "assertVisible":
    case "assertHidden": {
      const target = normalizeTarget(raw.target);
      if (target === undefined) return undefined;
      const step: JsonObject = { action, target };
      const timeoutMs = optInteger(raw.timeoutMs, 0, 600000);
      if (timeoutMs !== undefined) step.timeoutMs = timeoutMs;
      return step;
    }
    case "assertText": {
      const target = normalizeTarget(raw.target);
      if (target === undefined || typeof raw.text !== "string") return undefined;
      const step: JsonObject = { action, target, text: raw.text.slice(0, 10000) };
      if (typeof raw.exact === "boolean") step.exact = raw.exact;
      const timeoutMs = optInteger(raw.timeoutMs, 0, 600000);
      if (timeoutMs !== undefined) step.timeoutMs = timeoutMs;
      return step;
    }
    case "checkLayout": {
      const step: JsonObject = { action };
      const target = normalizeTarget(raw.target);
      if (target !== undefined) step.target = target;
      const checks = normalizeChecks(raw.checks);
      if (checks !== undefined) step.checks = checks;
      const maxLoadingMs = optInteger(raw.maxLoadingMs, 0, 120000);
      if (maxLoadingMs !== undefined) step.maxLoadingMs = maxLoadingMs;
      return step;
    }
    case "screenshot": {
      const rawName = truncateString(raw.name, 120);
      const name =
        rawName !== undefined && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(rawName) ? rawName : "screenshot";
      const step: JsonObject = { action, name };
      const target = normalizeTarget(raw.target);
      if (target !== undefined) step.target = target;
      if (typeof raw.fullPage === "boolean") step.fullPage = raw.fullPage;
      if (Array.isArray(raw.maskTargets)) {
        const masks: unknown[] = [];
        for (const item of raw.maskTargets.slice(0, 64)) {
          if (typeof item === "string") {
            const maskString = requiredString(item, 512);
            if (maskString !== undefined) masks.push(maskString);
          } else {
            const maskTarget = normalizeTarget(item);
            if (maskTarget !== undefined) masks.push(maskTarget);
          }
        }
        if (masks.length > 0) step.maskTargets = masks;
      }
      const maxDiffRatio = optNumber(raw.maxDiffRatio, 0, 1);
      if (maxDiffRatio !== undefined) step.maxDiffRatio = maxDiffRatio;
      const pixelThreshold = optNumber(raw.pixelThreshold, 0, 1);
      if (pixelThreshold !== undefined) step.pixelThreshold = pixelThreshold;
      return step;
    }
    case "checkMotion": {
      const step: JsonObject = { action };
      const target = normalizeTarget(raw.target);
      if (target !== undefined) step.target = target;
      if (raw.trigger === "auto" || raw.trigger === "none" || raw.trigger === "tap" || raw.trigger === "hover" || raw.trigger === "focus") {
        step.trigger = raw.trigger;
      }
      const triggerTarget = normalizeTarget(raw.triggerTarget);
      if (triggerTarget !== undefined) step.triggerTarget = triggerTarget;
      const property = requiredString(raw.property, 64);
      if (property !== undefined) step.property = property;
      const sampleAtRatio = optNumber(raw.sampleAtRatio, 0, 1);
      if (sampleAtRatio !== undefined) step.sampleAtRatio = sampleAtRatio;
      const durationMs = optInteger(raw.durationMs, 1, 60000);
      if (durationMs !== undefined) step.durationMs = durationMs;
      const maxFrameMs = optInteger(raw.maxFrameMs, 1, 60000);
      if (maxFrameMs !== undefined) step.maxFrameMs = maxFrameMs;
      const maxHorizontalDriftPx = optNumber(raw.maxHorizontalDriftPx, 0, 1000);
      if (maxHorizontalDriftPx !== undefined) step.maxHorizontalDriftPx = maxHorizontalDriftPx;
      if (typeof raw.captureMidframe === "boolean") step.captureMidframe = raw.captureMidframe;
      return step;
    }
    case "checkReducedMotion": {
      const step: JsonObject = { action };
      const target = normalizeTarget(raw.target);
      if (target !== undefined) step.target = target;
      const maxDurationMs = optInteger(raw.maxDurationMs, 0, 60000);
      if (maxDurationMs !== undefined) step.maxDurationMs = maxDurationMs;
      return step;
    }
    default:
      return undefined;
  }
}

function normalizeSteps(raw: unknown): JsonObject[] {
  if (!Array.isArray(raw)) return [];
  const steps: JsonObject[] = [];
  for (const item of raw) {
    const step = normalizeStep(item);
    if (step !== undefined) steps.push(step);
    if (steps.length >= 500) break;
  }
  return steps;
}

function sanitizeFlowId(raw: unknown, index: number, used: Set<string>): string {
  let base =
    typeof raw === "string"
      ? raw
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9._-]+/g, "-")
          .replace(/^[^a-z]+/, "")
          .replace(/[-_.]{2,}/g, "-")
          .replace(/[-_.]+$/g, "")
      : "";
  if (base.length > 64) base = base.slice(0, 64).replace(/[-_.]+$/g, "");
  if (!FLOW_ID_RE.test(base)) base = `flow-${index + 1}`;
  let id = base;
  let counter = 2;
  while (used.has(id)) {
    const suffix = `-${counter}`;
    const head = base.slice(0, Math.max(1, 64 - suffix.length)).replace(/[-_.]+$/g, "");
    id = `${head}${suffix}`;
    if (!FLOW_ID_RE.test(id)) id = `flow-${index + 1}-${counter}`;
    counter += 1;
  }
  used.add(id);
  return id;
}

interface RouteInfo {
  path: string;
  name?: string;
  description?: string;
}

function extractRoutes(stack: JsonObject): RouteInfo[] {
  const raw = Array.isArray(stack.routes) ? stack.routes : [];
  const routes: RouteInfo[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      const path = requiredString(item, 2048);
      if (path !== undefined) routes.push({ path });
      continue;
    }
    if (!isObject(item)) continue;
    const path = requiredString(item.path ?? item.url ?? item.route, 2048);
    if (path === undefined) continue;
    const route: RouteInfo = { path };
    const name = truncateString(item.name, 160);
    if (name !== undefined) route.name = name;
    const description = truncateString(item.description, 500);
    if (description !== undefined) route.description = description;
    routes.push(route);
    if (routes.length >= 200) break;
  }
  return routes;
}

function normalizeFlowsPayload(payload: unknown): { flows: JsonObject[]; topSteps: JsonObject[] } {
  const rawFlows = Array.isArray(payload)
    ? payload
    : isObject(payload) && Array.isArray(payload.flows)
      ? payload.flows
      : [];
  const rawTop =
    isObject(payload) && Array.isArray(payload.steps)
      ? payload.steps
      : isObject(payload) && Array.isArray(payload.topLevelSteps)
        ? payload.topLevelSteps
        : [];

  const usedIds = new Set<string>();
  const flows: JsonObject[] = [];
  for (let index = 0; index < rawFlows.length && flows.length < 100; index += 1) {
    const item = rawFlows[index];
    if (!isObject(item)) continue;
    const steps = normalizeSteps(item.steps);
    if (steps.length === 0) continue;
    const flow: JsonObject = {
      id: sanitizeFlowId(item.id, index, usedIds),
      steps,
    };
    const name = truncateString(item.name, 160);
    if (name !== undefined) flow.name = name;
    const description = truncateString(item.description, 1000);
    if (description !== undefined) flow.description = description;
    flows.push(flow);
  }

  return { flows, topSteps: normalizeSteps(rawTop) };
}

function normalizeSelectorsPayload(payload: unknown): {
  testIds: string[];
  missing: MissingTestId[];
  rolesCount: number;
} {
  const obj = isObject(payload) ? payload : {};
  const testIdsSource = Array.isArray(obj.testIds)
    ? obj.testIds
    : Array.isArray(obj.testids)
      ? obj.testids
      : [];
  const testIds: string[] = [];
  for (const item of testIdsSource) {
    if (typeof item !== "string") continue;
    const value = item.trim();
    if (value && !testIds.includes(value)) testIds.push(value);
  }

  const missingSource = Array.isArray(obj.missingTestIds)
    ? obj.missingTestIds
    : Array.isArray(obj.missingTestids)
      ? obj.missingTestids
      : Array.isArray(obj.missing)
        ? obj.missing
        : [];
  const missing: MissingTestId[] = [];
  const seen = new Set<string>();
  for (const item of missingSource) {
    let entry: MissingTestId | undefined;
    if (typeof item === "string" && item.trim()) {
      entry = { suggestedTestId: item.trim().slice(0, 256) };
    } else if (isObject(item)) {
      const suggested = truncateString(item.suggestedTestId ?? item.testId ?? item.id ?? item.suggested, 256);
      const screen = truncateString(item.screen ?? item.route ?? item.page ?? item.path, 256);
      const element = truncateString(item.element ?? item.control ?? item.description ?? item.name, 500);
      const reason = truncateString(item.reason ?? item.why, 500);
      if (suggested !== undefined || element !== undefined) {
        entry = {};
        if (suggested !== undefined) entry.suggestedTestId = suggested;
        if (screen !== undefined) entry.screen = screen;
        if (element !== undefined) entry.element = element;
        if (reason !== undefined) entry.reason = reason;
      }
    }
    if (entry === undefined) continue;
    const key = `${entry.suggestedTestId ?? ""}|${entry.screen ?? ""}|${entry.element ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    missing.push(entry);
  }

  return {
    testIds,
    missing,
    rolesCount: Array.isArray(obj.roles) ? obj.roles.length : 0,
  };
}

function normalizeAllowHosts(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const hosts: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    if (item.length < 1 || item.length > 253 || !ALLOWED_HOST_RE.test(item)) continue;
    hosts.push(item);
    if (hosts.length >= 256) break;
  }
  return hosts;
}

function normalizeMockRoutes(raw: unknown): JsonObject[] {
  if (!Array.isArray(raw)) return [];
  const methods = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
  const routes: JsonObject[] = [];
  for (const item of raw) {
    if (!isObject(item)) continue;
    const url = requiredString(item.url, 2048);
    if (url === undefined) continue;
    const methodRaw = typeof item.method === "string" ? item.method.toUpperCase() : "GET";
    const method = methods.has(methodRaw) ? methodRaw : "GET";
    const status = optInteger(item.status, 100, 599) ?? 200;
    const route: JsonObject = { url, method, status };
    if (isObject(item.headers)) {
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(item.headers)) {
        if (typeof value === "string") headers[key] = value;
      }
      if (Object.keys(headers).length > 0) route.headers = headers;
    }
    if (item.body !== undefined) route.body = item.body;
    const delayMs = optInteger(item.delayMs, 0, 60000);
    if (delayMs !== undefined) route.delayMs = delayMs;
    routes.push(route);
    if (routes.length >= 256) break;
  }
  return routes;
}

function extractGlobalChecks(schema: JsonObject): JsonObject {
  const props = readPath(schema, ["properties", "globalChecks", "properties"]);
  const checks: JsonObject = {};
  if (isObject(props)) {
    for (const [key, definition] of Object.entries(props)) {
      const defaultValue = readPath(definition, ["default"]);
      if (typeof defaultValue === "boolean") checks[key] = defaultValue;
      else if (typeof defaultValue === "number" && Number.isInteger(defaultValue)) checks[key] = defaultValue;
    }
  }
  if (Object.keys(checks).length > 0) return checks;
  return {
    consoleErrors: true,
    pageErrors: true,
    failedRequests: true,
    brokenImages: true,
    horizontalOverflow: true,
    minTapTargetPx: 44,
  };
}

function pickOne(values: readonly string[], preferred: string, fallback: string): string {
  if (values.includes(preferred)) return preferred;
  return values[0] ?? fallback;
}

function normalizeStackPayload(payload: unknown): JsonObject {
  const root = isObject(payload) ? payload : {};
  const nested = isObject(root.target) ? root.target : {};
  return { ...root, ...(Object.keys(nested).length > 0 ? nested : {}) };
}

type AuthEffectiveMode = "mock-session" | "storage-state";

interface NormalizedAuthPayload {
  readonly detected: boolean;
  readonly authGuards: string[];
  readonly storageKeys: Array<{ area: "local" | "session" | "cookie"; key: string }>;
  readonly cookieNames: string[];
  readonly authRoutes: string[];
  readonly loginRoute?: string;
  readonly protectedRoutes: string[];
  readonly mockRoutes: JsonObject[];
  readonly seed: {
    localStorage: Record<string, string>;
    sessionStorage: Record<string, string>;
    cookies: JsonObject[];
  };
  readonly recommendedMode?: AuthEffectiveMode;
  readonly notes?: string;
}

interface PreparedAuthPlan {
  readonly mode: AuthEffectiveMode;
  readonly detected: boolean;
  readonly mockRoutes: JsonObject[];
  readonly targetAuth: JsonObject;
  readonly storageStatePath?: string;
  readonly generatedFiles: string[];
  readonly summary: string;
}

function safeSyntheticValue(key: string): string {
  if (/token|jwt|access|refresh|bearer|auth/i.test(key)) return "qa-mock-token-not-a-secret";
  if (/user|profile|account|email|name/i.test(key)) return "qa-mock-user";
  if (/session|sid/i.test(key)) return "qa-mock-session-not-a-secret";
  return "qa-mock-value-not-a-secret";
}

function sanitizeMockSeedValue(value: unknown, key: string): string {
  if (typeof value !== "string") return safeSyntheticValue(key);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 512) return safeSyntheticValue(key);
  if (/^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\./.test(trimmed)) return safeSyntheticValue(key);
  if (/^(?:sk|ghp|gho|glpat|xox[baprs])[-_][A-Za-z0-9_-]{8,}/i.test(trimmed)) return safeSyntheticValue(key);
  return trimmed;
}

function normalizeStringRecord(raw: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  if (!isObject(raw)) return result;
  for (const [rawKey, value] of Object.entries(raw)) {
    const key = rawKey.trim().slice(0, 512);
    if (!key) continue;
    result[key] = sanitizeMockSeedValue(value, key);
    if (Object.keys(result).length >= 128) break;
  }
  return result;
}

function normalizeAuthStorageKeys(
  raw: unknown,
): Array<{ area: "local" | "session" | "cookie"; key: string }> {
  const out: Array<{ area: "local" | "session" | "cookie"; key: string }> = [];
  const seen = new Set<string>();
  const areaFrom = (value: unknown): "local" | "session" | "cookie" => {
    const text = typeof value === "string" ? value.toLowerCase() : "";
    if (text.includes("session")) return "session";
    if (text.includes("cookie")) return "cookie";
    return "local";
  };
  const add = (initialArea: "local" | "session" | "cookie", rawKey: string): void => {
    let area = initialArea;
    let key = rawKey.trim();
    if (!key) return;
    const prefix = /^(localStorage|local|sessionStorage|session|cookies?|cookie)[:.](\S.*)$/i.exec(key);
    if (prefix) {
      area = areaFrom(prefix[1]);
      key = prefix[2]!.trim();
    }
    key = key.slice(0, 512);
    if (!key) return;
    const id = `${area}|${key}`;
    if (seen.has(id)) return;
    seen.add(id);
    out.push({ area, key });
  };
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (out.length >= 128) break;
      if (typeof item === "string") {
        add("local", item);
      } else if (isObject(item)) {
        const key = item.key ?? item.name ?? item.storageKey;
        if (typeof key === "string") {
          add(areaFrom(item.area ?? item.storage ?? item.type), key);
        }
      }
    }
  } else if (isObject(raw)) {
    for (const [areaName, list] of Object.entries(raw)) {
      if (out.length >= 128) break;
      if (Array.isArray(list)) {
        for (const item of list) {
          if (out.length >= 128) break;
          if (typeof item === "string") add(areaFrom(areaName), item);
          else if (isObject(item)) {
            const key = item.key ?? item.name ?? item.storageKey;
            if (typeof key === "string") add(areaFrom(item.area ?? areaName), key);
          }
        }
      } else if (typeof list === "string") {
        add(areaFrom(areaName), list);
      }
    }
  }
  return out;
}

function normalizeAuthNames(raw: unknown, maxItems: number, maxLen: number): string[] {
  const out: string[] = [];
  if (!Array.isArray(raw)) return out;
  for (const item of raw) {
    if (out.length >= maxItems) break;
    let value: string | undefined;
    if (typeof item === "string") value = item;
    else if (isObject(item)) {
      const primary = item.name ?? item.key ?? item.path ?? item.url ?? item.route ?? item.guard ?? item.description;
      if (typeof primary === "string") {
        const file = item.file;
        value =
          typeof file === "string" && file.trim() && !primary.includes(file)
            ? `${file.trim()}: ${primary}`
            : primary;
      }
    }
    if (typeof value !== "string") continue;
    const trimmed = value.trim().slice(0, maxLen);
    if (!trimmed || out.includes(trimmed)) continue;
    out.push(trimmed);
  }
  return out;
}

function normalizeAuthRoutes(raw: unknown): string[] {
  const out: string[] = [];
  if (!Array.isArray(raw)) return out;
  for (const item of raw) {
    if (out.length >= 128) break;
    let value: unknown = item;
    if (isObject(item)) value = item.path ?? item.url ?? item.route ?? item.endpoint;
    if (typeof value !== "string") continue;
    const trimmed = value.trim().slice(0, 2048);
    if (!trimmed || (!trimmed.startsWith("/") && !/^https?:\/\//i.test(trimmed))) continue;
    if (!out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

function mockSessionBody(): JsonObject {
  return {
    authenticated: true,
    user: {
      id: "qa-mock-user",
      name: "QA Mock User",
      email: "qa-mock@example.test",
      role: "tester",
    },
    token: "qa-mock-session-token-not-a-secret",
  };
}

function normalizeAuthPayload(payload: unknown): NormalizedAuthPayload {
  const base = isObject(payload) ? payload : {};
  const nested = isObject(base.auth) ? base.auth : {};
  const root: JsonObject = { ...base, ...nested };

  const authGuards = normalizeAuthNames(root.authGuards ?? root.guards, 64, 500);
  const storageKeys = normalizeAuthStorageKeys(root.storageKeys ?? root.storage ?? root.keys);
  const cookieNames = normalizeAuthNames(root.cookieNames ?? root.cookieKeys, 64, 256);
  const authRoutes = normalizeAuthRoutes(
    root.authRoutes ?? root.authEndpoints ?? root.authApiRoutes ?? root.routes ?? root.endpoints,
  );
  const protectedRoutes = normalizeAuthRoutes(root.protectedRoutes ?? root.protectedPaths);

  let loginRoute = truncateString(root.loginRoute ?? root.loginPath ?? root.signInRoute, 2048);
  if (loginRoute === undefined) {
    loginRoute = authRoutes.find(
      (route) => /(?:^|\/)(?:login|signin|sign-in|auth)(?:\/|$|\?)/i.test(route) && !/\/api\//i.test(route),
    );
  }

  const rawSeed = isObject(root.seed)
    ? root.seed
    : isObject(root.storageSeed)
      ? root.storageSeed
      : {};
  const localStorage = normalizeStringRecord(rawSeed.localStorage ?? root.localStorage);
  const sessionStorage = normalizeStringRecord(rawSeed.sessionStorage ?? root.sessionStorage);

  const rawCookies = Array.isArray(rawSeed.cookies)
    ? rawSeed.cookies
    : Array.isArray(root.cookies)
      ? root.cookies
      : [];
  const cookies: JsonObject[] = [];
  for (const entry of rawCookies) {
    if (cookies.length >= 128) break;
    if (typeof entry === "string") {
      const name = entry.trim().slice(0, 256);
      if (name && !cookieNames.includes(name)) cookieNames.push(name);
      continue;
    }
    if (!isObject(entry)) continue;
    const name = truncateString(entry.name ?? entry.key, 256);
    if (name === undefined) continue;
    const cookie: JsonObject = {
      name,
      value: sanitizeMockSeedValue(entry.value, name),
      path: truncateString(entry.path, 2048) ?? "/",
    };
    const domain = truncateString(entry.domain, 253);
    if (domain !== undefined) cookie.domain = domain;
    const url = truncateString(entry.url, 2048);
    if (url !== undefined) cookie.url = url;
    if (typeof entry.expires === "number" && Number.isFinite(entry.expires)) cookie.expires = entry.expires;
    if (typeof entry.httpOnly === "boolean") cookie.httpOnly = entry.httpOnly;
    if (typeof entry.secure === "boolean") cookie.secure = entry.secure;
    if (entry.sameSite === "Strict" || entry.sameSite === "Lax" || entry.sameSite === "None") {
      cookie.sameSite = entry.sameSite;
    }
    cookies.push(cookie);
  }

  for (const entry of storageKeys) {
    if (entry.area === "local" && !(entry.key in localStorage)) {
      localStorage[entry.key] = safeSyntheticValue(entry.key);
    } else if (entry.area === "session" && !(entry.key in sessionStorage)) {
      sessionStorage[entry.key] = safeSyntheticValue(entry.key);
    } else if (entry.area === "cookie" && !cookieNames.includes(entry.key)) {
      cookieNames.push(entry.key);
    }
  }
  const existingCookieNames = new Set(
    cookies.map((cookie) => (typeof cookie.name === "string" ? cookie.name : "")),
  );
  for (const name of cookieNames) {
    if (cookies.length >= 128) break;
    if (existingCookieNames.has(name)) continue;
    cookies.push({ name, value: safeSyntheticValue(name), path: "/" });
    existingCookieNames.add(name);
  }

  let mockRoutes = normalizeMockRoutes(root.mockRoutes ?? root.authMockRoutes ?? root.mocks);
  if (mockRoutes.length === 0) {
    const apiAuthRoutes = authRoutes.filter(
      (route) => /^\/api\//i.test(route) || /^\/auth\//i.test(route) || /\/api\/.*(?:auth|login|session|token|me|user)/i.test(route),
    );
    for (const url of apiAuthRoutes) {
      if (mockRoutes.length >= 128) break;
      const method = /login|signin|sign-in|logout|sign-out|register|signup|token|refresh/i.test(url)
        ? "POST"
        : "GET";
      mockRoutes.push({ url, method, status: 200, body: mockSessionBody() });
    }
  }

  const explicitDetected =
    typeof root.authDetected === "boolean"
      ? root.authDetected
      : typeof root.detected === "boolean"
        ? root.detected
        : undefined;
  const signals =
    authGuards.length > 0 ||
    storageKeys.length > 0 ||
    cookieNames.length > 0 ||
    authRoutes.length > 0 ||
    protectedRoutes.length > 0;
  const detected = explicitDetected === true || signals;
  if (mockRoutes.length === 0 && detected) {
    mockRoutes = [{ url: "/api/auth/session", method: "GET", status: 200, body: mockSessionBody() }];
  }

  const rawRecommended = root.recommendedMode ?? root.recommendedAuthMode;
  const recommendedMode: AuthEffectiveMode | undefined =
    rawRecommended === "storage-state"
      ? "storage-state"
      : rawRecommended === "mock-session"
        ? "mock-session"
        : undefined;
  const notes = truncateString(root.notes, 1000);

  return {
    detected,
    authGuards,
    storageKeys,
    cookieNames,
    authRoutes,
    ...(loginRoute !== undefined ? { loginRoute } : {}),
    protectedRoutes,
    mockRoutes,
    seed: { localStorage, sessionStorage, cookies },
    ...(recommendedMode !== undefined ? { recommendedMode } : {}),
    ...(notes !== undefined ? { notes } : {}),
  };
}

function parseBaseUrlParts(baseUrl: string): { origin: string; hostname: string; secure: boolean } {
  try {
    const url = new URL(baseUrl);
    return { origin: url.origin, hostname: url.hostname, secure: url.protocol === "https:" };
  } catch {
    return { origin: "http://127.0.0.1:4173", hostname: "127.0.0.1", secure: false };
  }
}

function buildStorageState(auth: NormalizedAuthPayload, baseUrl: string): JsonObject {
  const { origin, hostname, secure } = parseBaseUrlParts(baseUrl);
  const cookies = auth.seed.cookies.map((cookie) => {
    const name = String(cookie.name ?? "");
    const value = String(cookie.value ?? "");
    let domain = typeof cookie.domain === "string" ? cookie.domain : hostname;
    let path = typeof cookie.path === "string" ? cookie.path : "/";
    if (typeof cookie.url === "string") {
      try {
        const url = new URL(cookie.url);
        if (typeof cookie.domain !== "string") domain = url.hostname;
        if (typeof cookie.path !== "string") path = url.pathname || "/";
      } catch {
        // Keep baseUrl-derived domain/path.
      }
    }
    const sameSite =
      cookie.sameSite === "Strict" || cookie.sameSite === "Lax" || cookie.sameSite === "None"
        ? cookie.sameSite
        : "Lax";
    return {
      name,
      value,
      domain,
      path,
      expires: typeof cookie.expires === "number" && Number.isFinite(cookie.expires) ? cookie.expires : -1,
      httpOnly: cookie.httpOnly === true,
      secure: cookie.secure === true || secure,
      sameSite,
    };
  });
  return {
    cookies,
    origins: [
      {
        origin,
        localStorage: Object.entries(auth.seed.localStorage).map(([name, value]) => ({ name, value })),
      },
    ],
  };
}

async function ensureGitignoreEntries(cwd: string, entries: readonly string[]): Promise<void> {
  const ignorePath = resolve(cwd, ".gitignore");
  let current = "";
  try {
    current = await readFile(ignorePath, "utf8");
  } catch {
    current = "";
  }
  const existing = new Set(
    current
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean),
  );
  const missing = entries.filter((entry) => !existing.has(entry));
  if (missing.length === 0) return;
  const prefix = current.length > 0 && !current.endsWith("\n") ? "\n" : "";
  await writeFile(ignorePath, `${current}${prefix}${missing.join("\n")}\n`, "utf8");
}

async function prepareAuthPlan(
  cwd: string,
  requestedMode: AuthMode,
  payload: unknown,
  baseUrl: string,
): Promise<PreparedAuthPlan> {
  const auth = normalizeAuthPayload(payload);
  const effectiveMode: AuthEffectiveMode =
    requestedMode === "auto"
      ? auth.recommendedMode ?? "mock-session"
      : requestedMode === "storage-state"
        ? "storage-state"
        : "mock-session";

  const targetAuth: JsonObject = { mode: effectiveMode, seed: auth.seed };
  if (auth.mockRoutes.length > 0) targetAuth.mockRoutes = auth.mockRoutes;
  if (auth.authGuards.length > 0) targetAuth.authGuards = auth.authGuards;
  if (auth.storageKeys.length > 0) targetAuth.storageKeys = auth.storageKeys;
  if (auth.cookieNames.length > 0) targetAuth.cookieNames = auth.cookieNames;
  if (auth.authRoutes.length > 0) targetAuth.authRoutes = auth.authRoutes;
  if (auth.protectedRoutes.length > 0) targetAuth.protectedRoutes = auth.protectedRoutes;
  if (auth.loginRoute !== undefined) targetAuth.loginRoute = auth.loginRoute;

  const authDir = resolve(cwd, AUTH_DIR_REL);
  await mkdir(authDir, { recursive: true });
  const generatedFiles: string[] = [];
  let storageStatePath: string | undefined;

  if (effectiveMode === "storage-state") {
    const state = buildStorageState(auth, baseUrl);
    const parsedState = PlaywrightStorageStateSchema.safeParse(state);
    if (!parsedState.success) {
      const details = parsedState.error.issues
        .slice(0, 5)
        .map((issue) => `${issue.path.length > 0 ? issue.path.map(String).join(".") : "(root)"}: ${issue.message}`)
        .join("; ");
      throw new RunnerConfigError(`Generated storage state failed schema validation: ${details}`);
    }
    await writeFile(
      resolve(cwd, AUTH_STORAGE_STATE_REL),
      `${JSON.stringify(parsedState.data, null, 2)}\n`,
      "utf8",
    );
    storageStatePath = AUTH_STORAGE_STATE_REL;
    targetAuth.storageStatePath = AUTH_STORAGE_STATE_REL;
    generatedFiles.push(AUTH_STORAGE_STATE_REL);
  } else {
    const mockSessionFile = {
      schemaVersion: 1,
      mode: "mock-session",
      synthetic: true,
      note: "Generated test session only. Contains synthetic qa-mock placeholders, no real credentials.",
      seed: auth.seed,
      mockRoutes: auth.mockRoutes,
    };
    await writeFile(
      resolve(cwd, AUTH_MOCK_SESSION_REL),
      `${JSON.stringify(mockSessionFile, null, 2)}\n`,
      "utf8",
    );
    generatedFiles.push(AUTH_MOCK_SESSION_REL);
  }

  await ensureGitignoreEntries(cwd, ["qa/.tmp/", "qa/.auth/", "qa/.auth-state.json", "qa/auth-state.json"]);

  const summary =
    `режим=${effectiveMode}, обнаружена=${auth.detected ? "да" : "нет"}, ` +
    `guard=${auth.authGuards.length}, ключей=${auth.storageKeys.length}, ` +
    `cookies=${auth.cookieNames.length}, auth-маршрутов=${auth.authRoutes.length}, ` +
    `mockRoutes=${auth.mockRoutes.length}` +
    (generatedFiles.length > 0 ? `, файлы=${generatedFiles.join(", ")}` : "");

  return {
    mode: effectiveMode,
    detected: auth.detected,
    mockRoutes: auth.mockRoutes,
    targetAuth,
    ...(storageStatePath !== undefined ? { storageStatePath } : {}),
    generatedFiles,
    summary,
  };
}

interface AssembledPlan {
  plan: JsonObject;
  missingTestIds: MissingTestId[];
  stats: { routes: number; api: number; testIds: number; flows: number; steps: number };
}

function assemblePlan(
  schema: JsonObject,
  stackPayload: unknown,
  selectorsPayload: unknown,
  flowsPayload: unknown,
  authPlan?: PreparedAuthPlan,
): AssembledPlan {
  const stack = normalizeStackPayload(stackPayload);
  const selectors = normalizeSelectorsPayload(selectorsPayload);
  const routes = extractRoutes(stack);

  const targetTypes = stringEnum(schema, ["properties", "target", "properties", "type", "enum"]);
  const requestedTarget = truncateString(stack.targetType ?? stack.type, 64);
  const targetType =
    requestedTarget !== undefined && targetTypes.includes(requestedTarget)
      ? requestedTarget
      : pickOne(targetTypes, "web-url", "web-url");
  const baseUrl = requiredString(stack.baseUrl, 2048) ?? "http://127.0.0.1:4173";
  const allowHosts = normalizeAllowHosts(stack.allowHosts);
  const mockRoutes = normalizeMockRoutes(stack.mockRoutes);
  if (authPlan !== undefined) {
    const seenRoutes = new Set(
      mockRoutes.map((route) => `${String(route.method ?? "GET")} ${String(route.url ?? "")}`),
    );
    for (const route of authPlan.mockRoutes) {
      const key = `${String(route.method ?? "GET")} ${String(route.url ?? "")}`;
      if (seenRoutes.has(key)) continue;
      seenRoutes.add(key);
      mockRoutes.push(route);
    }
  }
  const target: JsonObject = { type: targetType, baseUrl, allowHosts, mockRoutes };
  const serverCommand = requiredString(stack.serverCommand, 2048);
  if (serverCommand !== undefined) target.serverCommand = serverCommand;
  const rootSelector = requiredString(stack.rootSelector, 512);
  if (rootSelector !== undefined) target.rootSelector = rootSelector;
  if (typeof stack.blockExternal === "boolean") target.blockExternal = stack.blockExternal;
  if (authPlan !== undefined) {
    target.auth = authPlan.targetAuth;
    if (authPlan.storageStatePath !== undefined) target.storageStatePath = authPlan.storageStatePath;
  }

  const classEnum = stringEnum(schema, ["properties", "devices", "properties", "classes", "items", "enum"]);
  const deviceClass = classEnum.includes("all") ? "all" : pickOne(classEnum, "desktop", "all");
  const deviceOrientationEnum = stringEnum(schema, ["properties", "devices", "properties", "orientation", "enum"]);
  const deviceOrientation = pickOne(deviceOrientationEnum, "portrait", "portrait");

  const colorEnum = stringEnum(schema, ["properties", "matrix", "properties", "colorScheme", "items", "enum"]);
  const colorSchemes = colorEnum.includes("light")
    ? ["light", "dark"].filter((value) => colorEnum.includes(value))
    : colorEnum.slice(0, 1);
  if (colorSchemes.length === 0) colorSchemes.push("light");

  const motionEnum = stringEnum(schema, ["properties", "matrix", "properties", "reducedMotion", "items", "enum"]);
  const matrixOrientationEnum = stringEnum(schema, ["properties", "matrix", "properties", "orientation", "items", "enum"]);
  const networkEnum = stringEnum(schema, ["properties", "matrix", "properties", "network", "items", "enum"]);
  const dataStateEnum = stringEnum(schema, ["properties", "matrix", "properties", "dataStates", "items", "enum"]);

  const matrix: JsonObject = {
    colorScheme: colorSchemes,
    reducedMotion: [pickOne(motionEnum, "no-preference", "no-preference")],
    orientation: [pickOne(matrixOrientationEnum, "portrait", "portrait")],
    network: [pickOne(networkEnum, "online", "online")],
    cpuThrottle: [1],
    dataStates: [pickOne(dataStateEnum, "default", "default")],
  };

  const normalizedFlows = normalizeFlowsPayload(flowsPayload);
  const fallbackRoute = routes.find((route) => route.path.startsWith("/"))?.path ?? "/";
  const fallbackSteps: JsonObject[] = [
    { action: "goto", url: fallbackRoute },
    { action: "checkLayout", checks: ["no-horizontal-overflow"] },
  ];

  let flows = normalizedFlows.flows;
  let topSteps = normalizedFlows.topSteps;
  if (flows.length === 0) {
    if (topSteps.length === 0) topSteps = fallbackSteps;
    flows = [
      {
        id: "main-flow",
        name: "Main flow",
        description: "Основной сценарий",
        steps: topSteps.slice(0, 500),
      },
    ];
  } else if (topSteps.length === 0) {
    topSteps = flows[0]!.steps as JsonObject[];
  }

  const schemaVersionRaw = readPath(schema, ["properties", "schemaVersion", "const"]);
  const schemaVersion = typeof schemaVersionRaw === "number" ? schemaVersionRaw : 1;

  const plan: JsonObject = {
    schemaVersion,
    target,
    devices: { classes: [deviceClass], orientation: deviceOrientation },
    modules: { enabled: [], disabled: [] },
    matrix,
    globalChecks: extractGlobalChecks(schema),
    ignoreConsolePatterns: [],
    steps: topSteps.slice(0, 500),
    flows,
  };

  return {
    plan,
    missingTestIds: selectors.missing,
    stats: {
      routes: routes.length,
      api: Array.isArray(stack.api) ? stack.api.length : 0,
      testIds: selectors.testIds.length,
      flows: flows.length,
      steps: topSteps.length,
    },
  };
}

function validatePlanObject(data: unknown): ValidationOutcome {
  const parsed = TestPlanSchema.safeParse(data);
  if (parsed.success) {
    return { ok: true, data: parsed.data, errors: [] };
  }
  const errors = parsed.error.issues.map((issue) => {
    const issuePath = issue.path.length > 0 ? issue.path.map(String).join(".") : "(root)";
    return `${issuePath}: ${issue.message}`;
  });
  return { ok: false, data: undefined, errors };
}

async function validatePlanFile(planPath: string): Promise<ValidationOutcome> {
  let raw: string;
  try {
    raw = await readFile(planPath, "utf8");
  } catch (error) {
    return { ok: false, data: undefined, errors: [`(root): cannot read ${PLAN_REL}: ${errorMessage(error)}`] };
  }
  const parsed = tryParseJson(raw);
  if (parsed === undefined) {
    return { ok: false, data: undefined, errors: [`(root): invalid JSON in ${PLAN_REL}`] };
  }
  return validatePlanObject(parsed);
}

export async function runAnalyze(options: AnalyzeOptions = {}): Promise<AnalyzeResult> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const model = options.model ?? ANALYZE_DEFAULT_MODEL;
  const concurrency = options.concurrency ?? ANALYZE_DEFAULT_CONCURRENCY;
  const maxFixAttempts = options.maxFixAttempts ?? ANALYZE_DEFAULT_MAX_FIX_ATTEMPTS;
  const keepTmp = options.keepTmp ?? false;
  const dryRun = options.dryRun ?? false;
  const authMode = options.authMode ?? ANALYZE_DEFAULT_AUTH_MODE;
  const timeoutMs = resolveTimeoutMs(options);
  const onProgress = options.onProgress;
  const schemaPath = resolve(cwd, SCHEMA_REL);
  const planPath = resolve(cwd, PLAN_REL);
  const tmpDir = resolve(cwd, TMP_REL);

  if (dryRun) {
    let actions = [...DEFAULT_ACTIONS];
    try {
      const schemaRaw = await readFile(schemaPath, "utf8");
      const schemaParsed = tryParseJson(schemaRaw);
      if (isObject(schemaParsed)) actions = extractAllowedActions(schemaParsed);
    } catch {
      // Dry-run stays read-only and tolerates a missing schema.
    }
    const tasks = buildTaskDefinitions(cwd, actions, authMode);
    return {
      dryRun: true,
      model,
      concurrency,
      maxFixAttempts,
      keepTmp,
      timeoutMs,
      tmpDirRel: TMP_REL,
      planPathRel: PLAN_REL,
      planPath,
      tasks: tasks.map((task) => ({ id: task.id, outputPathRel: task.outputRel })),
      validated: false,
      validationAttempts: 0,
      fixAttemptsUsed: 0,
      steps: 0,
      flows: 0,
      missingTestIds: [],
      stats: { routes: 0, api: 0, testIds: 0, flows: 0, steps: 0 },
      tmpRemoved: false,
      authMode,
      authDetected: false,
      authGenerated: [],
    };
  }

  let schemaRaw: string;
  try {
    schemaRaw = await readFile(schemaPath, "utf8");
  } catch (error) {
    throw new RunnerConfigError(
      `cannot read ${SCHEMA_REL}: ${errorMessage(error)} (run qa init or qa export-schema --out qa/)`,
    );
  }
  const schemaParsed = tryParseJson(schemaRaw);
  if (!isObject(schemaParsed)) {
    throw new RunnerConfigError(`${SCHEMA_REL} does not contain a valid JSON schema object`);
  }
  const schema = schemaParsed;
  const allowedActions = extractAllowedActions(schema);
  const tasks = buildTaskDefinitions(cwd, allowedActions, authMode);
  const opencode = await ensureOpencodeAvailable({
    cwd,
    ...(options.opencodeBin !== undefined ? { opencodeBin: options.opencodeBin } : {}),
    installOpencode: options.installOpencode === true,
    noInteractive: options.noInteractive === true,
    ...(options.onStatus !== undefined ? { onStatus: options.onStatus } : {}),
  });
  const base: InvocationBase = {
    command: opencode.path ?? resolveOpencodeCommand(options),
    model,
    cwd,
    timeoutMs,
  };
  const progress = new AnalyzeProgress({ onProgress });

  let tmpRemoved = false;
  let succeeded = false;
  let outcome: AnalyzeResult | undefined;
  try {
    await rm(tmpDir, { recursive: true, force: true });
    await mkdir(tmpDir, { recursive: true });
    progress.start(tasks.length, concurrency, model, timeoutMs);

    const results = await runAnalysisTasks(tasks, base, concurrency, progress);
    progress.setPhase("Сборка и проверка qa/test-plan.json...");
    let authPlan: PreparedAuthPlan | undefined;
    if (authMode !== "off") {
      const stackForAuth = normalizeStackPayload(results[0]);
      const authBaseUrl = requiredString(stackForAuth.baseUrl, 2048) ?? "http://127.0.0.1:4173";
      authPlan = await prepareAuthPlan(cwd, authMode, results[3], authBaseUrl);
    }
    const assembled = assemblePlan(schema, results[0], results[1], results[2], authPlan);
    await writeFile(planPath, `${JSON.stringify(assembled.plan, null, 2)}\n`, "utf8");

    let validation = await validatePlanFile(planPath);
    let fixAttemptsUsed = 0;
    const fixLogs: string[] = [];
    const fixFailureNotes: string[] = [];
    while (!validation.ok && fixAttemptsUsed < maxFixAttempts) {
      fixAttemptsUsed += 1;
      progress.beginFix(fixAttemptsUsed, maxFixAttempts);
      const errorText = validation.errors.join("\n");
      const fixPrompt = [
        `qa validate failed for ${PLAN_REL}. Fix this file using only this validator error:`,
        errorText,
      ].join("\n");
      const fixResult = await runOpencode({
        command: base.command,
        model: base.model,
        cwd: base.cwd,
        timeoutMs: base.timeoutMs,
        prompt: fixPrompt,
        signal: undefined,
      });
      const fixLogRel = `${TMP_REL}/fix-${fixAttemptsUsed}.log`;
      const fixLog = [
        `fix attempt: ${fixAttemptsUsed}/${maxFixAttempts}`,
        `model: ${base.model}`,
        `timeoutMs: ${base.timeoutMs}`,
        `durationMs: ${fixResult.durationMs}`,
        `exitCode: ${fixResult.code ?? "null"}`,
        `signal: ${fixResult.signal ?? "null"}`,
        `timedOut: ${fixResult.timedOut}`,
        `spawnError: ${fixResult.spawnError ?? ""}`,
        "--- prompt ---",
        fixPrompt,
        "--- stdout ---",
        fixResult.stdout,
        "--- stderr ---",
        fixResult.stderr,
        "",
      ].join("\n");
      fixLogs.push(fixLogRel);
      try {
        await writeFile(resolve(tmpDir, `fix-${fixAttemptsUsed}.log`), fixLog, "utf8");
      } catch {
        // Ignore log write failures.
      }
      const fixFailed =
        fixResult.spawnError !== null ||
        fixResult.timedOut ||
        fixResult.aborted ||
        fixResult.code !== 0 ||
        fixResult.signal !== null;
      const fixStatus = fixResult.spawnError !== null
        ? `spawn error: ${fixResult.spawnError}`
        : fixResult.timedOut
          ? `timeout ${base.timeoutMs}ms`
          : formatExitStatus(fixResult.code, fixResult.signal);
      if (fixFailed) fixFailureNotes.push(`${fixLogRel}: ${fixStatus}`);
      progress.endFix(fixAttemptsUsed, fixFailed, fixStatus, fixLogRel);

      validation = await validatePlanFile(planPath);
      if (!validation.ok) {
        const fromStdout = parseJsonLoose(fixResult.stdout);
        if (fromStdout !== undefined) {
          const stdoutValidation = validatePlanObject(fromStdout);
          if (stdoutValidation.ok) {
            await writeFile(planPath, `${JSON.stringify(fromStdout, null, 2)}\n`, "utf8");
            validation = stdoutValidation;
          }
        }
      }
    }

    if (!validation.ok) {
      const details = validation.errors.slice(0, 20).join("\n");
      const notes: string[] = [];
      if (fixLogs.length > 0) notes.push(`Логи исправлений: ${fixLogs.join(", ")}`);
      if (fixFailureNotes.length > 0) notes.push(`Ошибки opencode: ${fixFailureNotes.join("; ")}`);
      const logNotes = notes.length > 0 ? `\n${notes.join("\n")}` : "";
      throw new RunnerConfigError(
        `${PLAN_REL} is invalid after ${fixAttemptsUsed} fix attempt(s):\n${details}${logNotes}`,
      );
    }

    const finalData = validation.data;
    const finalObj = isObject(finalData) ? finalData : {};
    const finalSteps = Array.isArray(finalObj.steps) ? finalObj.steps.length : assembled.stats.steps;
    const finalFlows = Array.isArray(finalObj.flows) ? finalObj.flows.length : assembled.stats.flows;

    outcome = {
      dryRun: false,
      model,
      concurrency,
      maxFixAttempts,
      keepTmp,
      timeoutMs,
      tmpDirRel: TMP_REL,
      planPathRel: PLAN_REL,
      planPath,
      tasks: tasks.map((task) => ({ id: task.id, outputPathRel: task.outputRel })),
      validated: true,
      validationAttempts: 1 + fixAttemptsUsed,
      fixAttemptsUsed,
      steps: finalSteps,
      flows: finalFlows,
      missingTestIds: assembled.missingTestIds,
      stats: {
        ...assembled.stats,
        flows: finalFlows,
        steps: finalSteps,
      },
      tmpRemoved: false,
      authMode,
      authDetected: authPlan?.detected ?? false,
      authGenerated: authPlan?.generatedFiles ?? [],
      ...(authPlan?.summary !== undefined ? { authSummary: authPlan.summary } : {}),
    };
    succeeded = true;
  } finally {
    progress.stop();
    if (!keepTmp && succeeded) {
      try {
        await rm(tmpDir, { recursive: true, force: true });
        tmpRemoved = true;
      } catch {
        tmpRemoved = false;
      }
    }
  }

  if (outcome !== undefined) outcome.tmpRemoved = tmpRemoved;
  return outcome!;
}
