export type CleanupTask = () => void | Promise<void>;

interface RegisteredTask {
  readonly name: string;
  readonly run: CleanupTask;
  readonly once: boolean;
}

export interface CleanupManagerOptions {
  readonly exitOnSignal?: boolean;
}

/**
 * LIFO cleanup registry for browser contexts, video finalization, servers and temporary files.
 * SIGINT/SIGTERM run every task once before exiting; runner errors call runAll() in finally.
 */
export class CleanupManager {
  private readonly tasks: RegisteredTask[] = [];
  private readonly exitOnSignal: boolean;
  private installed = false;
  private running: Promise<void> | undefined;

  constructor(options: CleanupManagerOptions = {}) {
    this.exitOnSignal = options.exitOnSignal ?? true;
  }

  register(name: string, run: CleanupTask): () => void {
    const task: RegisteredTask = { name, run, once: false };
    this.tasks.push(task);
    return () => this.remove(task);
  }

  private remove(task: RegisteredTask): void {
    const index = this.tasks.indexOf(task);
    if (index >= 0) this.tasks.splice(index, 1);
  }

  get size(): number {
    return this.tasks.length;
  }

  install(): void {
    if (this.installed) return;
    this.installed = true;
    process.on("SIGINT", this.onSigint);
    process.on("SIGTERM", this.onSigterm);
  }

  uninstall(): void {
    if (!this.installed) return;
    this.installed = false;
    process.off("SIGINT", this.onSigint);
    process.off("SIGTERM", this.onSigterm);
  }

  private readonly onSigint = (): void => {
    void this.handleSignal("SIGINT", 130);
  };

  private readonly onSigterm = (): void => {
    void this.handleSignal("SIGTERM", 143);
  };

  private async handleSignal(signal: NodeJS.Signals, exitCode: number): Promise<void> {
    await this.runAll();
    this.uninstall();
    if (this.exitOnSignal) {
      process.exit(exitCode);
    } else {
      process.exitCode = exitCode;
    }
  }

  /** Runs registered tasks in reverse order, removing each before invoking it so it cannot run twice. */
  runAll(): Promise<void> {
    if (this.running) return this.running;
    this.running = (async () => {
      const failures: Array<{ name: string; error: unknown }> = [];
      while (this.tasks.length > 0) {
        const task = this.tasks.pop()!;
        try {
          await task.run();
        } catch (error) {
          failures.push({ name: task.name, error });
        }
      }
      if (failures.length > 0) {
        const summary = failures
          .map(({ name, error }) => `${name}: ${error instanceof Error ? error.message : String(error)}`)
          .join("; ");
        // Cleanup must not hide the primary runner result; surface details only on stderr.
        console.error(`Cleanup warnings: ${summary}`);
      }
    })().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }
}
