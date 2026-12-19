import { createInterface, emitKeypressEvents } from "node:readline";
import {
  ANALYZE_DEFAULT_CONCURRENCY,
  ANALYZE_DEFAULT_MAX_FIX_ATTEMPTS,
  ANALYZE_DEFAULT_MODEL,
  AUTH_MANUAL_DEFAULT_TIMEOUT_MS,
  listOpencodeModels,
  parseAuthEndpointOption,
  parseSelectorOption,
  runManualBootstrap,
  type AuthMode,
} from "./analyze.js";
import {
  isLocalAuthHostname,
  resolveAuthEndpointUrl,
  type DeviceSelector,
  type Orientation,
} from "./contracts/schema.js";
import { MANUAL_STORAGE_STATE_REL, RunnerConfigError } from "./engine/runner.js";
import {
  detectProject,
  type QaConfigMatrixStrategy,
  type QaProjectConfig,
} from "./projectConfig.js";
import { createUi, truncateAnsi } from "./ui.js";

const BASE_DEVICES = ["ios-phone", "android-phone", "desktop", "ipad", "android-tablet"] as const;

const ui = createUi(process.stdout);
const CLEAR_LINE = "\x1b[2K";
const HIDE_CURSOR = "\x1b[?25l";
const SHOW_CURSOR = "\x1b[?25h";

interface KeyLike {
  readonly name?: string;
  readonly ctrl?: boolean;
  readonly sequence?: string;
}

interface Option {
  readonly value: string;
  readonly label: string;
}

export interface WizardAuthSelection {
  readonly authMode: "dev-bypass" | "staging-seed" | "manual-telegram";
  readonly authSeedUrl?: string;
  readonly authResetUrl?: string;
  readonly authAllowExternal?: boolean;
  readonly authStorageStatePath?: string;
  readonly manualBootstrapDone?: boolean;
}

export interface WizardResult {
  readonly config: QaProjectConfig;
  readonly save: boolean;
  readonly auth?: WizardAuthSelection;
}

export interface AnalyzeWizardDefaults {
  readonly model?: string;
  readonly concurrency?: number;
  readonly maxFixAttempts?: number;
  readonly dryRun?: boolean;
  readonly keepTmp?: boolean;
  readonly authMode?: AuthMode;
  readonly authSeedUrl?: string;
  readonly authResetUrl?: string;
  readonly authAllowExternal?: boolean;
  readonly authUrl?: string;
  readonly authTelegramSelector?: string;
  readonly authConfirmSelector?: string;
  readonly authTimeoutMs?: number;
}

export interface AnalyzeWizardResult {
  readonly model: string;
  readonly concurrency: number;
  readonly maxFixAttempts: number;
  readonly dryRun: boolean;
  readonly keepTmp: boolean;
  readonly authMode: AuthMode;
  readonly authSeedUrl?: string;
  readonly authResetUrl?: string;
  readonly authAllowExternal?: boolean;
  readonly authUrl?: string;
  readonly authTelegramSelector?: string;
  readonly authConfirmSelector?: string;
  readonly authTimeoutMs?: number;
  readonly manualAuthDone?: boolean;
}

export type AnalyzeNextAction = "exit" | "validate" | "run-fast";

export class WizardCancelledError extends Error {
  constructor() {
    super("wizard cancelled");
    this.name = "WizardCancelledError";
  }
}

export function isWizardSupported(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

interface WizardCancellation {
  readonly promise: Promise<never>;
  readonly isCancelled: () => boolean;
  readonly setPromptCancel: (handler: (() => void) | undefined) => void;
  readonly clearPromptCancel: (handler: () => void) => void;
}

let activeWizardCancellation: WizardCancellation | undefined;

/**
 * Keeps Ctrl+C/SIGINT cancellable while a wizard is awaiting async work or
 * sitting between prompts. Prompt cleanup restores raw mode and the cursor.
 */
function beginWizardCancellation(): () => void {
  let cancelled = false;
  let promptCancel: (() => void) | undefined;
  let rejectCancellation!: (error: Error) => void;
  const promise = new Promise<never>((_resolve, reject) => {
    rejectCancellation = reject;
  });
  promise.catch(() => {
    // The rejection is consumed by guardWizardCancellation when needed.
  });
  const cancellation: WizardCancellation = {
    promise,
    isCancelled: () => cancelled,
    setPromptCancel: (handler) => {
      promptCancel = handler;
    },
    clearPromptCancel: (handler) => {
      if (promptCancel === handler) promptCancel = undefined;
    },
  };
  const onSigint = (): void => {
    if (cancelled) return;
    cancelled = true;
    const cancelActivePrompt = promptCancel;
    promptCancel = undefined;
    try {
      cancelActivePrompt?.();
    } catch {
      // The prompt may already have restored the terminal.
    }
    rejectCancellation(new WizardCancelledError());
  };
  process.on("SIGINT", onSigint);
  const previous = activeWizardCancellation;
  activeWizardCancellation = cancellation;
  return () => {
    process.removeListener("SIGINT", onSigint);
    if (activeWizardCancellation === cancellation) {
      activeWizardCancellation = previous;
    }
  };
}

function guardWizardCancellation<T>(promise: Promise<T>): Promise<T> {
  const cancellation = activeWizardCancellation;
  if (!cancellation) return promise;
  return Promise.race([promise, cancellation.promise]);
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/** Minimal raw-mode prompt: arrow keys, Enter, Esc/Ctrl+C. No external dependencies. */
function rawPrompt<T>(
  buildLines: () => string[],
  onKey: (key: KeyLike, text: string) => T | undefined,
): Promise<T> {
  const stdin = process.stdin;
  const stdout = process.stdout;
  const cancellation = activeWizardCancellation;
  if (cancellation?.isCancelled() === true) {
    return Promise.reject(new WizardCancelledError());
  }
  const wasRaw = stdin.isRaw ?? false;
  emitKeypressEvents(stdin);
  stdin.setRawMode(true);
  stdin.resume();
  stdout.write(HIDE_CURSOR);

  let rendered = 0;
  const moveToMenuStart = (): void => {
    stdout.write("\r");
    if (rendered > 1) stdout.write(`\x1b[${rendered - 1}A`);
  };
  const eraseRendered = (): void => {
    if (rendered > 0) {
      moveToMenuStart();
      stdout.write("\x1b[J");
      rendered = 0;
    }
  };
  const render = (): void => {
    const rawColumns = stdout.columns;
    const columns = rawColumns !== undefined && rawColumns > 0 ? rawColumns : 80;
    const lines = buildLines().map((line) => truncateAnsi(line, Math.max(20, columns - 1)));
    const safeLines = lines.length > 0 ? lines : [""];
    if (rendered > 0) {
      moveToMenuStart();
      stdout.write("\x1b[J");
    } else {
      stdout.write("\r");
    }
    stdout.write(safeLines.map((line) => `${CLEAR_LINE}${line}`).join("\r\n"));
    rendered = safeLines.length;
  };

  return new Promise<T>((resolvePromise, rejectPromise) => {
    let cleanedUp = false;
    let cancelPrompt: (() => void) | undefined;
    const cleanup = (): void => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (cancelPrompt) cancellation?.clearPromptCancel(cancelPrompt);
      stdin.removeListener("keypress", onKeypress);
      try {
        stdin.setRawMode(wasRaw);
      } catch {
        // Terminal may already be gone.
      }
      stdin.pause();
      eraseRendered();
      stdout.write(SHOW_CURSOR);
    };
    const finish = (value: T): void => {
      cleanup();
      resolvePromise(value);
    };
    const fail = (error: Error): void => {
      cleanup();
      rejectPromise(error);
    };
    cancelPrompt = (): void => fail(new WizardCancelledError());
    cancellation?.setPromptCancel(cancelPrompt);
    const onKeypress = (text: string, key: KeyLike): void => {
      if ((key.ctrl === true && key.name === "c") || key.name === "escape") {
        fail(new WizardCancelledError());
        return;
      }
      const result = onKey(key, text);
      if (result !== undefined) {
        finish(result);
        return;
      }
      render();
    };
    stdin.on("keypress", onKeypress);
    render();
  });
}

interface SelectSettings {
  readonly maxVisible?: number;
  readonly subtitle?: string;
}

async function selectOne(
  title: string,
  options: readonly Option[],
  initialIndex: number,
  settings: SelectSettings = {},
): Promise<string> {
  let index = Math.min(Math.max(initialIndex, 0), options.length - 1);
  const maxVisible =
    settings.maxVisible !== undefined && settings.maxVisible > 0
      ? Math.min(settings.maxVisible, options.length)
      : options.length;
  let viewStart = 0;
  const windowStart = (): number => {
    if (maxVisible >= options.length) return 0;
    if (index < viewStart) viewStart = index;
    else if (index >= viewStart + maxVisible) viewStart = index - maxVisible + 1;
    viewStart = Math.min(Math.max(0, viewStart), options.length - maxVisible);
    return viewStart;
  };
  const buildLines = (): string[] => {
    const lines: string[] = [];
    const counter =
      maxVisible < options.length ? ui.dim(` · ${index + 1}/${options.length}`) : "";
    lines.push(`${ui.heading(title)}${counter}`);
    if (settings.subtitle) lines.push(ui.dim(settings.subtitle));
    const start = windowStart();
    const end = Math.min(options.length, start + maxVisible);
    if (start > 0) lines.push(ui.dim(`  … ещё ${start} выше`));
    for (let optionIndex = start; optionIndex < end; optionIndex += 1) {
      const option = options[optionIndex]!;
      if (optionIndex === index) {
        lines.push(`${ui.cyan(">")} ${ui.bold(option.label)}`);
      } else {
        lines.push(`  ${option.label}`);
      }
    }
    if (end < options.length) lines.push(ui.dim(`  … ещё ${options.length - end} ниже`));
    lines.push(ui.dim("↑/↓ — выбор, Enter — подтвердить, Esc — отмена"));
    return lines;
  };
  const value = await rawPrompt(buildLines, (key, text) => {
    if (key.name === "up" || key.name === "k") {
      index = (index - 1 + options.length) % options.length;
      return undefined;
    }
    if (key.name === "down" || key.name === "j") {
      index = (index + 1) % options.length;
      return undefined;
    }
    if (key.name === "return" || key.name === "enter") {
      return options[index]?.value;
    }
    if (/^[1-9]$/.test(text)) {
      const digit = Number(text) - 1;
      if (digit < options.length) {
        index = digit;
        return options[digit]?.value;
      }
    }
    return undefined;
  });
  const chosen = options.find((option) => option.value === value);
  console.log(`${title}: ${chosen?.label ?? value}`);
  return value;
}

async function selectMany(
  title: string,
  options: readonly Option[],
  initial: readonly string[],
  settings: {
    readonly allValue?: string;
    readonly allChildren?: readonly string[];
    readonly allowEmpty?: boolean;
    readonly emptyError?: string;
  } = {},
): Promise<string[]> {
  const allValue = settings.allValue;
  const allChildren = settings.allChildren ?? [];
  const selected = new Set(initial);
  if (allValue !== undefined && selected.has(allValue)) {
    for (const child of allChildren) selected.add(child);
  }
  let index = 0;
  let error = "";

  const allSelected = (): boolean => allValue !== undefined && selected.has(allValue);
  const setAll = (on: boolean): void => {
    if (allValue === undefined) return;
    if (on) {
      selected.add(allValue);
      for (const child of allChildren) selected.add(child);
    } else {
      selected.delete(allValue);
      for (const child of allChildren) selected.delete(child);
    }
  };

  const picked = await rawPrompt(
    () => [
      ui.heading(title),
      ...options.map((option, optionIndex) => {
        const cursor = optionIndex === index ? ui.cyan(">") : " ";
        const checked = selected.has(option.value) ? "x" : " ";
        const label = optionIndex === index ? ui.bold(option.label) : option.label;
        return `${cursor} [${checked}] ${label}`;
      }),
      error ? ui.red(error) : ui.dim("Пробел — отметить, Enter — готово, Esc — отмена"),
    ],
    (key, text) => {
      if (key.name === "up" || key.name === "k") {
        index = (index - 1 + options.length) % options.length;
        error = "";
        return undefined;
      }
      if (key.name === "down" || key.name === "j") {
        index = (index + 1) % options.length;
        error = "";
        return undefined;
      }
      const isSpace = key.name === "space" || text === " ";
      const isDigit = /^[1-9]$/.test(text);
      if (isSpace || isDigit) {
        if (isDigit) index = Number(text) - 1;
        const option = options[index];
        if (option) {
          if (option.value === allValue) {
            setAll(!allSelected());
          } else {
            if (selected.has(option.value)) selected.delete(option.value);
            else selected.add(option.value);
            if (allValue !== undefined) {
              if (allChildren.every((child) => selected.has(child))) selected.add(allValue);
              else selected.delete(allValue);
            }
          }
        }
        error = "";
        return undefined;
      }
      if (key.name === "return" || key.name === "enter") {
        const values = options
          .filter((option) => option.value !== allValue && selected.has(option.value))
          .map((option) => option.value);
        if (allSelected() && allValue !== undefined) return [allValue];
        if (values.length === 0 && settings.allowEmpty !== true) {
          error = settings.emptyError ?? "Выберите хотя бы один пункт";
          return undefined;
        }
        return values;
      }
      return undefined;
    },
  );
  const labels = options
    .filter((option) => picked.includes(option.value))
    .map((option) => option.label.split(" — ")[0] ?? option.label);
  console.log(`${title}: ${labels.length > 0 ? labels.join(", ") : "нет"}`);
  return picked;
}

async function askText(question: string, defaultValue: string): Promise<string> {
  const cancellation = activeWizardCancellation;
  if (cancellation?.isCancelled() === true) {
    throw new WizardCancelledError();
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  return new Promise<string>((resolvePromise, rejectPromise) => {
    let settled = false;
    let cancelPrompt: (() => void) | undefined;
    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      if (cancelPrompt) cancellation?.clearPromptCancel(cancelPrompt);
      process.stdin.removeListener("keypress", onKeypress);
      rl.removeListener("SIGINT", onSigint);
      rl.close();
      callback();
    };
    const onSigint = (): void => finish(() => rejectPromise(new WizardCancelledError()));
    cancelPrompt = (): void => finish(() => rejectPromise(new WizardCancelledError()));
    cancellation?.setPromptCancel(cancelPrompt);
    const onKeypress = (_text: string, key: KeyLike | undefined): void => {
      if (key?.name === "escape") finish(() => rejectPromise(new WizardCancelledError()));
    };
    rl.on("SIGINT", onSigint);
    process.stdin.on("keypress", onKeypress);
    rl.once("close", () => {
      if (!settled) finish(() => rejectPromise(new WizardCancelledError()));
    });
    const suffix = defaultValue ? ` [${defaultValue}]` : "";
    rl.question(`${question}${suffix}: `, (answer) => {
      const trimmed = answer.trim();
      finish(() => resolvePromise(trimmed.length > 0 ? trimmed : defaultValue));
    });
  });
}

async function askUrl(question: string, defaultValue: string): Promise<string> {
  for (;;) {
    const value = await askText(question, defaultValue);
    if (isHttpUrl(value)) return value;
    console.log(`  ${ui.red("Нужен корректный http(s) URL, например http://localhost:5173")}`);
  }
}

async function askModel(question: string, defaultValue: string): Promise<string> {
  for (;;) {
    const value = await askText(question, defaultValue);
    if (/^\S+\/\S+$/.test(value)) return value;
    console.log(`  ${ui.red(`Нужен формат <provider/model>, например ${ANALYZE_DEFAULT_MODEL}`)}`);
  }
}

async function askAuthEndpoint(question: string, defaultValue: string): Promise<string> {
  for (;;) {
    const value = await askText(question, defaultValue);
    try {
      return parseAuthEndpointOption(question, value);
    } catch {
      console.log(ui.red("  Нужен http(s) URL или путь от /, например /api/qa/seed"));
    }
  }
}

async function askOptionalSelector(question: string, defaultValue?: string): Promise<string | undefined> {
  for (;;) {
    const value = await askText(question, defaultValue ?? "");
    if (value.length === 0) return undefined;
    try {
      return parseSelectorOption(question, value);
    } catch {
      console.log(ui.red("  Нужен непустой CSS-селектор без переводов строк (или пусто — пропустить)"));
    }
  }
}

function endpointHost(endpoint: string, baseUrl: string | undefined): string | undefined {
  try {
    if (endpoint.startsWith("/") && !endpoint.startsWith("//")) {
      if (baseUrl === undefined || !isHttpUrl(baseUrl)) return undefined;
      return resolveAuthEndpointUrl(endpoint, baseUrl).hostname;
    }
    return new URL(endpoint).hostname;
  } catch {
    return undefined;
  }
}

async function promptStagingAuth(options: {
  readonly baseUrl?: string;
  readonly seedDefault?: string;
  readonly resetDefault?: string;
  readonly allowExternal?: boolean;
}): Promise<{ authSeedUrl: string; authResetUrl: string; authAllowExternal?: boolean }> {
  const authSeedUrl = await askAuthEndpoint(
    "Seed endpoint изолированного стенда (--auth-seed-url)",
    options.seedDefault ?? "/api/qa/seed",
  );
  const authResetUrl = await askAuthEndpoint(
    "Reset endpoint изолированного стенда (--auth-reset-url)",
    options.resetDefault ?? "/api/qa/reset",
  );
  let allowExternal = options.allowExternal === true;
  if (!allowExternal) {
    const externalHosts: string[] = [];
    for (const endpoint of [authSeedUrl, authResetUrl]) {
      const host = endpointHost(endpoint, options.baseUrl);
      if (host !== undefined && !isLocalAuthHostname(host) && !externalHosts.includes(host)) {
        externalHosts.push(host);
      }
    }
    if (externalHosts.length > 0) {
      console.log(
        ui.red(
          `  Внимание: seed/reset указывают на внешний/prod хост (${externalHosts.join(", ")}). ` +
            "Отправка разрешена только для подтверждённого изолированного стенда.",
        ),
      );
      const confirmed = await selectOne(
        "Подтвердить внешний стенд (--auth-allow-external)?",
        [
          { value: "no", label: "нет — заблокировать (код 2)" },
          { value: "yes", label: "да — подтверждаю отправку seed/reset на этот хост" },
        ],
        0,
      );
      if (confirmed !== "yes") {
        throw new RunnerConfigError(
          `staging-seed: внешний/prod хост "${externalHosts.join(", ")}" заблокирован без явного подтверждения --auth-allow-external`,
        );
      }
      allowExternal = true;
    }
  }
  return {
    authSeedUrl,
    authResetUrl,
    ...(allowExternal ? { authAllowExternal: true } : {}),
  };
}

interface ManualPromptValues {
  readonly url: string;
  readonly telegramSelector?: string;
  readonly confirmSelector?: string;
  readonly timeoutMs: number;
}

async function askManualAuthInputs(defaults: {
  readonly url?: string;
  readonly telegramSelector?: string;
  readonly confirmSelector?: string;
  readonly timeoutMs?: number;
}): Promise<ManualPromptValues> {
  const url = await askUrl("URL для ручного входа (Telegram)", defaults.url ?? "http://localhost:5173");
  const telegramSelector = await askOptionalSelector(
    "CSS-селектор кнопки Telegram (пусто — без автоклика)",
    defaults.telegramSelector,
  );
  const confirmSelector = await askOptionalSelector(
    "CSS-селектор подтверждения входа (пусто — подтверждение Enter в терминале)",
    defaults.confirmSelector,
  );
  let timeoutMs = defaults.timeoutMs ?? AUTH_MANUAL_DEFAULT_TIMEOUT_MS;
  for (;;) {
    const raw = await askText(
      "Таймаут ожидания входа, секунд",
      String(Math.max(1, Math.round(timeoutMs / 1000))),
    );
    if (/^\d+$/.test(raw)) {
      const seconds = Number(raw);
      if (Number.isSafeInteger(seconds) && seconds >= 1 && seconds <= 86_400) {
        timeoutMs = seconds * 1000;
        break;
      }
    }
    console.log(ui.red("  Нужно целое число секунд от 1 до 86400"));
  }
  return {
    url,
    ...(telegramSelector !== undefined ? { telegramSelector } : {}),
    ...(confirmSelector !== undefined ? { confirmSelector } : {}),
    timeoutMs,
  };
}

async function runManualAuthFromWizard(cwd: string, values: ManualPromptValues): Promise<void> {
  const result = await runManualBootstrap({
    cwd,
    url: values.url,
    ...(values.telegramSelector !== undefined ? { telegramSelector: values.telegramSelector } : {}),
    ...(values.confirmSelector !== undefined ? { confirmSelector: values.confirmSelector } : {}),
    timeoutMs: values.timeoutMs,
  });
  console.log(
    ui.green(
      `Сессия сохранена: ${result.storageStateRel} (cookies=${result.cookies}, localStorage=${result.origins})`,
    ),
  );
}

function assertLocalDevBypassUrl(baseUrl: string): void {
  let parsed: URL | undefined;
  try {
    parsed = new URL(baseUrl);
  } catch {
    parsed = undefined;
  }
  if (
    parsed === undefined ||
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    !isLocalAuthHostname(parsed.hostname)
  ) {
    throw new RunnerConfigError(
      `dev-bypass разрешён только для localhost/127.0.0.1/::1; URL "${baseUrl}" заблокирован (код 2)`,
    );
  }
}

function pickIndex(values: readonly string[], preferred: string | undefined, fallback: string): number {
  const index = preferred !== undefined ? values.indexOf(preferred) : -1;
  if (index >= 0) return index;
  return Math.max(0, values.indexOf(fallback));
}

function initialDevices(config: QaProjectConfig | undefined): string[] {
  const selectors = config?.devices;
  if (!selectors || selectors.length === 0) return ["all"];
  const expanded = new Set<string>();
  for (const selector of selectors) {
    if (selector === "all") return ["all"];
    if (selector === "mobile") {
      expanded.add("ios-phone");
      expanded.add("android-phone");
    } else if (selector === "tablets") {
      expanded.add("ipad");
      expanded.add("android-tablet");
    } else if (selector === "desktop") {
      expanded.add("desktop");
    } else if ((BASE_DEVICES as readonly string[]).includes(selector)) {
      expanded.add(selector);
    }
  }
  if (expanded.size === BASE_DEVICES.length) return ["all"];
  return expanded.size > 0 ? [...expanded] : ["all"];
}

type RunPresetChoice = "fast" | "full" | "custom";

interface RunPresetValues {
  readonly devices: readonly string[];
  readonly orientation: Orientation;
  readonly matrix: QaConfigMatrixStrategy;
  readonly explore: boolean;
  readonly headed: boolean;
  readonly recordAll: boolean;
}

const RUN_WIZARD_PRESETS: Readonly<Record<"fast" | "full", RunPresetValues>> = {
  fast: {
    devices: ["ios-phone", "android-phone"],
    orientation: "portrait",
    matrix: "smoke",
    explore: false,
    headed: false,
    recordAll: false,
  },
  full: {
    devices: ["all"],
    orientation: "both",
    matrix: "pairwise",
    explore: true,
    headed: false,
    recordAll: false,
  },
};

/** Interactive qa run wizard. The caller decides whether TTY/flag conditions allow it. */
export async function runWizard(options: {
  readonly cwd: string;
  readonly config?: QaProjectConfig;
  readonly preset?: "fast" | "full";
}): Promise<WizardResult> {
  const disposeCancellation = beginWizardCancellation();
  try {
    return await runWizardInteractive(options);
  } finally {
    disposeCancellation();
  }
}

async function runWizardInteractive(options: {
  readonly cwd: string;
  readonly config?: QaProjectConfig;
  readonly preset?: "fast" | "full";
}): Promise<WizardResult> {
  const { cwd, config } = options;
  const detection = await guardWizardCancellation(detectProject(cwd));

  console.log(ui.title("Мастер qa run", "(Esc или Ctrl+C — отмена)"));
  console.log(ui.separator(58));

  const presetOptions: Option[] = [
    {
      value: "fast",
      label: "fast — ios-phone, android-phone; portrait; smoke; без explore",
    },
    { value: "full", label: "full — all; both; pairwise; explore" },
    {
      value: "custom",
      label: config
        ? "вручную — текущие значения qa/config.json"
        : "вручную — выбрать устройства и параметры",
    },
  ];
  const initialPreset: RunPresetChoice = options.preset ?? (config ? "custom" : "fast");
  const presetChoice = (await selectOne(
    "Пресет",
    presetOptions,
    pickIndex(
      presetOptions.map((option) => option.value),
      initialPreset,
      "custom",
    ),
  )) as RunPresetChoice;

  let initialDeviceValues: string[];
  let initialOrientation: Orientation;
  let initialMatrix: QaConfigMatrixStrategy;
  let initialExtras: string[];
  if (presetChoice === "custom") {
    initialDeviceValues = initialDevices(config);
    initialOrientation = config?.orientation ?? "portrait";
    initialMatrix = config?.matrix ?? "smoke";
    initialExtras = [
      ...(config?.explore === true ? ["explore"] : []),
      ...(config?.headed === true ? ["headed"] : []),
      ...(config?.recordAll === true ? ["recordAll"] : []),
    ];
  } else {
    const preset = RUN_WIZARD_PRESETS[presetChoice];
    initialDeviceValues = [...preset.devices];
    initialOrientation = preset.orientation;
    initialMatrix = preset.matrix;
    initialExtras = [
      ...(preset.explore ? ["explore"] : []),
      ...(preset.headed ? ["headed"] : []),
      ...(preset.recordAll ? ["recordAll"] : []),
    ];
  }

  const initialTarget =
    config?.targetType === "vite-pwa" || config?.targetType === "web-url"
      ? config.targetType
      : detection.targetType;
  const targetType = (await selectOne(
    "Цель",
    [
      { value: "vite-pwa", label: "vite-pwa — локальный Vite/PWA (baseUrl + serverCommand)" },
      { value: "web-url", label: "web-url — готовый сайт по URL" },
    ],
    initialTarget === "web-url" ? 1 : 0,
  )) as "vite-pwa" | "web-url";

  let baseUrl = config?.baseUrl ?? "";
  let serverCommand = config?.serverCommand ?? "";
  if (targetType === "vite-pwa") {
    baseUrl = await askUrl("baseUrl", baseUrl || detection.baseUrl || "http://localhost:5173");
    const command = await askText(
      "serverCommand (пусто — оставить текущий, - — не запускать сервер)",
      serverCommand || detection.serverCommand,
    );
    serverCommand = command === "-" ? "" : command;
  } else {
    baseUrl = await askUrl("URL сайта", baseUrl);
    serverCommand = "";
  }

  const deviceOptions: Option[] = [
    { value: "all", label: "all — все 5 базовых классов" },
    ...BASE_DEVICES.map((value) => ({ value, label: value })),
  ];
  const selectedDevices = await selectMany("Устройства", deviceOptions, initialDeviceValues, {
    allValue: "all",
    allChildren: BASE_DEVICES,
    emptyError: "Выберите хотя бы одно устройство",
  });
  const devices: DeviceSelector[] =
    selectedDevices.includes("all") ? ["all"] : (selectedDevices as DeviceSelector[]);

  const orientationValues = ["portrait", "landscape", "both"] as const;
  const orientation = (await selectOne(
    "Ориентация",
    orientationValues.map((value) => ({ value, label: value })),
    pickIndex(orientationValues, initialOrientation, "portrait"),
  )) as Orientation;

  const matrixValues = ["smoke", "pairwise", "full"] as const;
  const matrix = (await selectOne(
    "Матрица",
    [
      { value: "smoke", label: "smoke — одна комбинация" },
      { value: "pairwise", label: "pairwise — попарное покрытие" },
      { value: "full", label: "full — полное произведение" },
    ],
    pickIndex(matrixValues, initialMatrix, "smoke"),
  )) as QaConfigMatrixStrategy;

  const extras = await selectMany(
    "Дополнительно",
    [
      { value: "explore", label: "explore — BFS-обход интерфейса" },
      { value: "headed", label: "headed — показывать окна браузера" },
      { value: "recordAll", label: "record-all — видео для всех кейсов" },
    ],
    initialExtras,
    { allowEmpty: true },
  );
  const explore = extras.includes("explore");
  const headed = extras.includes("headed");
  const recordAll = extras.includes("recordAll");

  const authChoice = await selectOne(
    "Тестовая авторизация (A/B/C)",
    [
      { value: "off", label: "off — не менять авторизацию из плана" },
      {
        value: "dev-bypass",
        label: "A dev-bypass — локальный DEV-обход только для localhost/127.0.0.1",
      },
      {
        value: "staging-seed",
        label: "B staging-seed — seed/reset изолированного стенда (защита от prod)",
      },
      {
        value: "manual-telegram",
        label: "C manual-telegram — ручной вход (Telegram) в headed-браузере + storageState",
      },
    ],
    0,
  );
  let authSelection: WizardAuthSelection | undefined;
  if (authChoice === "dev-bypass") {
    assertLocalDevBypassUrl(baseUrl);
    console.log(
      ui.dim(
        "dev-bypass: только DEV + localhost/127.0.0.1, в план добавляются флаг/seed и scaffold qa/.auth/dev-bypass.md; код проекта не меняется.",
      ),
    );
    authSelection = { authMode: "dev-bypass" };
  } else if (authChoice === "staging-seed") {
    const staging = await promptStagingAuth({ baseUrl });
    authSelection = { authMode: "staging-seed", ...staging };
  } else if (authChoice === "manual-telegram") {
    const manual = await askManualAuthInputs({ url: baseUrl });
    await runManualAuthFromWizard(cwd, manual);
    authSelection = {
      authMode: "manual-telegram",
      authStorageStatePath: MANUAL_STORAGE_STATE_REL,
      manualBootstrapDone: true,
    };
  }

  const save = (await selectOne(
    "Сохранить выбранные дефолты в qa/config.json?",
    [
      { value: "yes", label: "да — записать qa/config.json (test-plan.json не меняется)" },
      { value: "no", label: "нет — использовать только для этого запуска" },
    ],
    0,
  )) === "yes";

  const result: QaProjectConfig = {
    schemaVersion: 1,
    targetType,
    devices,
    orientation,
    serverCommand,
    baseUrl,
    disabledModules: config?.disabledModules ?? [],
    matrix,
    explore,
    headed,
    recordAll,
  };

  const selectedPreset = presetChoice === "custom" ? undefined : RUN_WIZARD_PRESETS[presetChoice];
  const presetChanged =
    selectedPreset !== undefined &&
    (devices.join(",") !== selectedPreset.devices.join(",") ||
      orientation !== selectedPreset.orientation ||
      matrix !== selectedPreset.matrix ||
      explore !== selectedPreset.explore ||
      headed !== selectedPreset.headed ||
      recordAll !== selectedPreset.recordAll);
  const presetSummary =
    presetChoice === "custom"
      ? "вручную"
      : presetChanged
        ? `${presetChoice} (с изменениями)`
        : presetChoice;
  const extraSummary = [
    explore ? "explore" : "",
    headed ? "headed" : "",
    recordAll ? "record-all" : "",
  ].filter(Boolean);

  console.log(ui.heading("Сводка перед запуском"));
  console.log(`  ${ui.bold("Пресет:")} ${presetSummary}`);
  console.log(
    `  ${ui.bold("Цель:")} ${targetType} · ${baseUrl}` +
      (serverCommand
        ? ` · server: ${serverCommand}`
        : targetType === "vite-pwa"
          ? " · без запуска сервера"
          : ""),
  );
  console.log(`  ${ui.bold("Устройства:")} ${devices.join(", ")}`);
  console.log(`  ${ui.bold("Ориентация:")} ${orientation}`);
  console.log(`  ${ui.bold("Матрица:")} ${matrix}`);
  console.log(`  ${ui.bold("Опции:")} ${extraSummary.length > 0 ? extraSummary.join(", ") : "нет"}`);
  console.log(`  ${ui.bold("Авторизация:")} ${authSelection?.authMode ?? "off (из плана)"}`);
  console.log(`  ${ui.bold("Сохранить в qa/config.json:")} ${save ? "да" : "нет"}`);
  return { config: result, save, ...(authSelection !== undefined ? { auth: authSelection } : {}) };
}

/** Interactive qa analyze wizard. The caller decides whether TTY/flag conditions allow it. */
export async function runAnalyzeWizard(options: {
  readonly cwd: string;
  readonly defaults?: AnalyzeWizardDefaults;
  readonly opencodeBin?: string;
  readonly defaultAuthUrl?: string;
}): Promise<AnalyzeWizardResult> {
  const disposeCancellation = beginWizardCancellation();
  try {
    return await runAnalyzeWizardInteractive(options);
  } finally {
    disposeCancellation();
  }
}

async function runAnalyzeWizardInteractive(options: {
  readonly cwd: string;
  readonly defaults?: AnalyzeWizardDefaults;
  readonly opencodeBin?: string;
  readonly defaultAuthUrl?: string;
}): Promise<AnalyzeWizardResult> {
  const { cwd, defaults } = options;
  console.log(ui.title("Мастер qa analyze", "(Esc или Ctrl+C — отмена)"));
  console.log(ui.separator(58));
  console.log(ui.dim("Получаю список моделей: opencode models…"));
  const listed = await guardWizardCancellation(
    listOpencodeModels({
      cwd,
      ...(options.opencodeBin !== undefined ? { opencodeBin: options.opencodeBin } : {}),
    }),
  );
  if (listed.fallback) {
    const reason = listed.error ? ` (${listed.error})` : "";
    console.log(
      ui.dim(`Список моделей недоступен${reason}: доступны модель по умолчанию и ручной ввод.`),
    );
  }

  const manualModelValue = "__manual_model__";
  const modelOptions: Option[] = listed.models.map((id) => ({
    value: id,
    label: id === ANALYZE_DEFAULT_MODEL ? `${id} — по умолчанию` : id,
  }));
  modelOptions.push({
    value: manualModelValue,
    label: "ввести модель вручную (<provider/model>)",
  });
  const initialModel = defaults?.model ?? ANALYZE_DEFAULT_MODEL;
  const modelIndex = Math.max(
    0,
    modelOptions.findIndex((option) => option.value === initialModel),
  );
  let model = await selectOne("Модель", modelOptions, modelIndex, {
    maxVisible: 7,
    subtitle: `Выбор модели для анализа · доступно: ${listed.models.length}`,
  });
  if (model === manualModelValue) {
    model = await askModel("Модель (<provider/model>)", initialModel);
  }

  const concurrencyValues = ["1", "2", "4"] as const;
  const concurrency = Number(
    await selectOne(
      "Concurrency (--concurrency)",
      concurrencyValues.map((value) => ({
        value,
        label:
          Number(value) === ANALYZE_DEFAULT_CONCURRENCY ? `${value} — по умолчанию` : value,
      })),
      pickIndex(
        concurrencyValues,
        String(defaults?.concurrency ?? ANALYZE_DEFAULT_CONCURRENCY),
        String(ANALYZE_DEFAULT_CONCURRENCY),
      ),
    ),
  );

  const fixValues = ["0", "1", "2", "3"] as const;
  const maxFixAttempts = Number(
    await selectOne(
      "Максимум исправлений (--max-fix-attempts)",
      fixValues.map((value) => ({
        value,
        label:
          Number(value) === ANALYZE_DEFAULT_MAX_FIX_ATTEMPTS
            ? `${value} — по умолчанию`
            : value,
      })),
      pickIndex(
        fixValues,
        String(defaults?.maxFixAttempts ?? ANALYZE_DEFAULT_MAX_FIX_ATTEMPTS),
        String(ANALYZE_DEFAULT_MAX_FIX_ATTEMPTS),
      ),
    ),
  );

  const mode = await selectOne(
    "Режим",
    [
      { value: "normal", label: "обычный — выполнить анализ и записать qa/test-plan.json" },
      { value: "dry-run", label: "dry-run — показать задачи без вызовов opencode и записи" },
    ],
    defaults?.dryRun ? 1 : 0,
  );
  const dryRun = mode === "dry-run";

  const authModeValues = [
    "off",
    "auto",
    "mock-session",
    "storage-state",
    "dev-bypass",
    "staging-seed",
    "manual-telegram",
  ] as const;
  const authMode = (await selectOne(
    "Тестовая авторизация (--auth-mode)",
    [
      {
        value: "off",
        label: "off — не анализировать авторизацию (по умолчанию)",
      },
      {
        value: "auto",
        label: "auto — найти auth-guard и выбрать mock-session или storage-state",
      },
      {
        value: "mock-session",
        label: "mock-session — mockRoutes + synthetic seed (localStorage/sessionStorage/cookies)",
      },
      {
        value: "storage-state",
        label: "storage-state — Playwright storageState (qa/.auth/storage-state.json)",
      },
      {
        value: "dev-bypass",
        label: "A dev-bypass — локальный DEV-обход только localhost/127.0.0.1 (scaffold, не прод)",
      },
      {
        value: "staging-seed",
        label: "B staging-seed — seed/reset изолированного стенда (блок внешних URL без подтверждения)",
      },
      {
        value: "manual-telegram",
        label: "C manual-telegram — headed-вход Telegram + qa/.auth/storage-state.json",
      },
    ],
    pickIndex(authModeValues, defaults?.authMode ?? "off", "off"),
  )) as AuthMode;

  let authExtras: {
    authSeedUrl?: string;
    authResetUrl?: string;
    authAllowExternal?: boolean;
    authUrl?: string;
    authTelegramSelector?: string;
    authConfirmSelector?: string;
    authTimeoutMs?: number;
    manualAuthDone?: boolean;
  } = {};

  if (authMode === "dev-bypass") {
    console.log(
      ui.dim(
        "dev-bypass: задача auth сформирует scaffold qa/.auth/dev-bypass.{json,md}; обход только DEV + localhost/127.0.0.1, в production-сборку не попадает.",
      ),
    );
    if (dryRun) {
      console.log(ui.dim("dry-run: файлы scaffold не создаются."));
    }
  } else if (authMode === "staging-seed") {
    const baseUrl = defaults?.authUrl ?? options.defaultAuthUrl;
    const staging = await promptStagingAuth({
      ...(baseUrl !== undefined ? { baseUrl } : {}),
      ...(defaults?.authSeedUrl !== undefined ? { seedDefault: defaults.authSeedUrl } : {}),
      ...(defaults?.authResetUrl !== undefined ? { resetDefault: defaults.authResetUrl } : {}),
      ...(defaults?.authAllowExternal === true ? { allowExternal: true } : {}),
    });
    authExtras = { ...authExtras, ...staging };
  } else if (authMode === "manual-telegram") {
    if (dryRun) {
      console.log(
        ui.dim("dry-run: headed-bootstrap и запись qa/.auth/storage-state.json не выполняются."),
      );
    } else {
      const manual = await askManualAuthInputs({
        ...(defaults?.authUrl ?? options.defaultAuthUrl
          ? { url: (defaults?.authUrl ?? options.defaultAuthUrl)! }
          : {}),
        ...(defaults?.authTelegramSelector !== undefined
          ? { telegramSelector: defaults.authTelegramSelector }
          : {}),
        ...(defaults?.authConfirmSelector !== undefined
          ? { confirmSelector: defaults.authConfirmSelector }
          : {}),
        ...(defaults?.authTimeoutMs !== undefined ? { timeoutMs: defaults.authTimeoutMs } : {}),
      });
      await runManualAuthFromWizard(cwd, manual);
      authExtras = {
        authUrl: manual.url,
        ...(manual.telegramSelector !== undefined
          ? { authTelegramSelector: manual.telegramSelector }
          : {}),
        ...(manual.confirmSelector !== undefined
          ? { authConfirmSelector: manual.confirmSelector }
          : {}),
        authTimeoutMs: manual.timeoutMs,
        manualAuthDone: true,
      };
    }
  }

  const keepTmp =
    (await selectOne(
      "Сохранить qa/.tmp/ (--keep-tmp)?",
      [
        { value: "no", label: "нет — удалить временную папку после завершения" },
        { value: "yes", label: "да — не удалять qa/.tmp/ (--keep-tmp)" },
      ],
      defaults?.keepTmp ? 1 : 0,
    )) === "yes";

  console.log(
    `${ui.heading("Итог:")} модель=${model}, concurrency=${concurrency}, ` +
      `max-fix-attempts=${maxFixAttempts}, auth-mode=${authMode}, ` +
      `режим=${dryRun ? "dry-run" : "обычный"}, keep-tmp=${keepTmp ? "да" : "нет"}`,
  );
  return { model, concurrency, maxFixAttempts, dryRun, keepTmp, authMode, ...authExtras };
}

/** Offer the next step after a successful interactive qa analyze run. */
export async function promptAnalyzeNextAction(): Promise<AnalyzeNextAction> {
  const value = await selectOne(
    "Следующее действие",
    [
      { value: "exit", label: "выйти" },
      { value: "validate", label: "qa validate — проверить qa/test-plan.json" },
      { value: "run-fast", label: "qa run --preset fast — быстрый прогон" },
    ],
    0,
  );
  return value as AnalyzeNextAction;
}

export type RunNextAction =
  | "report"
  | "trace"
  | "prompt-fix"
  | "analyze"
  | "analyze-auth"
  | "exit";

export interface RunNextActionOptions {
  readonly hasFailures: boolean;
  readonly hasTrace?: boolean;
  readonly hasAuthFailure?: boolean;
}

/** Offer the next step after an interactive qa run. Only called from TTY. */
export async function promptRunNextAction(options: RunNextActionOptions): Promise<RunNextAction> {
  const items: Option[] = [{ value: "report", label: "qa report — открыть отчёт в браузере" }];
  if (options.hasFailures) {
    if (options.hasTrace === true) {
      items.push({
        value: "trace",
        label: "открыть trace первого падения (trace.zip)",
      });
    }
    if (options.hasAuthFailure === true) {
      items.push({
        value: "analyze-auth",
        label: "qa analyze --auth-mode auto — подготовить тестовую авторизацию и обновить план",
      });
    }
    items.push(
      {
        value: "prompt-fix",
        label: "qa prompt fix --copy — скопировать и показать промт для ИИ",
      },
      { value: "analyze", label: "qa analyze — обновить локаторы и план" },
    );
  }
  items.push({ value: "exit", label: options.hasFailures ? "выйти (код 1)" : "выйти" });
  const value = await selectOne("Следующее действие", items, 0);
  return value as RunNextAction;
}
