import type { Locator, Page } from "@playwright/test";
import type { TargetLocator } from "../contracts/schema.js";

export type LocatorErrorCode = "LOCATOR_NOT_FOUND" | "LOCATOR_AMBIGUOUS" | "LOCATOR_NTH_OUT_OF_RANGE";

export class LocatorResolutionError extends Error {
  readonly code: LocatorErrorCode;

  constructor(code: LocatorErrorCode, message: string) {
    super(message);
    this.name = "LocatorResolutionError";
    this.code = code;
  }
}

export interface ResolveLocatorOptions {
  /** Hidden/detached assertions legitimately resolve zero elements. */
  readonly allowEmpty?: boolean;
}

export function describeLocator(target: TargetLocator): string {
  if ("testId" in target) return `testId=${target.testId}`;
  if ("role" in target) return `role=${target.role} name=${JSON.stringify(target.name)}`;
  if ("label" in target) return `label=${JSON.stringify(target.label)}`;
  return `text=${JSON.stringify(target.text)}${target.nth === undefined ? "" : ` nth=${target.nth}`}`;
}

function buildLocator(page: Page, target: TargetLocator): Locator {
  if ("testId" in target) return page.getByTestId(target.testId);
  if ("role" in target) {
    return page.getByRole(target.role as Parameters<Page["getByRole"]>[0], { name: target.name });
  }
  if ("label" in target) return page.getByLabel(target.label);
  return page.getByText(target.text);
}

/**
 * Allowed strategies only: testId, role+name, label, text+nth. CSS and XPath are never accepted.
 * More than one match without nth is an explicit failure, never a silent first().
 */
export async function resolveLocator(
  page: Page,
  target: TargetLocator,
  options: ResolveLocatorOptions = {},
): Promise<Locator> {
  const locator = buildLocator(page, target);
  const nth = "text" in target ? target.nth : undefined;
  const count = await locator.count();
  const description = describeLocator(target);

  if (nth !== undefined) {
    if (nth >= count) {
      throw new LocatorResolutionError(
        "LOCATOR_NTH_OUT_OF_RANGE",
        `Locator ${description} matched ${count} element(s); nth=${nth} is out of range`,
      );
    }
    return locator.nth(nth);
  }

  if (count === 0) {
    if (options.allowEmpty) return locator;
    throw new LocatorResolutionError("LOCATOR_NOT_FOUND", `Locator ${description} matched no elements`);
  }

  if (count > 1) {
    throw new LocatorResolutionError(
      "LOCATOR_AMBIGUOUS",
      `Locator ${description} matched ${count} elements; add nth (text locators) or use a more specific testId/role/label`,
    );
  }

  return locator;
}
