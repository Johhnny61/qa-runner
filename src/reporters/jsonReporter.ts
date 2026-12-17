import type { ArtifactStore } from "../core/artifactStore.js";
import type { QaHookContext, QaPlugin } from "../core/pluginRegistry.js";
import {
  REPORT_HTML_PATH,
  REPORT_INDEX_PATH,
  REPORT_JSON_PATH,
  REPORT_SCHEMA_VERSION,
  type QaReport,
  type ReportIndex,
  type ReportIndexEntry,
} from "./reportTypes.js";

export const REPORTER_JSON_ID = "reporter-json";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function buildIndexEntry(report: QaReport): ReportIndexEntry {
  return {
    runId: report.runId,
    projectId: report.projectId,
    startedAt: report.startedAt,
    durationMs: report.durationMs,
    status: report.summary.failed > 0 ? "failed" : "passed",
    summary: report.summary,
    reportJson: `${report.runId}/report.json`,
    reportHtml: `${report.runId}/report.html`,
    latestReportJson: REPORT_JSON_PATH,
    latestReportHtml: REPORT_HTML_PATH,
  };
}

async function readIndex(store: ArtifactStore): Promise<ReportIndex | undefined> {
  if (typeof store.read !== "function") return undefined;
  try {
    const bytes = await store.read(REPORT_INDEX_PATH);
    if (!bytes) return undefined;
    const parsed: unknown = JSON.parse(Buffer.from(bytes).toString("utf8"));
    if (!isRecord(parsed) || parsed.schemaVersion !== REPORT_SCHEMA_VERSION || !Array.isArray(parsed.runs)) return undefined;
    return parsed as unknown as ReportIndex;
  } catch {
    return undefined;
  }
}

export async function upsertReportIndex(store: ArtifactStore, report: QaReport): Promise<{ index: ReportIndex; key: string }> {
  const existing = await readIndex(store);
  const entry = buildIndexEntry(report);
  const previous = existing?.runs ?? [];
  const runs = [...previous.filter((item) => isRecord(item) && item.runId !== report.runId), entry].slice(-100);
  const index: ReportIndex = {
    schemaVersion: REPORT_SCHEMA_VERSION,
    updatedAt: new Date().toISOString(),
    runs,
  };
  const key = await store.save(REPORT_INDEX_PATH, `${JSON.stringify(index, null, 2)}\n`);
  return { index, key };
}

export async function writeJsonReport(
  store: ArtifactStore,
  report: QaReport,
): Promise<{ runReport: string; latestReport: string; index: string }> {
  const json = `${JSON.stringify(report, null, 2)}\n`;
  const runReport = await store.save(store.getRelativeKey(report.runId, "report.json"), json);
  const latestReport = await store.save(REPORT_JSON_PATH, json);
  const { key: index } = await upsertReportIndex(store, report);
  return { runReport, latestReport, index };
}

async function onReport(context: QaHookContext): Promise<void> {
  const report = context.meta.report as QaReport | undefined;
  const store = context.meta.artifacts as ArtifactStore | undefined;
  if (!report || !store) return;
  await writeJsonReport(store, report);
}

export const jsonReporterPlugin: QaPlugin = {
  id: REPORTER_JSON_ID,
  name: "JSON report (machine/AI readable report.json + index)",
  version: "0.1.0",
  kind: "reporter",
  defaultEnabled: true,
  hooks: { onReport },
};
