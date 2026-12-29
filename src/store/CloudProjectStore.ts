import type { ProjectStore } from "../application/ports.js";
import { ProjectStateSchema, type ProjectState } from "../contracts/project.js";
import { guarded, isUniqueViolation, type Queryable } from "../db/pool.js";
import {
  err,
  messageOf,
  ok,
  type FdeaError,
  type Result,
} from "../domain/result.js";
import {
  contentTypeOf,
  sourceFileKey,
  sourceTextKey,
  type BlobStore,
} from "../storage/BlobStore.js";
import {
  initialProjectState,
  newProjectId,
  PROJECT_ID,
} from "./DiskProjectStore.js";

export interface CloudProjectStoreOptions {
  readonly db: Queryable;
  readonly blobs: BlobStore;
  /** Every read and write is scoped to this account. */
  readonly accountId: string;
  readonly signedUrlSeconds: number;
  readonly now?: () => Date;
}

const notFound = (id: string): FdeaError => ({
  tag: "project_not_found",
  message: `Unknown project ${id}`,
});

/**
 * Cloud delivery: project state in PostgreSQL (JSONB), source bytes in object
 * storage. A project of another account is reported as not found.
 */
export class CloudProjectStore implements ProjectStore {
  constructor(private readonly options: CloudProjectStoreOptions) {}

  private get accountId(): string {
    return this.options.accountId;
  }

  async create(input: {
    readonly name: string;
    readonly outDir: string | undefined;
    readonly skipPain: boolean;
  }): Promise<Result<ProjectState, FdeaError>> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const state = initialProjectState({
        id: newProjectId(),
        name: input.name,
        outDir: undefined,
        skipPain: input.skipPain,
        createdAt: (this.options.now?.() ?? new Date()).toISOString(),
      });
      try {
        await this.options.db.query(
          "INSERT INTO projects (id, account_id, name, state) VALUES ($1, $2, $3, $4)",
          [state.id, this.accountId, state.name, JSON.stringify(state)],
        );
        return ok(state);
      } catch (cause) {
        if (!isUniqueViolation(cause)) {
          return err({ tag: "storage_failure", message: messageOf(cause) });
        }
      }
    }
    return err({
      tag: "storage_failure",
      message: "Could not allocate a unique project id; try again.",
    });
  }

  async load(id: string): Promise<Result<ProjectState, FdeaError>> {
    if (!PROJECT_ID.test(id)) return err(notFound(id));
    const loaded = await guarded(() =>
      this.options.db.query<{ state: unknown }>(
        "SELECT state FROM projects WHERE id = $1 AND account_id = $2",
        [id, this.accountId],
      ),
    );
    if (!loaded.ok) return loaded;
    const row = loaded.value.rows[0];
    if (row === undefined) return err(notFound(id));
    const parsed = ProjectStateSchema.safeParse(row.state);
    return parsed.success
      ? ok(parsed.data)
      : err({
          tag: "storage_failure",
          message: `Project ${id} state is unreadable: ${parsed.error.message}`,
        });
  }

  async save(state: ProjectState): Promise<Result<void, FdeaError>> {
    const saved = await guarded(() =>
      this.options.db.query(
        "UPDATE projects SET state = $3, name = $4, updated_at = now() WHERE id = $1 AND account_id = $2",
        [state.id, this.accountId, JSON.stringify(state), state.name],
      ),
    );
    if (!saved.ok) return saved;
    return saved.value.rowCount === 1 ? ok(undefined) : err(notFound(state.id));
  }

  /**
   * Object keys embed the project id. The service loads the project (which
   * checks the account) before any source access; this keeps a malformed id
   * out of the key space.
   */
  private checkId(projectId: string): Result<void, FdeaError> {
    return PROJECT_ID.test(projectId)
      ? ok(undefined)
      : err(notFound(projectId));
  }

  async writeSourceText(
    projectId: string,
    sourceId: string,
    text: string,
  ): Promise<Result<void, FdeaError>> {
    const checked = this.checkId(projectId);
    if (!checked.ok) return checked;
    const key = sourceTextKey(this.accountId, projectId, sourceId);
    return guarded(() =>
      this.options.blobs.put(
        key,
        new TextEncoder().encode(text),
        contentTypeOf(key),
      ),
    );
  }

  async readSourceText(
    projectId: string,
    sourceId: string,
  ): Promise<Result<string, FdeaError>> {
    const checked = this.checkId(projectId);
    if (!checked.ok) return checked;
    const read = await guarded(() =>
      this.options.blobs.get(
        sourceTextKey(this.accountId, projectId, sourceId),
      ),
    );
    if (!read.ok) return read;
    if (read.value === undefined) {
      return err({
        tag: "source_not_found",
        message: `Unknown source ${sourceId}`,
      });
    }
    return ok(new TextDecoder().decode(read.value));
  }

  async writeSourceBinary(
    projectId: string,
    fileName: string,
    bytes: Uint8Array,
  ): Promise<Result<string, FdeaError>> {
    const checked = this.checkId(projectId);
    if (!checked.ok) return checked;
    const key = sourceFileKey(this.accountId, projectId, fileName);
    const written = await guarded(() =>
      this.options.blobs.put(key, bytes, contentTypeOf(key)),
    );
    return written.ok ? ok(key) : written;
  }

  async sourceMediaLocation(
    reference: string,
  ): Promise<Result<string, FdeaError>> {
    if (!reference.startsWith(`accounts/${this.accountId}/projects/`)) {
      return err({
        tag: "source_not_found",
        message: "The stored file belongs to another account.",
      });
    }
    return guarded(() =>
      this.options.blobs.signedUrl(reference, this.options.signedUrlSeconds),
    );
  }
}
