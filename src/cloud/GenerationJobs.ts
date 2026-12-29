import { randomBytes } from "node:crypto";
import type {
  GenerationJobStatus,
  GenerationJobView,
  GenerationQueue,
} from "../application/ports.js";
import {
  guarded,
  isoOf,
  isUniqueViolation,
  type Queryable,
} from "../db/pool.js";
import { ok, type FdeaError, type Result } from "../domain/result.js";
import type { BlobStore } from "../storage/BlobStore.js";

interface JobRow {
  readonly id: string;
  readonly project_id: string;
  readonly account_id: string;
  readonly status: GenerationJobStatus;
  readonly error: string | null;
  readonly artifact_object_key: string | null;
  readonly created_at: Date;
  readonly updated_at: Date;
}

export interface ClaimedJob {
  readonly id: string;
  readonly projectId: string;
  readonly accountId: string;
}

const COLUMNS =
  "id, project_id, account_id, status, error, artifact_object_key, created_at, updated_at";

/** The generation jobs of one account, as the service sees them. */
export class PgGenerationQueue implements GenerationQueue {
  constructor(
    private readonly options: {
      readonly db: Queryable;
      readonly blobs: BlobStore;
      readonly accountId: string;
      readonly signedUrlSeconds: number;
      /** Wakes the worker after a job is queued. */
      readonly notify: () => void;
      readonly now?: () => Date;
    },
  ) {}

  private async view(row: JobRow): Promise<GenerationJobView> {
    const ready =
      row.status === "succeeded" && row.artifact_object_key !== null;
    const url = ready
      ? await this.options.blobs.signedUrl(
          row.artifact_object_key ?? "",
          this.options.signedUrlSeconds,
        )
      : undefined;
    const now = this.options.now?.() ?? new Date();
    return {
      job_id: row.id,
      status: row.status,
      error: row.error ?? undefined,
      artifact_url: url,
      artifact_url_expires_at: ready
        ? new Date(
            now.getTime() + this.options.signedUrlSeconds * 1000,
          ).toISOString()
        : undefined,
      created_at: isoOf(row.created_at),
      updated_at: isoOf(row.updated_at),
    };
  }

  private async pending(projectId: string): Promise<JobRow | undefined> {
    return (
      await this.options.db.query<JobRow>(
        `SELECT ${COLUMNS} FROM generation_jobs
         WHERE project_id = $1 AND account_id = $2 AND status IN ('queued', 'running')`,
        [projectId, this.options.accountId],
      )
    ).rows[0];
  }

  async enqueue(
    projectId: string,
  ): Promise<Result<GenerationJobView, FdeaError>> {
    return guarded(async () => {
      const existing = await this.pending(projectId);
      if (existing !== undefined) return this.view(existing);
      try {
        const inserted = (
          await this.options.db.query<JobRow>(
            `INSERT INTO generation_jobs (id, project_id, account_id, status)
             VALUES ($1, $2, $3, 'queued') RETURNING ${COLUMNS}`,
            [
              `job_${randomBytes(6).toString("hex")}`,
              projectId,
              this.options.accountId,
            ],
          )
        ).rows[0];
        if (inserted === undefined) throw new Error("The job was not queued.");
        this.options.notify();
        return this.view(inserted);
      } catch (cause) {
        // A concurrent call queued the project's job first.
        if (!isUniqueViolation(cause)) throw cause;
        const raced = await this.pending(projectId);
        if (raced === undefined) throw cause;
        return this.view(raced);
      }
    });
  }

  async latest(
    projectId: string,
  ): Promise<Result<GenerationJobView | undefined, FdeaError>> {
    const found = await guarded(
      async () =>
        (
          await this.options.db.query<JobRow>(
            `SELECT ${COLUMNS} FROM generation_jobs
             WHERE project_id = $1 AND account_id = $2
             ORDER BY created_at DESC LIMIT 1`,
            [projectId, this.options.accountId],
          )
        ).rows[0],
    );
    if (!found.ok) return found;
    if (found.value === undefined) return ok(undefined);
    const row = found.value;
    return guarded(() => this.view(row));
  }
}

/**
 * Worker-side job transitions, across accounts. One job runs per account at a
 * time: a unique index rejects a second running job of the same account.
 */
export class JobLedger {
  constructor(private readonly db: Queryable) {}

  /** Fails jobs left running by a previous process. */
  async failInterrupted(): Promise<number> {
    const result = await this.db.query(
      `UPDATE generation_jobs
       SET status = 'failed', error = 'Interrupted by a server restart. Call generate_application again.', updated_at = now()
       WHERE status = 'running'`,
    );
    return result.rowCount ?? 0;
  }

  /** Marks the oldest runnable queued job as running and returns it. */
  async claim(): Promise<ClaimedJob | undefined> {
    try {
      const row = (
        await this.db.query<{
          id: string;
          project_id: string;
          account_id: string;
        }>(
          `UPDATE generation_jobs SET status = 'running', updated_at = now()
           WHERE id = (
             SELECT j.id FROM generation_jobs j
             WHERE j.status = 'queued'
               AND NOT EXISTS (
                 SELECT 1 FROM generation_jobs r
                 WHERE r.account_id = j.account_id AND r.status = 'running'
               )
             ORDER BY j.created_at
             LIMIT 1
             FOR UPDATE SKIP LOCKED
           )
           RETURNING id, project_id, account_id`,
        )
      ).rows[0];
      return row === undefined
        ? undefined
        : { id: row.id, projectId: row.project_id, accountId: row.account_id };
    } catch (cause) {
      // Another claim started this account's job first; try again later.
      if (isUniqueViolation(cause)) return undefined;
      throw cause;
    }
  }

  async succeed(jobId: string, artifactObjectKey: string): Promise<void> {
    await this.db.query(
      `UPDATE generation_jobs
       SET status = 'succeeded', artifact_object_key = $2, error = NULL, updated_at = now()
       WHERE id = $1`,
      [jobId, artifactObjectKey],
    );
  }

  async fail(jobId: string, error: string): Promise<void> {
    await this.db.query(
      `UPDATE generation_jobs SET status = 'failed', error = $2, updated_at = now()
       WHERE id = $1`,
      [jobId, error.slice(0, 8000)],
    );
  }
}
