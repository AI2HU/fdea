import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FdeaService } from "../application/FdeaService.js";
import type { FdeaError } from "../domain/result.js";
import { messageOf } from "../domain/result.js";
import type { ClaimedJob, JobLedger } from "./GenerationJobs.js";

export interface GenerateWorkerOptions {
  readonly ledger: JobLedger;
  readonly serviceFor: (accountId: string) => FdeaService;
  /** Jobs run at once across accounts; each account runs one at a time. */
  readonly concurrency: number;
  readonly pollMs: number;
  /** Parent of the ephemeral generation workspaces. */
  readonly workRoot?: string;
  readonly log: (message: string) => void;
}

const WORKSPACE_PREFIX = "fdea-generate-";

const describeError = (error: FdeaError): string => {
  const parts = [error.message];
  if (error.tag === "not_ready") parts.push(...error.blockers);
  if (error.tag === "generation_failed" && error.output !== undefined) {
    parts.push(error.output.slice(-4000));
  }
  return parts.join("\n");
};

/**
 * Runs queued generations in this process: each in a temporary directory that
 * is removed once the archive is uploaded or the job fails.
 */
export class GenerateWorker {
  private readonly inFlight = new Set<Promise<void>>();
  private timer: NodeJS.Timeout | undefined;
  private claiming = false;
  private stopped = false;

  constructor(private readonly options: GenerateWorkerOptions) {}

  async start(): Promise<void> {
    const interrupted = await this.options.ledger.failInterrupted();
    if (interrupted > 0) {
      this.options.log(
        `Marked ${interrupted} interrupted generation job(s) as failed.`,
      );
    }
    const swept = await this.sweepWorkspaces();
    if (swept > 0) {
      this.options.log(`Removed ${swept} workspace(s) left by a crash.`);
    }
    this.timer = setInterval(() => this.notify(), this.options.pollMs);
    this.timer.unref();
    this.notify();
  }

  notify(): void {
    if (this.stopped) return;
    void this.fill().catch((cause: unknown) =>
      this.options.log(`Claiming generation jobs failed: ${messageOf(cause)}`),
    );
  }

  private async fill(): Promise<void> {
    if (this.claiming) return;
    this.claiming = true;
    try {
      while (!this.stopped && this.inFlight.size < this.options.concurrency) {
        const job = await this.options.ledger.claim();
        if (job === undefined) break;
        const running: Promise<void> = this.run(job).finally(() => {
          this.inFlight.delete(running);
          this.notify();
        });
        this.inFlight.add(running);
      }
    } finally {
      this.claiming = false;
    }
  }

  private async run(job: ClaimedJob): Promise<void> {
    const workdir = await mkdtemp(join(this.workRoot, WORKSPACE_PREFIX));
    this.options.log(`Generating ${job.projectId} (${job.id}).`);
    try {
      const result = await this.options
        .serviceFor(job.accountId)
        .runGenerationJob({
          project_id: job.projectId,
          job_id: job.id,
          workdir,
        });
      if (result.ok && result.value.artifact !== undefined) {
        await this.options.ledger.succeed(
          job.id,
          result.value.artifact.object_key,
        );
        this.options.log(`Generated ${job.projectId} (${job.id}).`);
      } else {
        const message = result.ok
          ? "Generation produced no artifact."
          : describeError(result.error);
        await this.options.ledger.fail(job.id, message);
        this.options.log(
          `Generation ${job.id} failed: ${message.split("\n")[0] ?? ""}`,
        );
      }
    } catch (cause) {
      await this.options.ledger
        .fail(job.id, `Unexpected failure: ${messageOf(cause)}`)
        .catch(() => undefined);
      this.options.log(`Generation ${job.id} failed: ${messageOf(cause)}`);
    } finally {
      await rm(workdir, { recursive: true, force: true }).catch(
        () => undefined,
      );
    }
  }

  private get workRoot(): string {
    return this.options.workRoot ?? tmpdir();
  }

  /**
   * Removes workspaces a killed process could not clean up. Like
   * failInterrupted, it assumes one server per database and work root.
   */
  private async sweepWorkspaces(): Promise<number> {
    const entries = await readdir(this.workRoot).catch(() => [] as string[]);
    const stale = entries.filter((name) => name.startsWith(WORKSPACE_PREFIX));
    await Promise.all(
      stale.map((name) =>
        rm(join(this.workRoot, name), { recursive: true, force: true }).catch(
          () => undefined,
        ),
      ),
    );
    return stale.length;
  }

  /** Stops claiming and waits for running jobs. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== undefined) clearInterval(this.timer);
    await Promise.allSettled(this.inFlight);
  }
}
