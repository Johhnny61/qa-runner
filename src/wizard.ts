import { createInterface, emitKeypressEvents } from "node:readline";
import {
  ANALYZE_DEFAULT_CONCURRENCY,
  ANALYZE_DEFAULT_MAX_FIX_ATTEMPTS,
  ANALYZE_DEFAULT_MODEL,
  listOpencodeModels,
} from "./analyze.js";
import type { DeviceSelector, Orientation } from "./contracts/schema.js";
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

export interface WizardResult {
  readonly config: QaProjectConfig;
  readonly save: boolean;
}

export interface AnalyzeWizardDefaults {
  readonly model?: string;
  readonly concurrency?: number;
  readonly maxFixAttempts?: number;
  readonly dryRun?: boolean;
  readonly keepTmp?: boolean;
}

export interface AnalyzeWizardResult {
  readonly model: string;
  readonly concurrency: number;
  readonly maxFixAttempts: number;
  readonly dryRun: boolean;
  readonly keepTmp: boolean;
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
  const wasRaw = stdin.isRaw ?? false;
  emitKeypressEvents(stdin);
  stdin.setRawMode(true);
  stdin.resume();
  stdout.write(HIDE_CURSOR);

  let rendered = 0;
  const clearRendered = (): void => {
    if (rendered > 0) {
      stdout.write(`\x1b[${rendered}A\r\x1b[J`);
      rendered = 0;
    } else {
      stdout.write("\r\x1b[2K");
    }
  };
  const render = (): void => {
    const rawColumns = stdout.columns;
    const columns = rawColumns !== undefined && rawColumns > 0 ? rawColumns : 80;
    const lines = buildLines().map((line) => truncateAnsi(line, Math.max(20, columns - 1)));
    clearRendered();
    for (const line of lines) stdout.write(`${CLEAR_LINE}${line}\r\n`);
    rendered = lines.length;
  };

  return new Promise<T>((resolvePromise, rejectPromise) => {
    const cleanup = (): void => {
      stdin.removeListener("keypress", onKeypress);
      try {
        stdin.setRawMode(wasRaw);
      } catch {
        // Terminal may already be gone.
      }
      stdin.pause();
      clearRendered();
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
    lines.push(`${ui.bold(title)}${counter}`);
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
      ui.bold(title),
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
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  return new Promise<string>((resolvePromise, rejectPromise) => {
    let settled = false;
    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      process.stdin.removeListener("keypress", onKeypress);
      rl.removeListener("SIGINT", onSigint);
      rl.close();
      callback();
    };
    const onSigint = (): void => finish(() => rejectPromise(new WizardCancelledError()));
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

/** Interactive qa run wizard. The caller decides whether TTY/flag conditions allow it. */
export async function runWizard(options: {
  readonly cwd: string;
  readonly config?: QaProjectConfig;
}): Promise<WizardResult> {
  const { cwd, config } = options;
  const detection = await detectProject(cwd);

  console.log("");
  console.log(`${ui.bold("Мастер qa run")} ${ui.dim("(Esc или Ctrl+C — отмена)")}`);
  console.log(ui.separator(58));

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
  const selectedDevices = await selectMany("Устройства", deviceOptions, initialDevices(config), {
    allValue: "all",
    allChildren: BASE_DEVICES,
    emptyError: "Выберите хотя бы одно устройство",
  });
  const devices: DeviceSelector[] =
    selectedDevices.includes("all") ? ["all"] : (selectedDevices as DeviceSelector[]);

  const orientation = (await selectOne(
    "Ориентация",
    [
      { value: "portrait", label: "portrait" },
      { value: "landscape", label: "landscape" },
      { value: "both", label: "both" },
    ],
    Math.max(0, ["portrait", "landscape", "both"].indexOf(config?.orientation ?? "portrait")),
  )) as Orientation;

  const matrix = (await selectOne(
    "Матрица",
    [
      { value: "smoke", label: "smoke — одна комбинация" },
      { value: "pairwise", label: "pairwise — попарное покрытие" },
      { value: "full", label: "full — полное произведение" },
    ],
    Math.max(0, ["smoke", "pairwise", "full"].indexOf(config?.matrix ?? "smoke")),
  )) as QaConfigMatrixStrategy;

  const extras = await selectMany(
    "Дополнительно",
    [
      { value: "explore", label: "explore — BFS-обход интерфейса" },
      { value: "headed", label: "headed — показывать окна браузера" },
      { value: "recordAll", label: "record-all — видео для всех кейсов" },
    ],
    [
      ...(config?.explore === true ? ["explore"] : []),
      ...(config?.headed === true ? ["headed"] : []),
      ...(config?.recordAll === true ? ["recordAll"] : []),
    ],
    { allowEmpty: true },
  );
  const explore = extras.includes("explore");
  const headed = extras.includes("headed");
  const recordAll = extras.includes("recordAll");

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

  console.log("");
  console.log(
    `${ui.bold("Итог:")} ${targetType}, ${devices.join(",")}, ${orientation}, ${matrix}` +
      `${explore ? ", explore" : ""}${headed ? ", headed" : ""}${recordAll ? ", record-all" : ""}`,
  );
  return { config: result, save };
}

/** Interactive qa analyze wizard. The caller decides whether TTY/flag conditions allow it. */
export async function runAnalyzeWizard(options: {
  readonly cwd: string;
  readonly defaults?: AnalyzeWizardDefaults;
  readonly opencodeBin?: string;
}): Promise<AnalyzeWizardResult> {
  const { cwd, defaults } = options;
  console.log("");
  console.log(`${ui.bold("Мастер qa analyze")} ${ui.dim("(Esc или Ctrl+C — отмена)")}`);
  console.log(ui.separator(58));
  console.log(ui.dim("Получаю список моделей: opencode models…"));
  const listed = await listOpencodeModels({
    cwd,
    ...(options.opencodeBin !== undefined ? { opencodeBin: options.opencodeBin } : {}),
  });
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

  const keepTmp =
    (await selectOne(
      "Сохранить qa/.tmp/ (--keep-tmp)?",
      [
        { value: "no", label: "нет — удалить временную папку после завершения" },
        { value: "yes", label: "да — не удалять qa/.tmp/ (--keep-tmp)" },
      ],
      defaults?.keepTmp ? 1 : 0,
    )) === "yes";

  console.log("");
  console.log(
    `${ui.bold("Итог:")} модель=${model}, concurrency=${concurrency}, ` +
      `max-fix-attempts=${maxFixAttempts}, режим=${dryRun ? "dry-run" : "обычный"}, ` +
      `keep-tmp=${keepTmp ? "да" : "нет"}`,
  );
  return { model, concurrency, maxFixAttempts, dryRun, keepTmp };
}

/** Offer the next step after a successful interactive qa analyze run. */
export async function promptAnalyzeNextAction(): Promise<AnalyzeNextAction> {
  console.log("");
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
