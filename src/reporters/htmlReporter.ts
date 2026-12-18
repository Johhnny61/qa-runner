import { posix } from "node:path";
import type { ArtifactStore } from "../core/artifactStore.js";
import type { QaHookContext, QaPlugin } from "../core/pluginRegistry.js";
import {
  REPORT_HTML_PATH,
  REPORT_LATEST_DIR,
  REPORT_RUN_STATUSES,
  REPORT_SCHEMA_VERSION,
  WEBKIT_LIMITATION_RU,
  type ExplorerMap,
  type QaReport,
  type ReportMotionData,
  type ReportRun,
  type ReportStep,
  type ReportVisualDiff,
} from "./reportTypes.js";

export const REPORTER_HTML_ID = "reporter-html";

export function escapeHtml(value: unknown): string {
  const text = value === undefined || value === null ? "" : String(value);
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function cleanStoreKey(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const raw = value.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!raw || raw.includes("\0") || raw.includes("://")) return undefined;
  if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw) || raw.startsWith("~")) return undefined;
  const segments = raw.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) return undefined;
  return segments.join("/");
}

function cleanRelativeDir(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const raw = value.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (!raw || raw === ".") return ".";
  if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) return fallback;
  const segments = raw.split("/").filter(Boolean);
  if (segments.length === 0 || segments.some((segment) => segment === "." || segment === "..")) return fallback;
  return segments.join("/");
}

function encodeRelativePath(path: string): string {
  return path
    .split("/")
    .map((segment) => (segment === "." || segment === ".." ? segment : encodeURIComponent(segment)))
    .join("/");
}

function artifactHref(reportDir: string, key: unknown, _artifactRoot: string): string {
  const clean = cleanStoreKey(key);
  if (!clean) return "";
  const rel = posix.relative(cleanRelativeDir(reportDir, REPORT_LATEST_DIR), clean);
  if (!rel || rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) return "";
  return encodeRelativePath(rel);
}

function projectRelativeArtifact(report: QaReport, key: unknown): string | undefined {
  const clean = cleanStoreKey(key);
  if (!clean) return undefined;
  const root = cleanRelativeDir(report.artifactRoot, ".");
  return root === "." ? clean : `${root}/${clean}`;
}

/** Ready-to-copy plain-text prompt attached to every failed run in the HTML report. */
export function buildCopyForAiPrompt(run: ReportRun, report: QaReport): string {
  const factors = [
    run.reducedMotion ? `reducedMotion=${run.reducedMotion}` : "",
    run.network ? `network=${run.network}` : "",
    run.cpuThrottle !== undefined ? `cpuThrottle=${run.cpuThrottle}` : "",
    run.locale ? `locale=${run.locale}` : "",
    run.timezone ? `timezone=${run.timezone}` : "",
  ]
    .filter(Boolean)
    .join(", ");
  const lines = [
    "Исправь падение теста qa-runner.",
    "",
    `Тест: ${run.label}`,
    `Flow: ${run.flowId}`,
    `Устройство: ${run.device}`,
    `Ориентация: ${run.orientation}`,
    `Тема: ${run.colorScheme}`,
    `Состояние данных: ${run.dataState}`,
  ];
  if (factors) lines.push(`Параметры: ${factors}`);
  lines.push(`Ошибка: ${run.error ?? run.reason ?? "не указана"}`);
  lines.push(`Отчёт: ${projectRelativeArtifact(report, "latest/report.json") ?? "latest/report.json"}`);
  lines.push(`Видео: ${projectRelativeArtifact(report, run.artifacts.video) ?? "нет"}`);
  lines.push(`Скриншот: ${projectRelativeArtifact(report, run.artifacts.failureScreenshot) ?? "нет"}`);
  lines.push(`Trace: ${projectRelativeArtifact(report, run.artifacts.trace) ?? "нет"}`);
  lines.push(`Команда проверки: qa run --flow ${run.flowId} --devices ${run.device} --orientation ${run.orientation}`);
  return lines.join("\n");
}

function renderHowToRead(report: QaReport): string {
  const statuses: Array<[string, string]> = [
    ["passed", "все шаги и проверки прошли"],
    ["failed", "есть падение шага, проверки или диагностики; смотрите видео, failure.png, логи и trace.zip"],
    ["warn", "шаги прошли, но есть некритичные предупреждения (например, слишком маленький touch-target)"],
    ["skipped", "комбинация не запускалась (например, cpuThrottle=4 в WebKit без CDP)"],
    ["not_configured", "состояние данных не описано в test-plan.json: нет подходящих mockRoutes или setStorage"],
  ];
  const statusItems = statuses
    .map(([status, meaning]) => `<li>${badge(status)} — ${escapeHtml(meaning)}</li>`)
    .join("");
  const commands: Array<[string, string]> = [
    ["qa run --preset fast", "быстрый прогон основных сценариев"],
    ["qa report", "открыть свежий report.html в браузере"],
    ["qa prompt fix --copy", "скопировать готовый промт для ИИ по падениям"],
  ];
  const commandItems = commands
    .map(([command, meaning]) => `<li><code>${escapeHtml(command)}</code> — ${escapeHtml(meaning)}</li>`)
    .join("");
  return `
  <details class="card help-card" id="how-to-read">
    <summary>Как читать отчет</summary>
    <div class="help-body">
      <h3>Легенда статусов</h3>
      <ul class="legend-list">${statusItems}</ul>
      <h3>Что такое blockedExternal</h3>
      <p>blockedExternal — это внешние запросы, которые перехватил и заблокировал network-guard, чтобы прогон не обращался к реальным внешним сервисам и базам данных. Если приложению действительно нужен внешний хост, добавьте его в allowHosts осознанно или опишите ответ через mockRoutes в test-plan.json.</p>
      <h3>Ограничения WebKit</h3>
      <p>${escapeHtml(WEBKIT_LIMITATION_RU)}</p>
      <p class="small muted">WebKit в Playwright — эмуляция, а не реальный iOS Safari; критичные сценарии проверяйте на реальных устройствах.</p>
      ${
        report.engineLimitations.length > 0
          ? `<p class="small muted">Ограничения этого прогона: ${escapeHtml(report.engineLimitations.join(" "))}</p>`
          : ""
      }
      <h3>3 главные команды</h3>
      <ol class="command-list">${commandItems}</ol>
    </div>
  </details>`;
}

function baselineHref(reportDir: string, key: unknown, artifactRoot: string): string {
  const clean = cleanStoreKey(key);
  if (!clean) return "";
  const root = cleanRelativeDir(artifactRoot, ".");
  const dir = cleanRelativeDir(reportDir, REPORT_LATEST_DIR);
  const baseDir = root === "." ? dir : posix.join(root, dir);
  const rel = posix.relative(baseDir, clean);
  if (!rel || rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) return "";
  return encodeRelativePath(rel);
}

function numberText(value: unknown, fallback = 0, digits = 2): string {
  const num = typeof value === "number" && Number.isFinite(value) ? value : fallback;
  const rounded = Math.round(num * 10 ** digits) / 10 ** digits;
  return String(rounded);
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0 мс";
  if (ms < 1000) return `${Math.round(ms)} мс`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)} с`;
  return `${Math.floor(seconds / 60)} мин ${Math.round(seconds % 60)} с`;
}

function badge(status: string): string {
  const known = (REPORT_RUN_STATUSES as readonly string[]).includes(status) ? status : "unknown";
  return `<span class="badge badge-${escapeHtml(known)}">${escapeHtml(status)}</span>`;
}

function renderList(items: readonly string[], emptyText: string, className = "plain-list"): string {
  if (items.length === 0) return `<p class="muted">${escapeHtml(emptyText)}</p>`;
  return `<ul class="${className}">${items.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>`;
}

function renderSummary(report: QaReport): string {
  const summary = report.summary;
  const cards: Array<[string, number | string, string]> = [
    ["Всего", summary.total, "total"],
    ["passed", summary.passed, "passed"],
    ["failed", summary.failed, "failed"],
    ["warn", summary.warn, "warn"],
    ["skipped", summary.skipped, "skipped"],
    ["not_configured", summary.notConfigured, "not_configured"],
  ];
  return `
  <section class="card" id="summary">
    <h2>Сводка</h2>
    <p class="meta-line">
      <span>projectId: <strong>${escapeHtml(report.projectId)}</strong></span>
      <span>runId: <strong>${escapeHtml(report.runId)}</strong></span>
      <span>startedAt: ${escapeHtml(report.startedAt)}</span>
      <span>Длительность: ${escapeHtml(formatDuration(report.durationMs))}</span>
      <span>Target: ${escapeHtml(report.target.type)} — ${escapeHtml(report.target.baseUrl)}</span>
      <span>exitCode: ${escapeHtml(summary.exitCode)}</span>
    </p>
    <div class="stat-grid">
      ${cards
        .map(
          ([label, value, cls]) =>
            `<div class="stat stat-${escapeHtml(cls)}"><div class="stat-value">${escapeHtml(value)}</div><div class="stat-label">${escapeHtml(label)}</div></div>`,
        )
        .join("")}
    </div>
  </section>`;
}

function renderLimitations(report: QaReport): string {
  const limitations = report.engineLimitations.length > 0 ? report.engineLimitations : [WEBKIT_LIMITATION_RU];
  return `
  <section class="card warning-card" id="limitations">
    <h2>Ограничения движков</h2>
    <p>Результаты эмуляции не заменяют проверку на реальных устройствах.</p>
    ${renderList(limitations, "Ограничения не указаны.")}
  </section>`;
}

function renderUsageAndModules(report: QaReport): string {
  const usage = report.usage;
  const modules =
    report.modules.length > 0
      ? report.modules
      : report.modulesUsed.map((id) => ({ id, name: id, kind: "module", enabled: true, defaultEnabled: true, reason: undefined }));
  const rows = modules
    .map(
      (module) => `
        <tr>
          <td><code>${escapeHtml(module.id)}</code></td>
          <td>${escapeHtml(module.name)}</td>
          <td>${escapeHtml(module.kind)}</td>
          <td>${module.enabled ? '<span class="badge badge-passed">active</span>' : '<span class="badge badge-skipped">disabled</span>'}</td>
          <td>${module.enabled ? "" : escapeHtml(module.reason ?? "")}</td>
        </tr>`,
    )
    .join("");
  return `
  <section class="card" id="usage-modules">
    <h2>Usage и модули</h2>
    <div class="two-col">
      <div>
        <h3>Usage</h3>
        <table class="data-table compact">
          <tbody>
            <tr><th>combinationsRun</th><td>${escapeHtml(usage.combinationsRun)}</td></tr>
            <tr><th>actionsExecuted</th><td>${escapeHtml(usage.actionsExecuted)}</td></tr>
            <tr><th>videoBytes</th><td>${escapeHtml(usage.videoBytes)} (${escapeHtml(formatBytes(usage.videoBytes))})</td></tr>
            <tr><th>screenshotsCount</th><td>${escapeHtml(usage.screenshotsCount)}</td></tr>
          </tbody>
        </table>
        <p class="muted">Активные модули: ${escapeHtml(report.modulesUsed.join(", ") || "нет")}</p>
      </div>
      <div>
        <h3>Модули (активные / отключённые)</h3>
        <table class="data-table compact">
          <thead><tr><th>id</th><th>Название</th><th>Тип</th><th>Статус</th><th>Причина</th></tr></thead>
          <tbody>${rows || '<tr><td colspan="5" class="muted">Нет данных о модулях</td></tr>'}</tbody>
        </table>
      </div>
    </div>
  </section>`;
}

function uniqueValues(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => typeof value === "string" && value.length > 0))].sort((a, b) => a.localeCompare(b));
}

function renderFilterSelect(label: string, key: string, values: readonly string[]): string {
  const options = values.map((value) => `<option value="${escapeHtml(value)}">${escapeHtml(value)}</option>`).join("");
  return `<label class="filter-field">${escapeHtml(label)} <select data-matrix-filter="${escapeHtml(key)}"><option value="all">все</option>${options}</select></label>`;
}

function renderMatrix(report: QaReport): string {
  const rows = report.matrix;
  const devices = uniqueValues(rows.map((row) => row.device));
  const orientations = uniqueValues(rows.map((row) => row.orientation));
  const themes = uniqueValues(rows.map((row) => row.colorScheme));
  const states = uniqueValues(rows.map((row) => row.dataState));
  const statuses: readonly string[] = [...REPORT_RUN_STATUSES];

  const body = rows
    .map((row) => {
      const extras = [
        row.reducedMotion ? `reducedMotion=${row.reducedMotion}` : "",
        row.network ? `network=${row.network}` : "",
        row.cpuThrottle !== undefined ? `cpu=${row.cpuThrottle}` : "",
        row.locale ? `locale=${row.locale}` : "",
        row.timezone ? `tz=${row.timezone}` : "",
      ]
        .filter(Boolean)
        .join("; ");
      return `
      <tr data-matrix-row
          data-device="${escapeHtml(row.device)}"
          data-orientation="${escapeHtml(row.orientation)}"
          data-theme="${escapeHtml(row.colorScheme)}"
          data-state="${escapeHtml(row.dataState)}"
          data-status="${escapeHtml(row.status)}">
        <td><code>${escapeHtml(row.id)}</code></td>
        <td>${escapeHtml(row.flowId)}</td>
        <td>${escapeHtml(row.device)}</td>
        <td>${escapeHtml(row.orientation)}</td>
        <td>${escapeHtml(row.colorScheme)}</td>
        <td>${escapeHtml(row.dataState)}</td>
        <td class="small">${escapeHtml(extras)}</td>
        <td>${badge(row.status)}</td>
        <td class="small">${escapeHtml(row.error ?? row.reason ?? "")}</td>
      </tr>`;
    })
    .join("");

  return `
  <section class="card" id="matrix">
    <h2>Матрица комбинаций${report.matrixStrategy ? ` <span class="muted">(${escapeHtml(report.matrixStrategy)})</span>` : ""}</h2>
    <div class="filters" role="group" aria-label="Фильтры матрицы">
      ${renderFilterSelect("Устройство", "device", devices)}
      ${renderFilterSelect("Ориентация", "orientation", orientations)}
      ${renderFilterSelect("Тема", "theme", themes)}
      ${renderFilterSelect("Состояние данных", "state", states)}
      ${renderFilterSelect("Статус", "status", statuses)}
      <button type="button" id="matrix-filter-reset" class="filter-reset">Сбросить</button>
      <span class="muted">Показано: <strong id="matrix-visible-count">${rows.length}</strong> из ${rows.length}</span>
    </div>
    <div class="table-wrap">
      <table class="data-table" id="matrix-table">
        <thead>
          <tr>
            <th>ID / label</th><th>Flow</th><th>Устройство</th><th>Ориентация</th><th>Тема</th>
            <th>Данные</th><th>Параметры</th><th>Статус</th><th>Ошибка / причина</th>
          </tr>
        </thead>
        <tbody>
          ${body || '<tr><td colspan="9" class="muted">Нет комбинаций</td></tr>'}
        </tbody>
      </table>
    </div>
  </section>`;
}

function renderExplorer(report: QaReport, reportDir: string): string {
  const map: ExplorerMap = report.explorerMap;
  if (!map.enabled) {
    return `
    <section class="card" id="explorer">
      <h2>Карта автообхода</h2>
      <p class="muted">module-explorer не запускался. Включите флаг <code>--explore</code> (или модуль module-explorer).</p>
    </section>`;
  }
  const stats = map.stats;
  const limits = map.limits;
  const artifactLink = map.artifact ? artifactHref(reportDir, map.artifact, report.artifactRoot) : "";
  const screens = map.screens
    .map((screen) => {
      const elements = screen.elements
        .map(
          (element) => `
          <tr>
            <td>${escapeHtml(element.kind)}</td>
            <td>${escapeHtml(element.label)}</td>
            <td>${escapeHtml(element.role)}</td>
            <td><code>${escapeHtml(element.testId)}</code></td>
            <td class="small">${escapeHtml(element.href)}</td>
            <td>${element.disabled ? "disabled" : ""}${element.external ? " external" : ""}</td>
          </tr>`,
        )
        .join("");
      return `
      <article class="sub-card">
        <h3><span class="badge badge-skipped">${escapeHtml(screen.id)}</span> ${escapeHtml(screen.title || screen.url || "Экран без названия")}</h3>
        <p class="small">URL: ${escapeHtml(screen.url)} · depth: ${escapeHtml(screen.depth)}
          ${screen.dialogs.length > 0 ? ` · dialogs: ${escapeHtml(screen.dialogs.join(", "))}` : ""}
          ${screen.activeTabs.length > 0 ? ` · tabs: ${escapeHtml(screen.activeTabs.join(", "))}` : ""}
          ${screen.headings.length > 0 ? ` · headings: ${escapeHtml(screen.headings.join(" | "))}` : ""}
        </p>
        <div class="table-wrap">
          <table class="data-table compact">
            <thead><tr><th>kind</th><th>Кнопка / элемент</th><th>role</th><th>testId</th><th>href</th><th>Флаги</th></tr></thead>
            <tbody>${elements || '<tr><td colspan="6" class="muted">Интерактивных элементов не найдено</td></tr>'}</tbody>
          </table>
        </div>
      </article>`;
    })
    .join("");
  const transitions = map.transitions
    .map(
      (transition) => `
      <tr>
        <td>${escapeHtml(transition.id)}</td>
        <td>${escapeHtml(transition.from)} → ${escapeHtml(transition.to)}</td>
        <td>${escapeHtml(transition.kind)}</td>
        <td>${escapeHtml(transition.label)}</td>
        <td class="small">${escapeHtml(transition.actionKey)}</td>
        <td class="small">${escapeHtml(transition.href)}</td>
        <td>${transition.newState ? "new" : "existing"}</td>
      </tr>`,
    )
    .join("");
  const skipped = map.skipped
    .map(
      (skip) => `
      <tr>
        <td>${escapeHtml(skip.stateId)}</td>
        <td class="small">${escapeHtml(skip.url)}</td>
        <td>${escapeHtml(skip.kind)}</td>
        <td>${escapeHtml(skip.label)}</td>
        <td class="small">${escapeHtml(skip.actionKey)}</td>
        <td>${badge(skip.reason)}</td>
        <td class="small">${escapeHtml(skip.detail ?? "")}</td>
      </tr>`,
    )
    .join("");
  return `
  <section class="card" id="explorer">
    <h2>Карта автообхода</h2>
    <p class="meta-line">
      <span>startUrl: ${escapeHtml(map.startUrl ?? "")}</span>
      ${stats ? `<span>screens: ${escapeHtml(stats.screens)}</span><span>transitions: ${escapeHtml(stats.transitions)}</span><span>actions: ${escapeHtml(stats.actions)}</span><span>skipped: ${escapeHtml(stats.skipped)}</span><span>duration: ${escapeHtml(formatDuration(stats.durationMs))}</span>` : ""}
      ${limits ? `<span>limits: depth=${escapeHtml(limits.maxDepth)}, actions=${escapeHtml(limits.maxActions)}, time=${escapeHtml(limits.maxTimeMs)}ms</span>` : ""}
      ${artifactLink ? `<span><a href="${escapeHtml(artifactLink)}">explorer.json</a></span>` : ""}
    </p>
    ${map.error ? `<div class="alert">Ошибка обхода: ${escapeHtml(map.error)}</div>` : ""}
    ${stats && (stats.truncated.depth || stats.truncated.actions || stats.truncated.time) ? `<p class="alert">Обход усечён по лимитам: depth=${stats.truncated.depth ? "да" : "нет"}, actions=${stats.truncated.actions ? "да" : "нет"}, time=${stats.truncated.time ? "да" : "нет"}</p>` : ""}
    <h3>Экраны (${map.screens.length})</h3>
    ${screens || '<p class="muted">Экраны не найдены</p>'}
    <h3>Переходы (${map.transitions.length})</h3>
    <div class="table-wrap">
      <table class="data-table compact">
        <thead><tr><th>ID</th><th>from → to</th><th>kind</th><th>label</th><th>actionKey</th><th>href</th><th>state</th></tr></thead>
        <tbody>${transitions || '<tr><td colspan="7" class="muted">Переходов нет</td></tr>'}</tbody>
      </table>
    </div>
    <h3>Пропущенные элементы (${map.skipped.length})</h3>
    <div class="table-wrap">
      <table class="data-table compact">
        <thead><tr><th>Экран</th><th>URL</th><th>kind</th><th>label</th><th>actionKey</th><th>Причина</th><th>Детали</th></tr></thead>
        <tbody>${skipped || '<tr><td colspan="7" class="muted">Пропусков нет</td></tr>'}</tbody>
      </table>
    </div>
  </section>`;
}

function renderMotionChart(motion: ReportMotionData): string {
  if (motion.frameDeltas.length === 0) return '<p class="muted">frameDeltas отсутствуют.</p>';
  const width = 720;
  const height = 200;
  const padLeft = 52;
  const padRight = 16;
  const padTop = 16;
  const padBottom = 30;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;
  const threshold = motion.thresholdMs > 0 ? motion.thresholdMs : 200;
  const maxDelta = Math.max(...motion.frameDeltas);
  const yMax = Math.max(maxDelta, threshold * 1.2, 10);
  const xAt = (index: number): number =>
    motion.frameDeltas.length <= 1 ? padLeft + plotW / 2 : padLeft + (index / (motion.frameDeltas.length - 1)) * plotW;
  const yAt = (value: number): number => padTop + plotH - (Math.min(value, yMax) / yMax) * plotH;
  const points = motion.frameDeltas.map((delta, index) => `${xAt(index).toFixed(2)},${yAt(delta).toFixed(2)}`).join(" ");
  const thresholdY = yAt(threshold).toFixed(2);
  const gridLines = [0, 0.5, 1]
    .map((ratio) => {
      const y = (padTop + plotH - ratio * plotH).toFixed(2);
      return `<line x1="${padLeft}" y1="${y}" x2="${width - padRight}" y2="${y}" class="chart-grid"/><text x="${padLeft - 8}" y="${Number(y) + 4}" text-anchor="end" class="chart-label">${escapeHtml(numberText(yMax * ratio, 0, 1))}</text>`;
    })
    .join("");
  const circles =
    motion.frameDeltas.length <= 120
      ? motion.frameDeltas
          .map((delta, index) => `<circle cx="${xAt(index).toFixed(2)}" cy="${yAt(delta).toFixed(2)}" r="2.5" class="chart-point"/>`)
          .join("")
      : "";
  return `
  <svg viewBox="0 0 ${width} ${height}" width="100%" role="img" aria-label="График frameDeltas в миллисекундах" class="motion-chart" preserveAspectRatio="xMidYMid meet">
    <rect x="0" y="0" width="${width}" height="${height}" class="chart-bg"/>
    ${gridLines}
    <line x1="${padLeft}" y1="${padTop}" x2="${padLeft}" y2="${padTop + plotH}" class="chart-axis"/>
    <line x1="${padLeft}" y1="${padTop + plotH}" x2="${width - padRight}" y2="${padTop + plotH}" class="chart-axis"/>
    <line x1="${padLeft}" y1="${thresholdY}" x2="${width - padRight}" y2="${thresholdY}" class="chart-threshold"/>
    <text x="${width - padRight}" y="${Math.max(padTop + 10, Number(thresholdY) - 5)}" text-anchor="end" class="chart-threshold-label">порог ${escapeHtml(numberText(threshold, 200, 1))} мс</text>
    <polyline fill="none" points="${points}" class="chart-line"/>
    ${circles}
    <text x="${padLeft}" y="${height - 8}" class="chart-label">0</text>
    <text x="${width - padRight}" y="${height - 8}" text-anchor="end" class="chart-label">${escapeHtml(motion.frameDeltas.length)} кадров</text>
  </svg>`;
}

function renderMotionSampleRow(name: string, sample: ReportMotionData["start"]): string {
  if (!sample) return `<tr><th>${escapeHtml(name)}</th><td colspan="4" class="muted">нет данных</td></tr>`;
  return `<tr>
    <th>${escapeHtml(name)}</th>
    <td>${escapeHtml(numberText(sample.t))}</td>
    <td><code>${escapeHtml(sample.value)}</code></td>
    <td class="small">x=${escapeHtml(numberText(sample.x))}, y=${escapeHtml(numberText(sample.y))}, ${escapeHtml(numberText(sample.width))}×${escapeHtml(numberText(sample.height))}</td>
    <td class="small">left=${escapeHtml(numberText(sample.left))}, right=${escapeHtml(numberText(sample.right))}</td>
  </tr>`;
}

function renderMotionBlock(motion: ReportMotionData, report: QaReport, reportDir: string): string {
  const midframeHref = motion.midframeArtifact
    ? artifactHref(reportDir, motion.midframeArtifact, report.artifactRoot)
    : "";
  return `
  <div class="sub-card motion-block">
    <h3>checkMotion — шаг ${escapeHtml(motion.stepIndex + 1)} ${motion.passed ? '<span class="badge badge-passed">passed</span>' : '<span class="badge badge-failed">failed</span>'}</h3>
    ${motion.message ? `<p class="small">${escapeHtml(motion.message)}</p>` : ""}
    ${renderMotionChart(motion)}
    <p class="small">
      p95FrameMs: <strong>${motion.p95FrameMs !== undefined ? escapeHtml(numberText(motion.p95FrameMs)) : "—"}</strong> ·
      maxFrameMs: <strong>${motion.maxFrameMs !== undefined ? escapeHtml(numberText(motion.maxFrameMs)) : "—"}</strong> ·
      порог: <strong>${escapeHtml(numberText(motion.thresholdMs, 200, 1))} мс</strong> ·
      horizontalDriftPx: <strong>${escapeHtml(numberText(motion.horizontalDriftPx))}</strong>
      (maxHorizontalDriftPx: ${escapeHtml(numberText(motion.maxHorizontalDriftPx))}) ·
      trigger: ${escapeHtml(motion.trigger ?? "—")} · property: ${escapeHtml(motion.property ?? "—")}
    </p>
    <div class="table-wrap">
      <table class="data-table compact">
        <thead><tr><th>Сэмпл</th><th>t, мс</th><th>value</th><th>rect</th><th>left / right</th></tr></thead>
        <tbody>
          ${renderMotionSampleRow("start", motion.start)}
          ${renderMotionSampleRow("mid", motion.mid)}
          ${renderMotionSampleRow("end", motion.end)}
        </tbody>
      </table>
    </div>
    ${
      midframeHref
        ? `<figure class="media"><img src="${escapeHtml(midframeHref)}" alt="Midframe скриншот шага ${escapeHtml(motion.stepIndex + 1)}" loading="lazy"><figcaption>midframe: ${escapeHtml(motion.midframeArtifact ?? "")}</figcaption></figure>`
        : '<p class="muted">midframe-скриншот не снят.</p>'
    }
  </div>`;
}

function renderVisualDiffBlock(diff: ReportVisualDiff, report: QaReport, reportDir: string): string {
  const baselineUrl = baselineHref(reportDir, diff.baseline, report.artifactRoot);
  const actualUrl = artifactHref(reportDir, diff.screenshot, report.artifactRoot);
  const diffUrl = diff.diff ? artifactHref(reportDir, diff.diff, report.artifactRoot) : "";
  const panel = (view: string, url: string, label: string, hidden: boolean, fallbackText: string, alt: string): string => {
    const content = url
      ? `<img src="${escapeHtml(url)}" alt="${escapeHtml(alt)}" loading="lazy"><div class="small muted">${escapeHtml(label)}</div>`
      : `<p class="muted">${escapeHtml(fallbackText)}</p>`;
    return `<div class="diff-panel" data-diff-panel="${escapeHtml(view)}"${hidden ? " hidden" : ""}>${content}</div>`;
  };
  const metrics = [
    `status=${diff.status}`,
    diff.diffRatio !== undefined ? `diffRatio=${(diff.diffRatio * 100).toFixed(3)}%` : "",
    diff.changedPixels !== undefined && diff.totalPixels !== undefined ? `pixels=${diff.changedPixels}/${diff.totalPixels}` : "",
    diff.maxDiffRatio !== undefined ? `maxDiffRatio=${(diff.maxDiffRatio * 100).toFixed(3)}%` : "",
    diff.dimensionsMatch !== undefined ? `dimensionsMatch=${String(diff.dimensionsMatch)}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  return `
  <div class="sub-card diff-widget">
    <h3>Visual diff: ${escapeHtml(diff.name)} — шаг ${escapeHtml(diff.stepIndex + 1)}</h3>
    <p class="small">${escapeHtml(metrics)}</p>
    ${diff.message ? `<p class="small">${escapeHtml(diff.message)}</p>` : ""}
    <div class="diff-toolbar" role="group" aria-label="Вид сравнения ${escapeHtml(diff.name)}">
      <button type="button" class="diff-tab active" data-diff-view="baseline" aria-pressed="true">Эталон</button>
      <button type="button" class="diff-tab" data-diff-view="actual" aria-pressed="false">Новый</button>
      <button type="button" class="diff-tab" data-diff-view="diff" aria-pressed="false">Diff</button>
    </div>
    <div class="diff-panels">
      ${panel("baseline", baselineUrl, diff.baseline, false, "Эталон недоступен", `Эталон ${diff.name}`)}
      ${panel("actual", actualUrl, diff.screenshot, true, "Новый скриншот недоступен", `Новый скриншот ${diff.name}`)}
      ${panel("diff", diffUrl, diff.diff ?? "diff.png", true, "Diff-изображение не создано (отличий в пределах порога или нет файла)", `Diff ${diff.name}`)}
    </div>
  </div>`;
}

function renderSteps(steps: readonly ReportStep[], report: QaReport, reportDir: string): string {
  if (steps.length === 0) return '<p class="muted">Шаги не выполнялись.</p>';
  const rows = steps
    .map((step) => {
      const href = step.artifact ? artifactHref(reportDir, step.artifact, report.artifactRoot) : "";
      const artifact = step.artifact
        ? href
          ? `<a href="${escapeHtml(href)}">${escapeHtml(step.artifact)}</a>`
          : escapeHtml(step.artifact)
        : "";
      return `<tr>
        <td>${escapeHtml(step.index + 1)}</td>
        <td><code>${escapeHtml(step.action)}</code></td>
        <td>${badge(step.status)}</td>
        <td>${escapeHtml(numberText(step.durationMs, 0, 0))} мс</td>
        <td class="small pre-wrap">${escapeHtml(step.message ?? "")}</td>
        <td class="small">${artifact}</td>
      </tr>`;
    })
    .join("");
  return `
  <div class="table-wrap">
    <table class="data-table compact">
      <thead><tr><th>#</th><th>action</th><th>status</th><th>duration</th><th>message</th><th>artifact</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </div>`;
}

function renderFailureDetails(run: ReportRun, index: number, report: QaReport, reportDir: string): string {
  const artifacts = run.artifacts;
  const aiPrompt = buildCopyForAiPrompt(run, report);
  const failureHref = artifacts.failureScreenshot
    ? artifactHref(reportDir, artifacts.failureScreenshot, report.artifactRoot)
    : "";
  const traceHref = artifacts.trace ? artifactHref(reportDir, artifacts.trace, report.artifactRoot) : "";
  const failureJsonHref = artifacts.failureJson
    ? artifactHref(reportDir, artifacts.failureJson, report.artifactRoot)
    : "";
  const diagnostics = run.diagnostics;
  const consoleErrors = diagnostics?.consoleErrors ?? [];
  const pageErrors = diagnostics?.pageErrors ?? [];
  const failedRequests = diagnostics?.failedRequests ?? [];
  const brokenImages = diagnostics?.brokenImages ?? [];
  const requestRows = failedRequests
    .map(
      (request) => `<tr><td>${escapeHtml(request.method)}</td><td class="small">${escapeHtml(request.url)}</td><td class="small">${escapeHtml(request.failure ?? "")}</td></tr>`,
    )
    .join("");
  const blockedRows = run.blockedExternal
    .map(
      (item) => `<tr>
        <td>${escapeHtml(item.method)}</td>
        <td class="small">${escapeHtml(item.url)}</td>
        <td>${escapeHtml(item.host)}</td>
        <td>${escapeHtml(item.resourceType ?? "")}</td>
        <td>${escapeHtml(item.reason ?? "")}</td>
      </tr>`,
    )
    .join("");
  const traceCommand =
    artifacts.traceCommand ??
    (artifacts.trace ? `npx playwright show-trace ${report.artifactRoot === "." ? "" : `${report.artifactRoot}/`}${artifacts.trace}` : "");
  return `
  <div class="failure-box">
    <textarea id="ai-prompt-${index + 1}" class="ai-prompt-source" hidden readonly aria-hidden="true">${escapeHtml(aiPrompt)}</textarea>
    <h3>Артефакты падения</h3>
    <div class="media-grid">
      ${
        failureHref
          ? `<figure class="media"><img src="${escapeHtml(failureHref)}" alt="failure.png для ${escapeHtml(run.label)}" loading="lazy"><figcaption><a href="${escapeHtml(failureHref)}">failure.png</a> — ${escapeHtml(artifacts.failureScreenshot ?? "")}</figcaption></figure>`
          : '<p class="muted">failure.png отсутствует.</p>'
      }
    </div>
    <div class="logs-grid">
      <div class="log-box">
        <h4>Логи консоли (consoleErrors: ${consoleErrors.length})</h4>
        ${consoleErrors.length > 0 ? `<pre>${escapeHtml(consoleErrors.join("\n"))}</pre>` : '<p class="muted">Нет ошибок консоли.</p>'}
      </div>
      <div class="log-box">
        <h4>Ошибки страницы (pageErrors: ${pageErrors.length})</h4>
        ${pageErrors.length > 0 ? `<pre>${escapeHtml(pageErrors.join("\n"))}</pre>` : '<p class="muted">Нет ошибок страницы.</p>'}
      </div>
      <div class="log-box">
        <h4>Сетевые ошибки (failedRequests: ${failedRequests.length})</h4>
        ${
          failedRequests.length > 0
            ? `<table class="data-table compact"><thead><tr><th>method</th><th>url</th><th>failure</th></tr></thead><tbody>${requestRows}</tbody></table>`
            : '<p class="muted">Неудавшихся запросов нет.</p>'
        }
        ${
          brokenImages.length > 0
            ? `<h5>Битые изображения (${brokenImages.length})</h5>${renderList(brokenImages, "Нет")}`
            : ""
        }
      </div>
      <div class="log-box">
        <h4>blockedExternal (${run.blockedExternal.length})</h4>
        ${
          run.blockedExternal.length > 0
            ? `<table class="data-table compact"><thead><tr><th>method</th><th>url</th><th>host</th><th>type</th><th>reason</th></tr></thead><tbody>${blockedRows}</tbody></table>`
            : '<p class="muted">Внешние запросы не блокировались.</p>'
        }
      </div>
    </div>
    <div class="trace-box">
      <h4>Trace</h4>
      ${
        traceHref
          ? `<p class="small">Файл: <a href="${escapeHtml(traceHref)}">${escapeHtml(artifacts.trace ?? "trace.zip")}</a></p>
             <p class="small">Точная команда для просмотра:</p>
             <pre class="command">${escapeHtml(traceCommand)}</pre>`
          : '<p class="muted">trace.zip не сохранён.</p>'
      }
      ${failureJsonHref ? `<p class="small"><a href="${escapeHtml(failureJsonHref)}">failure.json</a></p>` : ""}
    </div>
  </div>`;
}

function renderRun(run: ReportRun, index: number, report: QaReport, reportDir: string): string {
  const videoHref = run.artifacts.video ? artifactHref(reportDir, run.artifacts.video, report.artifactRoot) : "";
  const factors = [
    `flow=${run.flowId}`,
    `device=${run.device}`,
    `orientation=${run.orientation}`,
    `theme=${run.colorScheme}`,
    `dataState=${run.dataState}`,
    run.reducedMotion ? `reducedMotion=${run.reducedMotion}` : "",
    run.network ? `network=${run.network}` : "",
    run.cpuThrottle !== undefined ? `cpuThrottle=${run.cpuThrottle}` : "",
    run.locale ? `locale=${run.locale}` : "",
    run.timezone ? `timezone=${run.timezone}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  return `
  <article class="card run-card run-${escapeHtml(run.status)}" id="run-${index + 1}">
    <h3 class="run-heading">
      <span><code>${escapeHtml(run.label)}</code> ${badge(run.status)}</span>
      ${
        run.status === "failed"
          ? `<button type="button" class="copy-ai-button" data-copy-ai-target="ai-prompt-${index + 1}">Скопировать для ИИ</button>`
          : ""
      }
    </h3>
    <p class="small muted">${escapeHtml(factors)}</p>
    ${run.error ? `<div class="alert">Ошибка: ${escapeHtml(run.error)}</div>` : ""}
    ${!run.error && run.reason ? `<div class="alert">Причина: ${escapeHtml(run.reason)}</div>` : ""}
    ${run.warnings.length > 0 ? `<div class="warn-box"><strong>Предупреждения:</strong>${renderList(run.warnings, "Нет")}</div>` : ""}
    ${videoHref ? `<figure class="media"><video controls preload="metadata" src="${escapeHtml(videoHref)}"></video><figcaption>Видео: ${escapeHtml(run.artifacts.video ?? "")}</figcaption></figure>` : ""}
    <h4>Шаги</h4>
    ${renderSteps(run.steps, report, reportDir)}
    ${run.motion.map((motion) => renderMotionBlock(motion, report, reportDir)).join("")}
    ${run.visualDiffs.map((diff) => renderVisualDiffBlock(diff, report, reportDir)).join("")}
    ${run.status === "failed" ? renderFailureDetails(run, index, report, reportDir) : ""}
  </article>`;
}

export interface HtmlRenderOptions {
  /** Directory of report.html relative to the artifact store root (default: latest). */
  readonly reportDir?: string;
  readonly artifactRoot?: string;
}

export function renderHtmlReport(report: QaReport, options: HtmlRenderOptions = {}): string {
  if (!report || report.schemaVersion !== REPORT_SCHEMA_VERSION) {
    throw new Error(`Unsupported report schemaVersion: ${String((report as { schemaVersion?: unknown } | undefined)?.schemaVersion)}`);
  }
  const reportDir = cleanRelativeDir(options.reportDir, REPORT_LATEST_DIR);
  const artifactRoot = cleanRelativeDir(options.artifactRoot ?? report.artifactRoot, ".");
  const css = `
    :root { color-scheme: light; --bg:#f5f7fb; --card:#ffffff; --text:#162033; --muted:#64708a; --border:#dbe2ef; --accent:#2b5bd7; --ok:#1d7a45; --bad:#b42318; --warn:#9a6700; --skip:#5b6475; --nc:#6941c6; }
    * { box-sizing: border-box; }
    body { margin:0; background:var(--bg); color:var(--text); font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif; }
    header { background:#162033; color:#fff; padding:24px 28px; }
    header h1 { margin:0 0 6px; font-size:24px; }
    header .muted { color:#b9c4da; }
    main { max-width:1360px; margin:0 auto; padding:22px; display:flex; flex-direction:column; gap:18px; }
    .card { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:18px 20px; box-shadow:0 1px 2px rgba(16,24,40,.04); }
    .sub-card { border:1px solid var(--border); border-radius:10px; padding:14px 16px; margin-top:12px; background:#fbfcff; }
    h2 { margin:0 0 12px; font-size:19px; }
    h3 { margin:14px 0 8px; font-size:16px; }
    h4 { margin:12px 0 6px; font-size:14px; }
    h5 { margin:10px 0 4px; font-size:13px; }
    .muted { color:var(--muted); }
    .small { font-size:13px; }
    .pre-wrap { white-space:pre-wrap; word-break:break-word; }
    .meta-line { display:flex; flex-wrap:wrap; gap:8px 18px; margin:8px 0 14px; color:#33405a; }
    .stat-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(120px,1fr)); gap:10px; }
    .stat { border:1px solid var(--border); border-radius:10px; padding:10px 12px; background:#fafbff; }
    .stat-value { font-size:22px; font-weight:700; }
    .stat-label { font-size:12px; color:var(--muted); }
    .stat-failed .stat-value { color:var(--bad); } .stat-passed .stat-value { color:var(--ok); }
    .stat-warn .stat-value { color:var(--warn); } .stat-skipped .stat-value { color:var(--skip); } .stat-not_configured .stat-value { color:var(--nc); }
    .warning-card { border-color:#f0c36d; background:#fffaf0; }
    .badge { display:inline-block; border-radius:999px; padding:2px 8px; font-size:12px; font-weight:600; background:#e8edf7; color:#26344f; }
    .badge-passed { background:#e3f5ea; color:var(--ok); } .badge-failed { background:#fde8e6; color:var(--bad); }
    .badge-warn { background:#fff3cd; color:var(--warn); } .badge-skipped { background:#e9edf3; color:var(--skip); }
    .badge-not_configured { background:#f0e9ff; color:var(--nc); } .badge-destructive { background:#fde8e6; color:var(--bad); }
    .badge-visited, .badge-limit, .badge-disabled { background:#eef1f6; color:#465066; } .badge-external-link { background:#e8f1ff; color:#1d4ed8; }
    .two-col { display:grid; grid-template-columns:minmax(280px,1fr) minmax(320px,1.6fr); gap:18px; }
    .table-wrap { overflow-x:auto; }
    .data-table { width:100%; border-collapse:collapse; font-size:13px; }
    .data-table th, .data-table td { text-align:left; border-bottom:1px solid var(--border); padding:7px 8px; vertical-align:top; }
    .data-table thead th { background:#f1f4fa; font-weight:600; }
    .data-table.compact th, .data-table.compact td { padding:5px 7px; }
    .filters { display:flex; flex-wrap:wrap; gap:10px 14px; align-items:end; margin-bottom:12px; }
    .filter-field { display:flex; flex-direction:column; gap:4px; font-size:12px; color:var(--muted); }
    select, button { font:inherit; padding:6px 9px; border:1px solid var(--border); border-radius:8px; background:#fff; color:var(--text); }
    button { cursor:pointer; }
    .filter-reset { background:#eef2fa; }
    .alert { background:#fdecea; border:1px solid #f3b6b0; color:#8a1c13; border-radius:8px; padding:8px 10px; margin:8px 0; white-space:pre-wrap; word-break:break-word; }
    .warn-box { background:#fff8e6; border:1px solid #f0d28a; border-radius:8px; padding:8px 10px; margin:8px 0; }
    .plain-list { margin:6px 0; padding-left:20px; }
    .motion-chart { background:#fff; border:1px solid var(--border); border-radius:8px; max-width:760px; display:block; margin:8px 0; }
    .chart-bg { fill:#fff; } .chart-grid { stroke:#e6ebf5; stroke-width:1; } .chart-axis { stroke:#9aa7bd; stroke-width:1; }
    .chart-line { stroke:#2b5bd7; stroke-width:2; } .chart-point { fill:#2b5bd7; }
    .chart-threshold { stroke:#b42318; stroke-width:1.5; stroke-dasharray:6 4; }
    .chart-label { fill:#64708a; font-size:11px; } .chart-threshold-label { fill:#b42318; font-size:11px; font-weight:600; }
    .media { margin:10px 0; } .media img, .media video { max-width:100%; height:auto; border:1px solid var(--border); border-radius:8px; background:#fff; }
    .media-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(260px,1fr)); gap:10px; }
    .diff-toolbar { display:flex; gap:6px; margin:8px 0; }
    .diff-tab.active { background:var(--accent); color:#fff; border-color:var(--accent); }
    .diff-panel img { max-width:100%; height:auto; border:1px solid var(--border); border-radius:8px; background:#fff; }
    .diff-panel[hidden] { display:none !important; }
    .failure-box { border:1px solid #f3b6b0; background:#fff7f6; border-radius:10px; padding:12px 14px; margin-top:12px; }
    .logs-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(280px,1fr)); gap:10px; }
    .log-box { background:#fff; border:1px solid var(--border); border-radius:8px; padding:8px 10px; min-width:0; }
    .log-box pre { margin:6px 0 0; max-height:260px; overflow:auto; font-size:12px; white-space:pre-wrap; word-break:break-word; }
    .trace-box { margin-top:10px; } .command { background:#162033; color:#e7edf9; padding:9px 11px; border-radius:8px; overflow-x:auto; font-size:12px; }
    .run-card { border-left:5px solid var(--border); } .run-failed { border-left-color:var(--bad); } .run-warn { border-left-color:#d9a514; }
    .run-passed { border-left-color:var(--ok); } .run-skipped, .run-not_configured { border-left-color:#9aa7bd; }
    .help-card { padding:0; }
    .help-card summary { cursor:pointer; padding:14px 20px; font-weight:700; font-size:17px; }
    .help-body { padding:0 20px 16px; }
    .help-body h3 { margin-top:12px; }
    .legend-list, .command-list { margin:6px 0; padding-left:22px; }
    .run-heading { display:flex; flex-wrap:wrap; gap:10px; align-items:center; justify-content:space-between; }
    .copy-ai-button { background:#eef2fa; border-color:#b9c6e4; font-size:13px; font-weight:600; }
    .copy-ai-button:hover { background:#e2e9f8; }
    .ai-prompt-source { position:fixed; left:-9999px; top:0; width:1px; height:1px; opacity:0; pointer-events:none; }
    footer { text-align:center; color:var(--muted); font-size:12px; padding:8px 0 24px; }
    @media (max-width:900px) { .two-col { grid-template-columns:1fr; } }
  `;
  const script = `
  (function () {
    var selects = Array.prototype.slice.call(document.querySelectorAll('select[data-matrix-filter]'));
    var rows = Array.prototype.slice.call(document.querySelectorAll('tr[data-matrix-row]'));
    var count = document.getElementById('matrix-visible-count');
    function applyFilters() {
      var active = {};
      selects.forEach(function (select) {
        if (select.value !== 'all') active[select.getAttribute('data-matrix-filter')] = select.value;
      });
      var visible = 0;
      rows.forEach(function (row) {
        var show = true;
        Object.keys(active).forEach(function (key) {
          if (row.getAttribute('data-' + key) !== active[key]) show = false;
        });
        row.hidden = !show;
        if (show) visible += 1;
      });
      if (count) count.textContent = String(visible);
    }
    selects.forEach(function (select) { select.addEventListener('change', applyFilters); });
    var reset = document.getElementById('matrix-filter-reset');
    if (reset) reset.addEventListener('click', function () {
      selects.forEach(function (select) { select.value = 'all'; });
      applyFilters();
    });
    applyFilters();
    Array.prototype.slice.call(document.querySelectorAll('.diff-widget')).forEach(function (widget) {
      var buttons = Array.prototype.slice.call(widget.querySelectorAll('button[data-diff-view]'));
      var panels = Array.prototype.slice.call(widget.querySelectorAll('[data-diff-panel]'));
      buttons.forEach(function (button) {
        button.addEventListener('click', function () {
          var view = button.getAttribute('data-diff-view');
          buttons.forEach(function (item) {
            var isActive = item === button;
            item.classList.toggle('active', isActive);
            item.setAttribute('aria-pressed', isActive ? 'true' : 'false');
          });
          panels.forEach(function (panel) {
            panel.hidden = panel.getAttribute('data-diff-panel') !== view;
          });
        });
      });
    });
    Array.prototype.slice.call(document.querySelectorAll('button[data-copy-ai-target]')).forEach(function (button) {
      var originalLabel = button.textContent || '';
      var resetTimer;
      function showResult(ok) {
        button.textContent = ok ? 'Скопировано' : 'Не удалось скопировать';
        if (resetTimer) clearTimeout(resetTimer);
        resetTimer = setTimeout(function () { button.textContent = originalLabel; }, 1800);
      }
      function fallbackCopy(source, text) {
        var wasHidden = source.hidden;
        try {
          source.hidden = false;
          source.focus();
          source.select();
          source.setSelectionRange(0, text.length);
          var ok = document.execCommand('copy');
          source.hidden = wasHidden;
          source.blur();
          showResult(!!ok);
        } catch (error) {
          source.hidden = wasHidden;
          showResult(false);
        }
      }
      button.addEventListener('click', function () {
        var targetId = button.getAttribute('data-copy-ai-target');
        var source = targetId ? document.getElementById(targetId) : null;
        if (!source) { showResult(false); return; }
        var text = source.value || source.textContent || '';
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          navigator.clipboard.writeText(text).then(function () { showResult(true); }, function () { fallbackCopy(source, text); });
        } else {
          fallbackCopy(source, text);
        }
      });
    });
  })();
  `;

  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>QA Report — ${escapeHtml(report.runId)}</title>
<style>${css}</style>
</head>
<body>
<header>
  <h1>QA отчёт · ${escapeHtml(report.projectId)}</h1>
  <div class="muted">runId: ${escapeHtml(report.runId)} · schemaVersion: ${escapeHtml(report.schemaVersion)} · ${escapeHtml(report.startedAt)}</div>
</header>
<main>
  ${renderHowToRead(report)}
  ${renderSummary(report)}
  ${renderLimitations(report)}
  ${renderUsageAndModules(report)}
  ${renderMatrix(report)}
  ${renderExplorer(report, reportDir)}
  <section class="card" id="runs">
    <h2>Прогоны (${report.runs.length})</h2>
    ${report.runs.length > 0 ? report.runs.map((run, index) => renderRun(run, index, report, reportDir)).join("") : '<p class="muted">Прогонов нет.</p>'}
  </section>
</main>
<footer>qa-runner · report schemaVersion ${escapeHtml(report.schemaVersion)} · статический самодостаточный HTML без внешних CDN и скриптов</footer>
<script>${script}</script>
</body>
</html>
`;
}

export async function writeHtmlReport(
  store: ArtifactStore,
  report: QaReport,
  options: HtmlRenderOptions = {},
): Promise<{ runHtml: string; latestHtml: string; runKey: string; latestKey: string }> {
  const artifactRoot = options.artifactRoot ?? report.artifactRoot;
  const runKey = await store.save(
    store.getRelativeKey(report.runId, "report.html"),
    renderHtmlReport(report, { reportDir: report.runId, artifactRoot }),
  );
  const latestKey = await store.save(
    REPORT_HTML_PATH,
    renderHtmlReport(report, { reportDir: REPORT_LATEST_DIR, artifactRoot }),
  );
  return { runHtml: runKey, latestHtml: latestKey, runKey, latestKey };
}

async function onReport(context: QaHookContext): Promise<void> {
  const report = context.meta.report as QaReport | undefined;
  const store = context.meta.artifacts as ArtifactStore | undefined;
  if (!report || !store) return;
  await writeHtmlReport(store, report);
}

export const htmlReporterPlugin: QaPlugin = {
  id: REPORTER_HTML_ID,
  name: "Static self-contained HTML report (filters, motion SVG, visual diff, failure artifacts)",
  version: "0.1.0",
  kind: "reporter",
  defaultEnabled: true,
  hooks: { onReport },
};
