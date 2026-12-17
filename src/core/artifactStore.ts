import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve as resolvePath } from "node:path";

export type ArtifactData = string | Uint8Array;

export interface ArtifactStore {
  /** Saves data under a relative key and returns the canonical relative key for reports. */
  save(relativePath: string, data: ArtifactData): Promise<string>;
  delete(relativePath: string): Promise<boolean>;
  getRelativeKey(...segments: string[]): string;
  /** Optional reader used for baselines; returns undefined when the artifact does not exist. */
  read?(relativePath: string): Promise<Uint8Array | undefined>;
}

export class LocalArtifactStore implements ArtifactStore {
  readonly rootDir: string;

  constructor(rootDir = ".runs") {
    this.rootDir = resolvePath(rootDir);
  }

  getRelativeKey(...segments: string[]): string {
    if (segments.length === 0) throw new Error("Artifact path is empty");
    for (const segment of segments) {
      if (segment.includes("\0")) throw new Error("Artifact path contains a null byte");
      if (isAbsolute(segment) || /^[A-Za-z]:[\\/]/.test(segment) || segment.startsWith("/") || segment.startsWith("\\")) {
        throw new Error(`Artifact path must be relative: ${segment}`);
      }
    }
    const parts = segments.flatMap((segment) => segment.replace(/\\/g, "/").split("/")).filter((part) => part && part !== ".");
    if (parts.length === 0) throw new Error("Artifact path is empty");
    if (parts.includes("..")) throw new Error("Artifact path must not contain '..'");
    return parts.join("/");
  }

  resolve(relativePath: string): string {
    return resolvePath(this.rootDir, this.getRelativeKey(relativePath));
  }

  async save(relativePath: string, data: ArtifactData): Promise<string> {
    const key = this.getRelativeKey(relativePath);
    const file = resolvePath(this.rootDir, key);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, data);
    return key;
  }

  async delete(relativePath: string): Promise<boolean> {
    const file = resolvePath(this.rootDir, this.getRelativeKey(relativePath));
    try {
      await rm(file);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  async read(relativePath: string): Promise<Uint8Array | undefined> {
    const file = resolvePath(this.rootDir, this.getRelativeKey(relativePath));
    try {
      return await readFile(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }
}
