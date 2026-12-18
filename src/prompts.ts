import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const PROMPT_MODES = ["generate", "update", "fix"] as const;
export type PromptMode = (typeof PROMPT_MODES)[number];

export const LATEST_REPORT_JSON_RELATIVE = "qa/.runs/latest/report.json";

export interface PromptOptions {
  readonly cwd?: string;
  readonly packageRoot?: string;
  readonly reportPath?: string;
}

export interface FailedRunsSummary {
  readonly exists: boolean;
  readonly failedIds: readonly string[];
  readonly error?: string;
}

export interface ClipboardResult {
  readonly ok: boolean;
  readonly command?: string;
}

function realpathOrResolve(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Package root works for both src/prompts.ts (tsx) and dist/prompts.js (built CLI). */
export function resolvePackageRoot(): string {
  const moduleDir = fileURLToPath(new URL(".", import.meta.url));
  return realpathOrResolve(resolve(moduleDir, ".."));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const clean = value.replace(/\s+/g, " ").trim();
  return clean.length > 0 ? clean.slice(0, 200) : undefined;
}

/** Reads only failed run ids/labels from report.json; never throws. */
export async function readFailedRunsSummary(reportPath: string): Promise<FailedRunsSummary> {
  let raw: string;
  try {
    raw = await readFile(reportPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return { exists: false, failedIds: [] };
    }
    return { exists: false, failedIds: [], error: error instanceof Error ? error.message : String(error) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { exists: true, failedIds: [], error: error instanceof Error ? error.message : String(error) };
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.runs)) {
    return { exists: true, failedIds: [], error: "report.json не содержит массив runs" };
  }
  const failedIds: string[] = [];
  for (const run of parsed.runs) {
    if (!isRecord(run) || run.status !== "failed") continue;
    const id = cleanId(run.label) ?? cleanId(run.id) ?? `run-${failedIds.length + 1}`;
    if (!failedIds.includes(id)) failedIds.push(id);
  }
  return { exists: true, failedIds };
}

function failedRunsLine(summary: FailedRunsSummary): string {
  if (!summary.exists) {
    if (summary.error) return `Файл отчёта не удалось прочитать (${summary.error}). Сначала проверь путь к report.json и при необходимости выполни qa run.`;
    return "Файл отчёта пока не найден. Сначала выполни qa run, затем снова вызови qa prompt fix --copy.";
  }
  if (summary.error) return `Файл отчёта повреждён (${summary.error}). Перезапусти qa run, чтобы получить свежий report.json.`;
  if (summary.failedIds.length === 0) return "Упавших прогонов в report.json нет (failed=0). Проверь предупреждения и ограничения движков.";
  const shown = summary.failedIds.slice(0, 12);
  const tail = summary.failedIds.length > shown.length ? `, ещё ${summary.failedIds.length - shown.length}` : "";
  return `Упавшие прогоны (${summary.failedIds.length}): ${shown.join(", ")}${tail}`;
}

function buildGeneratePrompt(cwd: string, packageRoot: string): string {
  const planPath = `${cwd}/qa/test-plan.json`;
  const schemaPath = existsSync(`${cwd}/qa/schema.json`)
    ? `${cwd}/qa/schema.json`
    : `${packageRoot}/qa/schema.json`;
  return [
    "Ты — QA-инженер. Подготовь план тестирования qa-runner для текущего проекта.",
    "",
    `Текущая папка проекта: ${cwd}`,
    `Пакет qa-runner: ${packageRoot}`,
    `Инструкция генератора (prompts/GENERATOR.md): ${packageRoot}/prompts/GENERATOR.md`,
    `Схема плана (qa/schema.json): ${schemaPath}`,
    `Целевой файл плана: ${planPath}`,
    "",
    "Задача:",
    "1) Прочитай инструкцию генератора и схему qa/schema.json. Не выдумывай поля, которых нет в схеме.",
    "2) Просканируй текущий проект: package.json, конфиги сборки и vite.config, маршруты, экраны, компоненты, API, существующие data-testid, роли, aria-label и видимые тексты.",
    "3) Создай файл qa/test-plan.json в текущей папке проекта. Опиши target, устройства, состояния данных, mockRoutes и flows по реальному коду проекта. Используй только демо-данные и не направляй проверки на реальную базу данных.",
    "4) Используй только разрешённые локаторы: testId, role вместе с name, label или text. Сырые CSS- и XPath-селекторы запрещены.",
    "5) Если важному элементу не хватает data-testid и нет надёжного разрешённого локатора, не придумывай селектор, а выпиши недостающий data-testid отдельным списком: файл или компонент и предлагаемое имя.",
    "6) Запусти проверку qa validate qa/test-plan.json. Если команда qa недоступна, используй node " + `"${packageRoot}/dist/cli.js" validate qa/test-plan.json` + ". Исправляй план, пока проверка не завершится с кодом выхода 0 (exit 0).",
    "7) В итоговом ответе перечисли, что изменено в qa/test-plan.json, покажи результат qa validate с кодом выхода 0 (exit 0) и полный список недостающих data-testid.",
    "",
  ].join("\n");
}

function buildUpdatePrompt(cwd: string, packageRoot: string): string {
  const planPath = `${cwd}/qa/test-plan.json`;
  const schemaPath = existsSync(`${cwd}/qa/schema.json`)
    ? `${cwd}/qa/schema.json`
    : `${packageRoot}/qa/schema.json`;
  return [
    "Ты — QA-инженер. Инкрементально обнови план тестирования qa-runner по изменениям в git.",
    "",
    `Текущая папка проекта: ${cwd}`,
    `Пакет qa-runner: ${packageRoot}`,
    `Инструкция генератора (prompts/GENERATOR.md): ${packageRoot}/prompts/GENERATOR.md`,
    `Схема плана (qa/schema.json): ${schemaPath}`,
    `Обновляемый файл плана: ${planPath}`,
    "",
    "Задача:",
    "1) Прочитай prompts/GENERATOR.md, qa/schema.json и существующий qa/test-plan.json.",
    "2) Посмотри git status --short, git diff и git diff --staged. Определи, какие экраны, компоненты, API, локаторы и data-testid изменились.",
    "3) Обнови только затронутые flows, steps, mockRoutes и локаторы. Сохрани существующие id, структуру, пользовательские правки и не перегенерируй план с нуля.",
    "4) Если проект не в git, сравни текущее состояние кода с qa/test-plan.json и меняй только реальные расхождения.",
    "5) Проверь обновлённый план командой qa validate qa/test-plan.json. Если qa недоступна, используй node " + `"${packageRoot}/dist/cli.js" validate qa/test-plan.json` + ". Добейся кода выхода 0 (exit 0).",
    "6) В ответе кратко перечисли изменённые flows и шаги, результат qa validate с кодом выхода 0 (exit 0) и недостающие data-testid, если они появились.",
    "",
  ].join("\n");
}

async function buildFixPrompt(cwd: string, packageRoot: string, reportPathInput?: string): Promise<string> {
  const reportPath = reportPathInput ? resolve(cwd, reportPathInput) : `${cwd}/${LATEST_REPORT_JSON_RELATIVE}`;
  const failedSummary = await readFailedRunsSummary(reportPath);
  return [
    "Ты — QA-инженер. Разбери падения тестов qa-runner и исправь их причины.",
    "",
    `Текущая папка проекта: ${cwd}`,
    `Пакет qa-runner: ${packageRoot}`,
    `Инструкция по исправлению (prompts/FIX_BUGS.md): ${packageRoot}/prompts/FIX_BUGS.md`,
    `Отчёт о прогоне: ${reportPath}`,
    failedRunsLine(failedSummary),
    "",
    "Задача:",
    "1) Прочитай prompts/FIX_BUGS.md и report.json. Читай только report.json и указанные в нём или в задаче файлы кода, не сканируй весь проект без необходимости.",
    "2) Для каждого упавшего прогона определи шаг, ошибку, диагностику и связанные артефакты: видео, failure.png, trace.zip и failure.json.",
    "3) Не удаляй тесты и не ослабляй проверки. Найди и исправь причину падения в коде приложения или в плане, а не симптом в отчёте.",
    "4) После исправления перезапусти только упавший flow командой qa run --flow ИМЯ_FLOW с нужными устройствами и ориентацией. Если qa недоступна, используй node " + `"${packageRoot}/dist/cli.js" run --flow ИМЯ_FLOW` + ".",
    "5) Убедись, что qa validate qa/test-plan.json завершается с кодом 0 (exit 0), и сообщи, какие файлы изменены и что показал перезапуск упавшего flow.",
    "",
  ].join("\n");
}

export async function buildPrompt(mode: PromptMode, options: PromptOptions = {}): Promise<string> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const packageRoot = realpathOrResolve(options.packageRoot ?? resolvePackageRoot());
  if (mode === "generate") return buildGeneratePrompt(cwd, packageRoot);
  if (mode === "update") return buildUpdatePrompt(cwd, packageRoot);
  return buildFixPrompt(cwd, packageRoot, options.reportPath);
}

function tryClipboardCommand(command: string, args: readonly string[], input: string): Promise<boolean> {
  return new Promise((resolvePromise) => {
    let settled = false;
    let child: ReturnType<typeof spawn> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolvePromise(ok);
    };
    try {
      child = spawn(command, [...args], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
    } catch {
      finish(false);
      return;
    }
    timer = setTimeout(() => {
      try {
        child?.kill("SIGKILL");
      } catch {
        // Process may already be gone.
      }
      finish(false);
    }, 1500);
    child.once("error", () => finish(false));
    child.once("close", (code) => finish(code === 0));
    child.stdin?.on("error", () => {
      // EPIPE when the clipboard utility exits early; close/error handles the result.
    });
    try {
      child.stdin?.end(input, "utf8");
    } catch {
      finish(false);
    }
  });
}

/** Best-effort OS clipboard copy: pbcopy (macOS), wl-copy/xclip (Linux), clip (Windows). */
export async function copyToClipboard(text: string): Promise<ClipboardResult> {
  const candidates: Array<{ command: string; args: string[] }> =
    process.platform === "darwin"
      ? [{ command: "pbcopy", args: [] }]
      : process.platform === "win32"
        ? [{ command: "clip", args: [] }]
        : [
            { command: "wl-copy", args: [] },
            { command: "xclip", args: ["-selection", "clipboard"] },
          ];
  for (const candidate of candidates) {
    const ok = await tryClipboardCommand(candidate.command, candidate.args, text);
    if (ok) return { ok: true, command: candidate.command };
  }
  return { ok: false };
}
