import type { TargetType } from "../contracts/schema.js";
import { createStubTarget, isStubTargetType } from "./stubs.js";
import type { TargetAdapter } from "./types.js";
import { VitePwaTarget } from "./vitePwaTarget.js";
import { WebUrlTarget } from "./webUrlTarget.js";

export function createTargetAdapter(type: TargetType): TargetAdapter {
  if (isStubTargetType(type)) return createStubTarget(type);
  if (type === "vite-pwa") return new VitePwaTarget();
  return new WebUrlTarget();
}
