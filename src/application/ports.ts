import type { MockData } from "../contracts/mockData.js";
import type { ProcessModel } from "../contracts/processModel.js";
import type {
  DesignSpec,
  Fidelity,
  GenerationResult,
  ProjectState,
  Stack,
  UiBacklogItem,
} from "../contracts/project.js";
import type { FdeaError, Result } from "../domain/result.js";

export interface GenerationInput {
  readonly projectName: string;
  readonly outDir: string;
  readonly model: ProcessModel;
  readonly fidelity: Fidelity;
  readonly stack: Stack;
  readonly rbac: boolean;
  readonly mcp: boolean;
  readonly deployment: "cloud" | "local" | "none";
  readonly design: DesignSpec;
  /** Present for prototypes: the records the generated application ships with. */
  readonly mockData: MockData | undefined;
  /** ROADMAP.md: the implementation plan the agent follows after generation. */
  readonly roadmap: string;
}

export interface ApplicationGenerator {
  generate(
    input: GenerationInput,
  ): Promise<Result<GenerationResult, FdeaError>>;
  /** The pages the agent must build, as UI.md lists them, without generating. */
  backlog(model: ProcessModel, stack: Stack): readonly UiBacklogItem[];
}

/**
 * Project state and source bytes. The local store keeps them on disk; the
 * cloud store keeps state in PostgreSQL and bytes in object storage, scoped to
 * one account.
 */
export interface ProjectStore {
  create(input: {
    readonly name: string;
    readonly outDir: string | undefined;
    readonly skipPain: boolean;
  }): Promise<Result<ProjectState, FdeaError>>;
  load(id: string): Promise<Result<ProjectState, FdeaError>>;
  save(state: ProjectState): Promise<Result<void, FdeaError>>;
  writeSourceText(
    projectId: string,
    sourceId: string,
    text: string,
  ): Promise<Result<void, FdeaError>>;
  readSourceText(
    projectId: string,
    sourceId: string,
  ): Promise<Result<string, FdeaError>>;
  /**
   * Stores a source file and returns the reference kept in the source
   * metadata: a path on disk, or an object key.
   */
  writeSourceBinary(
    projectId: string,
    fileName: string,
    bytes: Uint8Array,
  ): Promise<Result<string, FdeaError>>;
  /** Where an agent can open a stored source file: the path, or a signed URL. */
  sourceMediaLocation(reference: string): Promise<Result<string, FdeaError>>;
}

export const GENERATION_JOB_STATUSES = [
  "queued",
  "running",
  "succeeded",
  "failed",
] as const;

export type GenerationJobStatus = (typeof GENERATION_JOB_STATUSES)[number];

export interface GenerationJobView {
  readonly job_id: string;
  readonly status: GenerationJobStatus;
  readonly error: string | undefined;
  /** Signed download URL of the zip archive, once the job succeeded. */
  readonly artifact_url: string | undefined;
  readonly artifact_url_expires_at: string | undefined;
  readonly created_at: string;
  readonly updated_at: string;
}

/** Cloud delivery: generation runs as an asynchronous job. */
export interface GenerationQueue {
  /** Queues a job, or returns the job already queued or running for the project. */
  enqueue(projectId: string): Promise<Result<GenerationJobView, FdeaError>>;
  latest(
    projectId: string,
  ): Promise<Result<GenerationJobView | undefined, FdeaError>>;
}

/** Cloud delivery: packs a generated directory into a downloadable archive. */
export interface ArtifactPackager {
  pack(input: {
    readonly directory: string;
    readonly projectId: string;
    readonly jobId: string;
  }): Promise<Result<{ readonly objectKey: string }, FdeaError>>;
}

export type Delivery =
  | { readonly mode: "local" }
  | {
      readonly mode: "cloud";
      readonly queue: GenerationQueue;
      readonly packager: ArtifactPackager;
    };
