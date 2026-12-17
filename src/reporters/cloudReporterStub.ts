import { createLocalEntitlementGate, type EntitlementGate } from "../core/entitlement.js";
import type { QaHookContext, QaPlugin } from "../core/pluginRegistry.js";
import { REPORT_SCHEMA_VERSION, type QaReport } from "./reportTypes.js";

export const REPORTER_CLOUD_ID = "reporter-cloud";
export const CLOUD_ENDPOINT_ENV = "QA_CLOUD_ENDPOINT";

export interface CloudPayload {
  readonly schemaVersion: 1;
  readonly kind: "qa-cloud-upload-request";
  readonly preparedAt: string;
  readonly runId: string;
  readonly projectId: string;
  readonly entitlement: {
    readonly tier: string;
    readonly cloudUpload: boolean;
  };
  readonly endpointConfigured: boolean;
  readonly report: QaReport;
}

export interface CloudPayloadPreparation {
  readonly payload: CloudPayload;
  readonly cloudUploadAllowed: boolean;
  readonly endpointConfigured: boolean;
  readonly message: string;
}

export interface CloudPayloadOptions {
  readonly endpoint?: string;
  readonly gate?: EntitlementGate;
  readonly now?: Date;
}

/** Prepares a future cloud upload payload locally. Never performs network requests. */
export function prepareCloudPayload(report: QaReport, options: CloudPayloadOptions = {}): CloudPayloadPreparation {
  const gate = options.gate ?? createLocalEntitlementGate();
  const cloudUploadAllowed = gate.limits.cloudUpload === true && gate.allows("cloudUpload");
  const rawEndpoint = (options.endpoint ?? process.env[CLOUD_ENDPOINT_ENV] ?? "").trim();
  const endpointConfigured = rawEndpoint.length > 0;
  const payload: CloudPayload = {
    schemaVersion: REPORT_SCHEMA_VERSION,
    kind: "qa-cloud-upload-request",
    preparedAt: (options.now ?? new Date()).toISOString(),
    runId: report.runId,
    projectId: report.projectId,
    entitlement: { tier: gate.tier, cloudUpload: cloudUploadAllowed },
    endpointConfigured,
    report,
  };
  const bytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
  let message: string;
  if (!cloudUploadAllowed && !endpointConfigured) {
    message =
      `reporter-cloud: облачная подписка не активна (entitlement.cloudUpload=false, tier=${gate.tier}) ` +
      `и endpoint не настроен (${CLOUD_ENDPOINT_ENV}). Payload подготовлен локально (${bytes} байт), отправка не выполнялась.`;
  } else if (!cloudUploadAllowed) {
    message =
      `reporter-cloud: endpoint настроен, но облачная подписка не активна ` +
      `(entitlement.cloudUpload=false, tier=${gate.tier}). Payload подготовлен (${bytes} байт), отправка не выполнялась.`;
  } else if (!endpointConfigured) {
    message =
      `reporter-cloud: ${CLOUD_ENDPOINT_ENV} не настроен. Payload подготовлен (${bytes} байт), отправка не выполнялась. ` +
      "Укажите endpoint облачного сервиса, чтобы включить загрузку в будущих версиях.";
  } else {
    message =
      `reporter-cloud: stub — реальная отправка в этой версии не реализована ` +
      `(endpoint задан, entitlement.cloudUpload=true, tier=${gate.tier}). Payload подготовлен (${bytes} байт), отправка не выполнялась.`;
  }
  return { payload, cloudUploadAllowed, endpointConfigured, message };
}

async function onReport(context: QaHookContext): Promise<void> {
  const report = context.meta.report as QaReport | undefined;
  if (!report || typeof report !== "object" || report.schemaVersion !== REPORT_SCHEMA_VERSION) return;
  const endpoint = typeof context.meta.cloudEndpoint === "string" ? context.meta.cloudEndpoint : undefined;
  const prepared = prepareCloudPayload(report, endpoint !== undefined ? { endpoint } : {});
  context.meta.cloudPayloadPrepared = {
    runId: report.runId,
    cloudUploadAllowed: prepared.cloudUploadAllowed,
    endpointConfigured: prepared.endpointConfigured,
    bytes: Buffer.byteLength(JSON.stringify(prepared.payload), "utf8"),
  };
  console.log(prepared.message);
}

/**
 * Placeholder for the future cloud subscription reporter. Disabled by default,
 * prepares the upload payload locally and never sends it over the network.
 */
export const cloudReporterPlugin: QaPlugin = {
  id: REPORTER_CLOUD_ID,
  name: "Cloud reporter stub (future subscription upload, disabled by default)",
  version: "0.1.0",
  kind: "reporter",
  defaultEnabled: false,
  hooks: { onReport },
};
