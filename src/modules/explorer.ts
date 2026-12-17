import type { Page } from "@playwright/test";
import type { QaPlugin } from "../core/pluginRegistry.js";

export const MODULE_EXPLORER_ID = "module-explorer";

export const DESTRUCTIVE_PATTERNS = [
  "delete",
  "remove",
  "logout",
  "sign out",
  "pay",
  "buy",
  "reset",
  "clear",
  "удалить",
  "выйти",
  "оплатить",
  "сбросить",
] as const;

export type SkipReason = "destructive" | "external-link" | "visited" | "limit" | "disabled";

export interface ExplorerCandidate {
  readonly text?: string;
  readonly ariaLabel?: string;
  readonly title?: string;
  readonly name?: string;
  readonly href?: string;
  readonly testId?: string;
}

/** Returns the destructive keyword matched across text/aria-label/title/name/href/data-testid. */
export function destructiveKeyword(candidate: ExplorerCandidate): string | undefined {
  const raw = [
    candidate.text,
    candidate.ariaLabel,
    candidate.title,
    candidate.name,
    candidate.href,
    candidate.testId,
  ]
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .join(" ")
    .toLowerCase();
  if (!raw) return undefined;
  const normalized = raw.replace(/[-_/]+/g, " ").replace(/\s+/g, " ").trim();
  const compact = normalized.replace(/\s+/g, "");
  for (const pattern of DESTRUCTIVE_PATTERNS) {
    if (normalized.includes(pattern) || compact.includes(pattern.replace(/\s+/g, ""))) return pattern;
  }
  return undefined;
}

export function isDestructiveElement(
  candidate: ExplorerCandidate,
  options: { readonly allowDestructive?: boolean } = {},
): boolean {
  if (options.allowDestructive === true) return false;
  return destructiveKeyword(candidate) !== undefined;
}

export interface BrowserElement {
  readonly attrId: string;
  readonly actionKey: string;
  readonly kind: string;
  readonly tag: string;
  readonly role: string;
  readonly label: string;
  readonly text: string;
  readonly ariaLabel: string;
  readonly title: string;
  readonly name: string;
  readonly href: string;
  readonly testId: string;
  readonly disabled: boolean;
  readonly external: boolean;
}

interface BrowserSnapshot {
  readonly url: string;
  readonly title: string;
  readonly dialogs: readonly string[];
  readonly activeTabs: readonly string[];
  readonly headings: readonly string[];
  readonly hash: string;
  readonly elements: readonly BrowserElement[];
}

export interface ExplorerElementRecord extends BrowserElement {
  readonly screenId: string;
}

export interface ExplorerScreen {
  readonly id: string;
  readonly signature: string;
  readonly url: string;
  readonly title: string;
  readonly depth: number;
  readonly dialogs: readonly string[];
  readonly activeTabs: readonly string[];
  readonly headings: readonly string[];
  readonly elements: readonly ExplorerElementRecord[];
}

export interface ExplorerTransition {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly actionKey: string;
  readonly kind: string;
  readonly label: string;
  readonly href: string;
  readonly newState: boolean;
}

export interface ExplorerSkipped {
  readonly stateId: string;
  readonly url: string;
  readonly actionKey: string;
  readonly kind: string;
  readonly label: string;
  readonly reason: SkipReason;
  readonly detail?: string;
}

export interface ExplorerLimits {
  readonly maxDepth: number;
  readonly maxActions: number;
  readonly maxTimeMs: number;
}

export interface ExplorerStats {
  readonly screens: number;
  readonly transitions: number;
  readonly actions: number;
  readonly skipped: number;
  readonly durationMs: number;
  readonly truncated: { readonly depth: boolean; readonly actions: boolean; readonly time: boolean };
}

export interface ExplorerResult {
  readonly startUrl: string;
  readonly screens: readonly ExplorerScreen[];
  readonly elements: readonly ExplorerElementRecord[];
  readonly transitions: readonly ExplorerTransition[];
  readonly skipped: readonly ExplorerSkipped[];
  readonly stats: ExplorerStats;
  readonly limits: ExplorerLimits;
  readonly error?: string;
}

export interface ExplorerOptions {
  readonly baseUrl: string;
  readonly maxDepth?: number;
  readonly maxActions?: number;
  readonly maxTimeMs?: number;
  readonly allowDestructive?: boolean;
  readonly resetContext?: () => Promise<void>;
}

const DIALOG_SELECTOR =
  'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"], .modal, .drawer, [class*="modal"], [class*="drawer"]';
const INTERACTIVE_SELECTOR =
  'a[href], button, [role="button"], [role="tab"], [role="switch"], input[type="checkbox"], input[type="radio"], select, summary, [aria-haspopup], [aria-expanded], [aria-controls], [data-menu-trigger], [data-accordion-trigger]';

export function computeCompactHash(input: string): string {
  let hash = 5381;
  for (let index = 0; index < input.length; index += 1) {
    hash = ((hash * 33) ^ input.charCodeAt(index)) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

export function buildStateSignature(parts: {
  readonly url: string;
  readonly dialogs: readonly string[];
  readonly activeTabs: readonly string[];
  readonly contentHash: string;
}): string {
  return `${parts.url}|d:${parts.dialogs.join("~")}|t:${parts.activeTabs.join("~")}|h:${parts.contentHash}`;
}

async function collectSnapshot(page: Page): Promise<BrowserSnapshot> {
  const raw = await page.evaluate(
    ({ dialogSelector, interactiveSelector }) => {
      const collapse = (value: string | null | undefined): string => (value ?? "").replace(/\s+/g, " ").trim();
      const isVisible = (element: Element): boolean => {
        const html = element as HTMLElement;
        const style = getComputedStyle(html);
        if (
          style.display === "none" ||
          style.visibility === "hidden" ||
          style.visibility === "collapse" ||
          style.opacity === "0"
        ) {
          return false;
        }
        const rect = html.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };
      const unique = (values: string[], limit: number): string[] => {
        const out: string[] = [];
        for (const value of values) {
          if (!value || out.includes(value)) continue;
          out.push(value);
          if (out.length >= limit) break;
        }
        return out;
      };

      for (const stale of Array.from(document.querySelectorAll("[data-qa-explorer-id]"))) {
        stale.removeAttribute("data-qa-explorer-id");
      }

      const dialogs = unique(
        Array.from(document.querySelectorAll(dialogSelector))
          .filter((element) => isVisible(element))
          .map((element) => {
            const aria = collapse(element.getAttribute("aria-label"));
            const testId = element.getAttribute("data-testid") ?? element.getAttribute("data-test") ?? "";
            const text = collapse((element as HTMLElement).innerText ?? element.textContent ?? "");
            return (aria || text || testId || element.tagName.toLowerCase()).slice(0, 80);
          }),
        12,
      );

      const activeTabs = unique(
        Array.from(
          document.querySelectorAll(
            '[role="tab"][aria-selected="true"], [aria-current="page"], [aria-current="true"], [aria-current="step"], [data-state="active"], .tab.active, .nav-link.active',
          ),
        )
          .filter((element) => isVisible(element))
          .map((element) =>
            collapse(
              element.getAttribute("aria-label") ??
                (element as HTMLElement).innerText ??
                element.textContent ??
                "",
            ).slice(0, 60),
          ),
        12,
      );

      const headings = unique(
        Array.from(document.querySelectorAll("h1, h2, h3, h4, h5, h6, [role='heading']"))
          .filter((element) => isVisible(element))
          .map((element) =>
            collapse(
              (element as HTMLElement).innerText ?? element.textContent ?? "",
            ).slice(0, 80),
          ),
        20,
      );

      const seen = new Set<Element>();
      const occurrences = new Map<string, number>();
      const elements: Array<{
        attrId: string;
        actionKey: string;
        kind: string;
        tag: string;
        role: string;
        label: string;
        text: string;
        ariaLabel: string;
        title: string;
        name: string;
        href: string;
        testId: string;
        disabled: boolean;
        external: boolean;
      }> = [];

      for (const element of Array.from(document.querySelectorAll(interactiveSelector))) {
        if (seen.has(element)) continue;
        seen.add(element);
        if (!isVisible(element)) continue;
        const tag = element.tagName.toLowerCase();
        const role = (element.getAttribute("role") ?? "").toLowerCase();
        const inputType = tag === "input" ? (element.getAttribute("type") ?? "").toLowerCase() : "";
        if (tag === "input" && inputType !== "checkbox" && inputType !== "radio") continue;

        let kind = "button";
        if (tag === "a") kind = "link";
        else if (tag === "select") kind = "select";
        else if (tag === "input") kind = inputType === "radio" ? "radio" : "checkbox";
        else if (tag === "summary") kind = "accordion";
        else if (role === "tab") kind = "tab";
        else if (role === "switch") kind = "switch";
        else if (role === "button") kind = "button";
        else if (
          element.hasAttribute("aria-haspopup") ||
          element.hasAttribute("data-menu-trigger") ||
          role === "menuitem"
        ) {
          kind = "menu";
        } else if (
          element.hasAttribute("aria-expanded") ||
          element.hasAttribute("aria-controls") ||
          element.hasAttribute("data-accordion-trigger")
        ) {
          kind = "accordion";
        }

        const ariaLabel = collapse(element.getAttribute("aria-label"));
        const title = collapse(element.getAttribute("title"));
        const name = element.getAttribute("name") ?? "";
        const testId =
          element.getAttribute("data-testid") ?? element.getAttribute("data-test") ?? element.getAttribute("data-qa") ?? "";
        const text = collapse((element as HTMLElement).innerText ?? element.textContent ?? "");
        const label = (
          ariaLabel ||
          title ||
          text ||
          name ||
          element.getAttribute("placeholder") ||
          (tag === "input" ? (element as HTMLInputElement).value : "") ||
          testId
        ).slice(0, 120);

        let href = "";
        let external = false;
        if (tag === "a") {
          href = (element as HTMLAnchorElement).href || element.getAttribute("href") || "";
          try {
            const parsed = new URL(href, location.href);
            if (parsed.protocol !== "http:" && parsed.protocol !== "https:") external = true;
            else if (parsed.origin !== location.origin) external = true;
          } catch {
            external = true;
          }
          if ((element.getAttribute("target") ?? "").toLowerCase() === "_blank") external = true;
        }

        let disabled = false;
        try {
          disabled = element.matches(":disabled");
        } catch {
          disabled = false;
        }
        if (element.getAttribute("aria-disabled") === "true") disabled = true;
        if (element.hasAttribute("disabled")) disabled = true;

        const attrId = `e${elements.length + 1}`;
        element.setAttribute("data-qa-explorer-id", attrId);
        const baseKey = [kind, label, href, testId, name].join("|");
        const occurrence = occurrences.get(baseKey) ?? 0;
        occurrences.set(baseKey, occurrence + 1);

        elements.push({
          attrId,
          actionKey: `${baseKey}|${occurrence}`,
          kind,
          tag,
          role,
          label,
          text: text.slice(0, 120),
          ariaLabel,
          title,
          name,
          href,
          testId,
          disabled,
          external,
        });
        if (elements.length >= 200) break;
      }

      const hashInput = [...headings, ...elements.map((element) => `${element.kind}:${element.label}:${element.href}`)].join(
        "|",
      );
      let hash = 5381;
      for (let index = 0; index < hashInput.length; index += 1) {
        hash = ((hash * 33) ^ hashInput.charCodeAt(index)) >>> 0;
      }

      return {
        url: location.href,
        title: document.title,
        dialogs,
        activeTabs,
        headings,
        hash: hash.toString(16).padStart(8, "0"),
        elements,
      };
    },
    { dialogSelector: DIALOG_SELECTOR, interactiveSelector: INTERACTIVE_SELECTOR },
  );
  return raw;
}

function snapshotSignature(snapshot: BrowserSnapshot): string {
  return buildStateSignature({
    url: snapshot.url,
    dialogs: snapshot.dialogs,
    activeTabs: snapshot.activeTabs,
    contentHash: snapshot.hash,
  });
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function countVisibleDialogs(page: Page): Promise<number> {
  try {
    return await page.evaluate((dialogSelector) => {
      const selector = dialogSelector;
      let count = 0;
      for (const element of Array.from(document.querySelectorAll(selector))) {
        const html = element as HTMLElement;
        const style = getComputedStyle(html);
        if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") continue;
        const rect = html.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) count += 1;
      }
      return count;
    }, DIALOG_SELECTOR);
  } catch {
    return 0;
  }
}

async function clickDialogClose(page: Page): Promise<boolean> {
  try {
    return await page.evaluate((dialogSelector) => {
      const regex = /(close|закрыть|dismiss|×|✕|✖)/i;
      const visible = (element: Element): boolean => {
        const html = element as HTMLElement;
        const style = getComputedStyle(html);
        if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
        const rect = html.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };
      for (const dialog of Array.from(document.querySelectorAll(dialogSelector))) {
        if (!visible(dialog)) continue;
        const candidates = Array.from(
          dialog.querySelectorAll('button, [role="button"], a[href], [aria-label]'),
        );
        for (const candidate of candidates) {
          if (!visible(candidate)) continue;
          const label = [
            candidate.getAttribute("aria-label") ?? "",
            candidate.getAttribute("title") ?? "",
            (candidate as HTMLElement).innerText ?? candidate.textContent ?? "",
          ].join(" ");
          if (regex.test(label) || candidate.classList.contains("close")) {
            (candidate as HTMLElement).click();
            return true;
          }
        }
      }
      return false;
    }, DIALOG_SELECTOR);
  } catch {
    return false;
  }
}

async function performAction(page: Page, element: BrowserElement): Promise<boolean> {
  const locator = page.locator(`[data-qa-explorer-id="${element.attrId}"]`).first();
  try {
    if (element.kind === "select") {
      const optionCount = await locator.locator("option").count();
      if (optionCount <= 1) return false;
      await locator.selectOption({ index: 1 }, { timeout: 2000 });
      return true;
    }
    await locator.click({ timeout: 2500 });
    return true;
  } catch {
    return false;
  }
}

interface ExplorerActionRef {
  readonly actionKey: string;
}

interface QueueEntry {
  readonly screen: ExplorerScreen;
  readonly path: readonly ExplorerActionRef[];
}

/**
 * BFS UI explorer: walks visible interactive elements, builds a state graph with
 * cycle protection, destructive-element filtering, modal cleanup and hard limits.
 */
export async function runExplorer(page: Page, options: ExplorerOptions): Promise<ExplorerResult> {
  const started = Date.now();
  const startUrl = options.baseUrl;
  const limits: ExplorerLimits = {
    maxDepth: options.maxDepth ?? 2,
    maxActions: options.maxActions ?? 25,
    maxTimeMs: options.maxTimeMs ?? 30_000,
  };
  const allowDestructive = options.allowDestructive ?? false;
  const screens: ExplorerScreen[] = [];
  const elements: ExplorerElementRecord[] = [];
  const transitions: ExplorerTransition[] = [];
  const skipped: ExplorerSkipped[] = [];
  const screenBySignature = new Map<string, ExplorerScreen>();
  const visitedActions = new Set<string>();
  const queue: QueueEntry[] = [];
  const truncated = { depth: false, actions: false, time: false };
  let actionsExecuted = 0;
  let currentSignature: string | undefined;
  let stop = false;

  const toRecord = (screenId: string, element: BrowserElement): ExplorerElementRecord => ({ ...element, screenId });

  const createScreen = (snapshot: BrowserSnapshot, depth: number): ExplorerScreen => {
    const id = `S${screens.length}`;
    const signature = snapshotSignature(snapshot);
    const screenElements = snapshot.elements.map((element) => toRecord(id, element));
    const screen: ExplorerScreen = {
      id,
      signature,
      url: snapshot.url,
      title: snapshot.title,
      depth,
      dialogs: [...snapshot.dialogs],
      activeTabs: [...snapshot.activeTabs],
      headings: [...snapshot.headings],
      elements: screenElements,
    };
    screens.push(screen);
    elements.push(...screenElements);
    screenBySignature.set(signature, screen);
    return screen;
  };

  const recordSkip = (
    screen: ExplorerScreen,
    element: { actionKey: string; kind: string; label: string },
    reason: SkipReason,
    detail?: string,
  ): void => {
    skipped.push({
      stateId: screen.id,
      url: screen.url,
      actionKey: element.actionKey,
      kind: element.kind,
      label: element.label,
      reason,
      ...(detail !== undefined ? { detail } : {}),
    });
  };

  const closeModals = async (): Promise<void> => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if ((await countVisibleDialogs(page)) === 0) return;
      try {
        await page.keyboard.press("Escape");
      } catch {
        // Ignore closed page.
      }
      await pause(120);
      if ((await countVisibleDialogs(page)) === 0) return;
      if (await clickDialogClose(page)) {
        await pause(150);
        continue;
      }
      try {
        await page.goBack({ timeout: 2500 });
      } catch {
        // Ignore history failures.
      }
      await pause(120);
    }
  };

  const resetToStart = async (): Promise<void> => {
    try {
      await page.goto(startUrl, { waitUntil: "domcontentloaded", timeout: 10_000 });
    } catch {
      // Best-effort reset.
    }
    try {
      await page.keyboard.press("Escape");
    } catch {
      // Ignore.
    }
    await pause(100);
  };

  const replayPath = async (path: readonly ExplorerActionRef[]): Promise<boolean> => {
    for (const step of path) {
      const snapshot = await collectSnapshot(page);
      const match = snapshot.elements.find((element) => element.actionKey === step.actionKey && !element.disabled);
      if (!match) return false;
      const performed = await performAction(page, match);
      if (!performed) return false;
      await pause(180);
      try {
        await page.waitForLoadState("domcontentloaded", { timeout: 1200 });
      } catch {
        // Ignore.
      }
    }
    return true;
  };

  const restoreState = async (screen: ExplorerScreen, path: readonly ExplorerActionRef[]): Promise<boolean> => {
    if (currentSignature === screen.signature) return true;
    await resetToStart();
    let snapshot = await collectSnapshot(page);
    currentSignature = snapshotSignature(snapshot);
    if (currentSignature === screen.signature) return true;

    if (path.length > 0) {
      const replayed = await replayPath(path);
      snapshot = await collectSnapshot(page);
      currentSignature = snapshotSignature(snapshot);
      if (replayed && currentSignature === screen.signature) return true;
    }

    await closeModals();
    snapshot = await collectSnapshot(page);
    currentSignature = snapshotSignature(snapshot);
    if (currentSignature === screen.signature) return true;

    await resetToStart();
    if (options.resetContext) {
      try {
        await options.resetContext();
      } catch {
        // Best-effort context recreation callback.
      }
    }
    snapshot = await collectSnapshot(page);
    currentSignature = snapshotSignature(snapshot);
    return currentSignature === screen.signature;
  };

  try {
    await page.goto(startUrl, { waitUntil: "domcontentloaded", timeout: 15_000 });
    await pause(150);
    const initialSnapshot = await collectSnapshot(page);
    const initialScreen = createScreen(initialSnapshot, 0);
    currentSignature = initialScreen.signature;
    queue.push({ screen: initialScreen, path: [] });

    const timeExceeded = (): boolean => Date.now() - started >= limits.maxTimeMs;

    while (queue.length > 0 && !stop) {
      const node = queue.shift()!;
      const screen = node.screen;

      if (screen.depth >= limits.maxDepth) {
        truncated.depth = true;
        skipped.push({
          stateId: screen.id,
          url: screen.url,
          actionKey: "*",
          kind: "state",
          label: "(actions beyond max-depth)",
          reason: "limit",
          detail: `max-depth=${limits.maxDepth} reached`,
        });
        continue;
      }
      if (timeExceeded()) {
        truncated.time = true;
        skipped.push({
          stateId: screen.id,
          url: screen.url,
          actionKey: "*",
          kind: "state",
          label: "(actions beyond time budget)",
          reason: "limit",
          detail: `max-time-ms=${limits.maxTimeMs} reached`,
        });
        stop = true;
        break;
      }

      if (currentSignature !== screen.signature) {
        const restored = await restoreState(screen, node.path);
        if (!restored) {
          skipped.push({
            stateId: screen.id,
            url: screen.url,
            actionKey: "*",
            kind: "state",
            label: "(state diverged and could not be restored)",
            reason: "limit",
            detail: "state signature diverged after restore",
          });
          continue;
        }
      }
      const snapshot = await collectSnapshot(page);
      currentSignature = snapshotSignature(snapshot);
      const stateElements = snapshot.elements;

      for (let index = 0; index < stateElements.length; index += 1) {
        if (stop) break;
        const initialElement = stateElements[index]!;
        const remaining = stateElements.slice(index);
        if (timeExceeded()) {
          truncated.time = true;
          for (const item of remaining) {
            if (item.disabled) recordSkip(screen, item, "disabled");
            else if (isDestructiveElement(item, { allowDestructive })) recordSkip(screen, item, "destructive");
            else recordSkip(screen, item, "limit", "max-time-ms reached");
          }
          stop = true;
          break;
        }

        if (initialElement.disabled) {
          recordSkip(screen, initialElement, "disabled");
          continue;
        }
        if (initialElement.external) {
          recordSkip(screen, initialElement, "external-link");
          continue;
        }
        const keyword = destructiveKeyword(initialElement);
        if (keyword !== undefined && !allowDestructive) {
          recordSkip(screen, initialElement, "destructive", `matched "${keyword}"`);
          continue;
        }
        const visitKey = `${screen.signature}::${initialElement.actionKey}`;
        if (visitedActions.has(visitKey)) {
          recordSkip(screen, initialElement, "visited");
          continue;
        }
        if (actionsExecuted >= limits.maxActions) {
          truncated.actions = true;
          for (const item of stateElements.slice(index)) {
            if (item.disabled) recordSkip(screen, item, "disabled");
            else if (isDestructiveElement(item, { allowDestructive })) recordSkip(screen, item, "destructive");
            else if (item.external) recordSkip(screen, item, "external-link");
            else recordSkip(screen, item, "limit", "max-actions reached");
          }
          stop = true;
          break;
        }

        let targetElement: BrowserElement = initialElement;
        if (currentSignature !== screen.signature) {
          await closeModals();
          const restored = await restoreState(screen, node.path);
          if (!restored) {
            recordSkip(screen, initialElement, "limit", "state diverged and could not be restored");
            continue;
          }
          const fresh = await collectSnapshot(page);
          currentSignature = snapshotSignature(fresh);
          const match = fresh.elements.find(
            (element) => element.actionKey === initialElement.actionKey && !element.disabled,
          );
          if (!match) {
            recordSkip(screen, initialElement, "visited", "element missing after restore");
            continue;
          }
          targetElement = match;
        }

        visitedActions.add(visitKey);
        actionsExecuted += 1;
        const performed = await performAction(page, targetElement);
        if (!performed) {
          recordSkip(screen, initialElement, "disabled", "action failed or element not actionable");
          currentSignature = undefined;
          continue;
        }
        await pause(targetElement.kind === "link" ? 250 : 200);
        try {
          await page.waitForLoadState("domcontentloaded", { timeout: 1200 });
        } catch {
          // Single-page apps may never fire load; ignore.
        }

        const after = await collectSnapshot(page);
        const afterSignature = snapshotSignature(after);
        let targetScreen = screenBySignature.get(afterSignature);
        const isNew = targetScreen === undefined;
        if (!targetScreen) {
          targetScreen = createScreen(after, screen.depth + 1);
        }
        transitions.push({
          id: `T${transitions.length + 1}`,
          from: screen.id,
          to: targetScreen.id,
          actionKey: initialElement.actionKey,
          kind: initialElement.kind,
          label: initialElement.label,
          href: initialElement.href,
          newState: isNew,
        });
        if (isNew && targetScreen.depth <= limits.maxDepth) {
          queue.push({
            screen: targetScreen,
            path: [...node.path, { actionKey: initialElement.actionKey }],
          });
        }
        currentSignature = afterSignature;

        if (after.dialogs.length > 0) {
          await closeModals();
          if (currentSignature !== undefined && (await countVisibleDialogs(page)) === 0) {
            const closed = await collectSnapshot(page);
            currentSignature = snapshotSignature(closed);
          }
        }
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      startUrl,
      screens,
      elements,
      transitions,
      skipped,
      stats: {
        screens: screens.length,
        transitions: transitions.length,
        actions: actionsExecuted,
        skipped: skipped.length,
        durationMs: Date.now() - started,
        truncated,
      },
      limits,
      error: message,
    };
  }

  return {
    startUrl,
    screens,
    elements,
    transitions,
    skipped,
    stats: {
      screens: screens.length,
      transitions: transitions.length,
      actions: actionsExecuted,
      skipped: skipped.length,
      durationMs: Date.now() - started,
      truncated,
    },
    limits,
  };
}

export const explorerPlugin: QaPlugin = {
  id: MODULE_EXPLORER_ID,
  name: "BFS UI explorer (--explore)",
  version: "0.1.0",
  kind: "module",
  defaultEnabled: false,
  hooks: {},
};
