import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import { TestPlanSchema } from "./schema.js";

export function buildJsonSchema(): Record<string, unknown> {
  if (typeof z.toJSONSchema !== "function") {
    throw new Error("Installed zod does not provide z.toJSONSchema(); zod >= 4 is required");
  }
  const schema = z.toJSONSchema(TestPlanSchema, { target: "draft-2020-12", io: "input" });
  return { ...schema, title: "QA Runner Test Plan" };
}

export async function writeJsonSchema(outDir: string): Promise<string> {
  const dir = resolve(outDir);
  const file = join(dir, "schema.json");
  await mkdir(dir, { recursive: true });
  await writeFile(file, `${JSON.stringify(buildJsonSchema(), null, 2)}\n`, "utf8");
  return file;
}
