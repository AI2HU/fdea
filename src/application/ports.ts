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
import type { OutlineEntry } from "../process/outline.js";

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

/** The tools whose decision belongs to the user. */
export type ApprovalTool = "approve_database_schema" | "approve_access_matrix";

export interface ApprovalQuestion {
  readonly tool: ApprovalTool;
  readonly project_id: string;
  readonly question: string;
  /** Exactly what is being approved. */
  readonly details: readonly OutlineEntry[];
}

export type UserReply =
  | { readonly decision: "approved" | "rejected" }
  /** No answer came. `instead` says how to approve if no question was shown. */
  | { readonly decision: "unanswered"; readonly instead?: string }
  /** The adapter cannot reach the user; `instead` says how to approve. */
  | { readonly decision: "unreachable"; readonly instead: string };

/**
 * Reaches the person, never the agent. The local MCP server asks through the
 * client's own dialog (elicitation), the CLI through a terminal. The user of a
 * cloud server is `unreachable` here: they decide later, on a web page.
 */
export interface UserChannel {
  ask(question: ApprovalQuestion): Promise<UserReply>;
}
