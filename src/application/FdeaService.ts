import { createHash } from "node:crypto";
import { isAbsolute, join } from "node:path";
import type { MockData } from "../contracts/mockData.js";
import type { OpportunityMap } from "../contracts/opportunityMap.js";
import type { ProcessModel } from "../contracts/processModel.js";
import type {
  DesignSpec,
  Fidelity,
  GenerationResult,
  SourceMeta,
  SourceRole,
  Stack,
  SubmittedDesign,
} from "../contracts/project.js";
import type { ProjectState } from "../contracts/project.js";
import { err, ok, type FdeaError, type Result } from "../domain/result.js";
import {
  ingest,
  type Fetcher,
  type OcrPort,
  type SourceInput,
} from "../ingestion/index.js";
import { resolveDesign } from "../design/infer.js";
import { buildAccessMatrixPreview, outlineAccess } from "../process/access.js";
import {
  ACCESS_CLARIFICATION_ID,
  DEPLOYMENT_CLARIFICATION_ID,
  FIDELITY_CLARIFICATION_ID,
  MCP_CLARIFICATION_ID,
  RBAC_CLARIFICATION_ID,
  SCHEMA_CLARIFICATION_ID,
  SCOPE_CLARIFICATION_ID,
  STACK_CLARIFICATION_ID,
  deriveClarifications,
  lacksDatabase,
  readinessBlockers,
  updateDirectives,
  type Clarification,
} from "../process/clarifications.js";
import {
  isScopeSelected,
  opportunityEvidence,
  opportunityIntegrityIssues,
  priorityAnswerOf,
  rankOpportunities,
  rankingSummary,
  selectedOpportunity,
} from "../process/opportunity.js";
import { mockDataIssues } from "../process/mockData.js";
import { kebabCase, singleLine } from "../process/naming.js";
import {
  buildDatabaseSchemaPreview,
  outlineSchema,
} from "../process/schemaPreview.js";
import {
  ACCESS_REJECTED,
  SCHEMA_REJECTED,
  accessDigest,
  accessStatus,
  schemaDigest,
  schemaStatus,
  type ApprovalStatus,
} from "../process/approvals.js";
import {
  evidenceVerifier,
  unverifiedQuotes,
  type EvidenceTarget,
  type EvidenceVerifier,
  type UnverifiedQuote,
} from "../process/evidence.js";
import { integrityIssues, modelEvidence } from "../process/validate.js";
import type {
  ApplicationGenerator,
  ApprovalQuestion,
  ApprovalTool,
  Delivery,
  GenerationInput,
  GenerationJobView,
  ProjectStore,
  UserChannel,
} from "./ports.js";
import {
  buildImplementationPlan,
  renderRoadmap,
  verificationFailed,
  type ArtifactVerification,
  type ImplementationPlan,
  type PlanArtifact,
  type PlanDirectives,
} from "./roadmap.js";

/**
 * The checks of the last generation: locally, of the application in out_dir;
 * on the cloud server, only when that generation produced the given job.
 */
const verificationOf = (
  state: ProjectState,
  jobId?: string,
): { verification?: ArtifactVerification } => {
  const generation = state.generation;
  if (generation === undefined) return {};
  if (jobId !== undefined && generation.artifact?.job_id !== jobId) return {};
  const { typecheck, build } = generation.verification;
  return { verification: { typecheck, build } };
};

export interface FdeaServiceDeps {
  readonly store: ProjectStore;
  readonly ocr: OcrPort;
  readonly generator: ApplicationGenerator;
  readonly fetch?: Fetcher | undefined;
  readonly now?: () => Date;
  /** local (default): generate into out_dir. cloud: queue a job that delivers a zip. */
  readonly delivery?: Delivery | undefined;
}

type ReadyGeneration = Omit<GenerationInput, "outDir" | "roadmap"> & {
  readonly directives: PlanDirectives;
};

const mockHint = (state: ProjectState): string =>
  state.directives.fidelity === "prototype" && state.mock_data === undefined
    ? "Derive mock data for every entity from the context of the sources and call submit_mock_data. "
    : "";

const IMAGE_EXTENSIONS: Record<string, string> = {
  png: "png",
  jpeg: "jpg",
  webp: "webp",
  gif: "gif",
};

export interface SourceSummary {
  readonly id: string;
  readonly kind: SourceMeta["kind"];
  readonly role: SourceRole;
  readonly name: string;
  readonly origin: SourceMeta["origin"];
  readonly text_chars: number;
  /** Local delivery: path of the stored image. */
  readonly stored_path?: string | undefined;
  /** Cloud delivery: signed URL of the stored image. */
  readonly media_url?: string | undefined;
  /** Paths (local) or signed URLs (cloud) of images embedded in the document. */
  readonly embedded_images: readonly string[];
  readonly limitations: readonly string[];
}

/** Accepted evidence about an image, for the user to check against the image. */
export interface UnverifiedEvidence extends UnverifiedQuote {
  readonly source_name: string;
  /** Path (local) or signed URL (cloud) of the image. */
  readonly image?: string | undefined;
}

export interface ApprovalOutcome {
  readonly approved: boolean;
  readonly model_seq: number;
  readonly open_clarifications: readonly Clarification[];
  readonly next: string;
}

interface ApprovalSpec {
  readonly clarificationId: string;
  readonly key: "schema_decision" | "access_decision";
  readonly whenRejected: string;
  readonly subject: (state: ProjectState) => Result<
    Pick<ApprovalQuestion, "question" | "details"> & {
      readonly digest: string;
    },
    FdeaError
  >;
}

const unverifiedHint = (evidence: readonly UnverifiedEvidence[]): string =>
  evidence.length === 0
    ? ""
    : "Show the user every item of unverified_evidence with its image: you read it in an image and FDEA cannot check it. Correct and resubmit what they say is wrong. ";

export class FdeaService {
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly delivery: Delivery;

  constructor(private readonly deps: FdeaServiceDeps) {
    this.delivery = deps.delivery ?? { mode: "local" };
  }

  private async summarize(
    source: SourceMeta,
  ): Promise<Result<SourceSummary, FdeaError>> {
    const base = {
      id: source.id,
      kind: source.kind,
      role: source.role,
      name: source.name,
      origin: source.origin,
      text_chars: source.text_chars,
      limitations: source.limitations,
    };
    if (this.delivery.mode === "local") {
      return ok({
        ...base,
        stored_path: source.stored_path,
        embedded_images: source.embedded_images,
      });
    }
    const embedded: string[] = [];
    for (const reference of source.embedded_images) {
      const located = await this.deps.store.sourceMediaLocation(reference);
      if (!located.ok) return located;
      embedded.push(located.value);
    }
    if (source.stored_path === undefined) {
      return ok({ ...base, embedded_images: embedded });
    }
    const media = await this.deps.store.sourceMediaLocation(source.stored_path);
    if (!media.ok) return media;
    return ok({ ...base, media_url: media.value, embedded_images: embedded });
  }

  private timestamp(): string {
    return (this.deps.now?.() ?? new Date()).toISOString();
  }

  private async withProject<T>(
    projectId: string,
    work: (state: ProjectState) => Promise<Result<T, FdeaError>>,
  ): Promise<Result<T, FdeaError>> {
    const previous = this.locks.get(projectId) ?? Promise.resolve();
    const run = previous.then(async () => {
      const loaded = await this.deps.store.load(projectId);
      return loaded.ok ? work(loaded.value) : loaded;
    });
    const settled = run.catch(() => undefined);
    this.locks.set(projectId, settled);
    void settled.then(() => {
      if (this.locks.get(projectId) === settled) this.locks.delete(projectId);
    });
    return run;
  }

  private async commit<T>(
    state: ProjectState,
    value: T,
  ): Promise<Result<T, FdeaError>> {
    const saved = await this.deps.store.save(state);
    return saved.ok ? ok(value) : saved;
  }

  async createProject(input: {
    name: string;
    out_dir?: string | undefined;
    skip_pain?: boolean | undefined;
  }): Promise<
    Result<
      {
        project_id: string;
        name: string;
        delivery: Delivery["mode"];
        out_dir?: string;
        skip_pain: boolean;
        next: string;
      },
      FdeaError
    >
  > {
    const local = this.delivery.mode === "local";
    if (local && (input.out_dir === undefined || !isAbsolute(input.out_dir))) {
      return err({
        tag: "invalid_input",
        message: "out_dir must be an absolute path.",
      });
    }
    const skipPain = input.skip_pain === true;
    const created = await this.deps.store.create({
      name: input.name,
      outDir: local ? input.out_dir : undefined,
      skipPain,
    });
    if (!created.ok) return created;
    return ok({
      project_id: created.value.id,
      name: created.value.name,
      delivery: this.delivery.mode,
      ...(created.value.out_dir === undefined
        ? {}
        : { out_dir: created.value.out_dir }),
      skip_pain: created.value.skip_pain,
      next: skipPain
        ? "Ingest the documentation with ingest_source, read it, then submit_process_model for everything those sources ask to build, as asked. Do not analyze pains or submit an opportunity map."
        : "Ingest the process documentation with ingest_source, then submit_opportunity_map before modeling.",
    });
  }

  private painAnalysisSkipped(state: ProjectState): FdeaError | undefined {
    if (!state.skip_pain) return undefined;
    return {
      tag: "invalid_input",
      message:
        "This project skips pain analysis. Submit a process model for what the sources ask to build.",
    };
  }

  async ingestSource(input: {
    project_id: string;
    url?: string | undefined;
    path?: string | undefined;
    inline?:
      | {
          name: string;
          text?: string | undefined;
          base64?: string | undefined;
          media_type?: string | undefined;
        }
      | undefined;
    role?: SourceRole | undefined;
  }): Promise<Result<SourceSummary & { preview: string }, FdeaError>> {
    const given = [input.url, input.path, input.inline].filter(
      (value) => value !== undefined,
    );
    if (given.length !== 1) {
      return err({
        tag: "invalid_input",
        message: "Provide exactly one of url, path or inline.",
      });
    }
    if (this.delivery.mode === "cloud" && input.path !== undefined) {
      return err({
        tag: "invalid_input",
        message:
          "The cloud server cannot read local paths. Send the file as inline (name, base64, media_type) or as a url.",
      });
    }
    const source: SourceInput =
      input.url !== undefined
        ? { kind: "url", url: input.url }
        : input.path !== undefined
          ? { kind: "path", path: input.path }
          : {
              kind: "inline",
              name: input.inline?.name ?? "inline",
              text: input.inline?.text,
              base64: input.inline?.base64,
              mediaType: input.inline?.media_type,
            };
    const role = input.role ?? "process";
    return this.withProject(input.project_id, async (state) => {
      const ingested = await ingest(source, role, {
        ocr: this.deps.ocr,
        fetch: this.deps.fetch,
      });
      if (!ingested.ok) return ingested;
      const { loaded, extraction } = ingested.value;
      const sha256 = createHash("sha256").update(loaded.bytes).digest("hex");
      const duplicate = state.sources.find(
        (existing) => existing.sha256 === sha256 && existing.role === role,
      );
      if (duplicate !== undefined) {
        const summary = await this.summarize(duplicate);
        if (!summary.ok) return summary;
        return ok({ ...summary.value, preview: "(already ingested)" });
      }
      const id = `src_${String(state.sources.length + 1).padStart(2, "0")}_${sha256.slice(0, 6)}`;

      const stored: string[] = [];
      let storedPath: string | undefined;
      const keep = async (
        fileName: string,
        bytes: Uint8Array,
      ): Promise<Result<string, FdeaError>> =>
        this.deps.store.writeSourceBinary(state.id, fileName, bytes);
      if (extraction.image !== undefined) {
        const extension =
          IMAGE_EXTENSIONS[extraction.image.facts.format] ?? "img";
        const written = await keep(
          `${id}.${extension}`,
          extraction.image.bytes,
        );
        if (!written.ok) return written;
        storedPath = written.value;
      }
      for (const [index, image] of extraction.embeddedImages.entries()) {
        const extension = IMAGE_EXTENSIONS[image.facts.format] ?? "img";
        const written = await keep(
          `${id}.image-${index + 1}.${extension}`,
          image.bytes,
        );
        if (!written.ok) return written;
        stored.push(written.value);
      }
      const textParts = [extraction.text];
      for (const [index, image] of extraction.embeddedImages.entries()) {
        if (image.ocrText !== "") {
          textParts.push(
            `[text recognized in image ${index + 1}]\n${image.ocrText}`,
          );
        }
      }
      const text = textParts.filter((part) => part !== "").join("\n\n");
      const textWritten = await this.deps.store.writeSourceText(
        state.id,
        id,
        text,
      );
      if (!textWritten.ok) return textWritten;

      const meta: SourceMeta = {
        id,
        kind: extraction.kind,
        role,
        name: loaded.name,
        origin: loaded.origin,
        sha256,
        bytes: loaded.bytes.byteLength,
        text_chars: text.length,
        ...(storedPath === undefined ? {} : { stored_path: storedPath }),
        ...(extraction.image === undefined
          ? {}
          : {
              image: {
                width: extraction.image.facts.width,
                height: extraction.image.facts.height,
                format: extraction.image.facts.format,
              },
            }),
        embedded_images: stored,
        design_cues: extraction.designCues,
        limitations: [...extraction.limitations],
        ingested_at: this.timestamp(),
      };
      const next: ProjectState = {
        ...state,
        sources: [...state.sources, meta],
      };
      const summary = await this.summarize(meta);
      if (!summary.ok) return summary;
      return this.commit(next, {
        ...summary.value,
        preview: text.slice(0, 600),
      });
    });
  }

  async listSources(input: {
    project_id: string;
  }): Promise<Result<{ sources: SourceSummary[] }, FdeaError>> {
    return this.withProject(input.project_id, async (state) => {
      const sources: SourceSummary[] = [];
      for (const source of state.sources) {
        const summary = await this.summarize(source);
        if (!summary.ok) return summary;
        sources.push(summary.value);
      }
      return ok({ sources });
    });
  }

  async readSource(input: {
    project_id: string;
    source_id: string;
    offset?: number | undefined;
    limit?: number | undefined;
  }): Promise<
    Result<
      {
        source_id: string;
        offset: number;
        returned: number;
        total: number;
        text: string;
        truncated: boolean;
      },
      FdeaError
    >
  > {
    return this.withProject(input.project_id, async (state) => {
      if (!state.sources.some((source) => source.id === input.source_id)) {
        return err({
          tag: "source_not_found",
          message: `Unknown source ${input.source_id}`,
        });
      }
      const text = await this.deps.store.readSourceText(
        state.id,
        input.source_id,
      );
      if (!text.ok) return text;
      const offset = input.offset ?? 0;
      const limit = input.limit ?? 20_000;
      const slice = text.value.slice(offset, offset + limit);
      return ok({
        source_id: input.source_id,
        offset,
        returned: slice.length,
        total: text.value.length,
        text: slice,
        truncated: offset + slice.length < text.value.length,
      });
    });
  }

  private async evidenceVerifier(
    state: ProjectState,
    sources: readonly SourceMeta[] = state.sources,
  ): Promise<Result<EvidenceVerifier, FdeaError>> {
    const texts = new Map<string, string>();
    for (const source of sources) {
      const text = await this.deps.store.readSourceText(state.id, source.id);
      if (!text.ok) return text;
      texts.set(source.id, text.value);
    }
    const imageSources = new Set(
      sources
        .filter((source) => source.kind === "image")
        .map((source) => source.id),
    );
    return ok(evidenceVerifier(texts, imageSources));
  }

  private async unverifiedEvidence(
    state: ProjectState,
    targets: readonly EvidenceTarget[],
  ): Promise<Result<UnverifiedEvidence[], FdeaError>> {
    const images = state.sources.filter((source) => source.kind === "image");
    // Only evidence about images can be unverified: the other texts stay unread.
    const verifier = await this.evidenceVerifier(state, images);
    if (!verifier.ok) return verifier;
    const found: UnverifiedEvidence[] = [];
    for (const item of unverifiedQuotes(targets, verifier.value)) {
      const source = images.find((image) => image.id === item.source_id);
      if (source === undefined) continue;
      const summary = await this.summarize(source);
      if (!summary.ok) return summary;
      found.push({
        ...item,
        source_name: source.name,
        image: summary.value.media_url ?? summary.value.stored_path,
      });
    }
    return ok(found);
  }

  async submitOpportunityMap(input: {
    project_id: string;
    map: OpportunityMap;
  }): Promise<
    Result<
      {
        summary: Record<string, number>;
        ranking_summary: string;
        unverified_evidence: UnverifiedEvidence[];
        open_clarifications: Clarification[];
        next: string;
      },
      FdeaError
    >
  > {
    return this.withProject(input.project_id, async (state) => {
      const skipped = this.painAnalysisSkipped(state);
      if (skipped !== undefined) return err(skipped);
      if (
        state.sources.filter((source) => source.role === "process").length === 0
      ) {
        return err({
          tag: "not_ready",
          message:
            "Ingest at least one process source before submitting opportunities.",
          blockers: readinessBlockers(state),
        });
      }
      const verifier = await this.evidenceVerifier(state);
      if (!verifier.ok) return verifier;
      const issues = opportunityIntegrityIssues(input.map, verifier.value);
      if (issues.length > 0) {
        return err({
          tag: "invalid_opportunity_map",
          message: `The opportunity map has ${issues.length} problem(s). Fix them and resubmit.`,
          issues,
        });
      }
      const unverified = await this.unverifiedEvidence(
        state,
        opportunityEvidence(input.map),
      );
      if (!unverified.ok) return unverified;
      const seq = state.seq + 1;
      const next: ProjectState = {
        ...state,
        seq,
        opportunity_map: input.map,
        opportunity_seq: seq,
        scope_selection: undefined,
        model: undefined,
        schema_decision: undefined,
        access_decision: undefined,
      };
      const ranked = rankOpportunities(next);
      const open = deriveClarifications(next).filter(
        (item) => item.status === "open",
      );
      return this.commit(next, {
        summary: {
          opportunities: input.map.opportunities.length,
          open_clarifications: open.length,
        },
        ranking_summary: rankingSummary(ranked, unverified.value),
        unverified_evidence: unverified.value,
        open_clarifications: open,
        next: `${unverifiedHint(unverified.value)}Ask the user each value:priority clarification, then show ranking_summary / get_opportunity_ranking and call select_opportunity with their choice.`,
      });
    });
  }

  async getOpportunityRanking(input: { project_id: string }): Promise<
    Result<
      {
        ranking: ReturnType<typeof rankOpportunities>;
        summary: string;
        unverified_evidence: UnverifiedEvidence[];
        selected_opportunity_id: string | null;
        open_clarifications: Clarification[];
        next: string;
      },
      FdeaError
    >
  > {
    return this.withProject(input.project_id, async (state) => {
      const skipped = this.painAnalysisSkipped(state);
      if (skipped !== undefined) return err(skipped);
      if (state.opportunity_map === undefined) {
        return err({
          tag: "not_ready",
          message: "Submit an opportunity map before requesting a ranking.",
          blockers: readinessBlockers(state),
        });
      }
      const unverified = await this.unverifiedEvidence(
        state,
        opportunityEvidence(state.opportunity_map),
      );
      if (!unverified.ok) return unverified;
      const ranking = rankOpportunities(state);
      const open = deriveClarifications(state).filter(
        (item) =>
          item.status === "open" &&
          (item.kind === "value_priority" || item.kind === "directive_scope"),
      );
      return ok({
        ranking,
        summary: rankingSummary(ranking, unverified.value),
        unverified_evidence: unverified.value,
        selected_opportunity_id: state.scope_selection?.opportunity_id ?? null,
        open_clarifications: open,
        next: isScopeSelected(state)
          ? "Scope is selected. Submit a process model scoped to that opportunity."
          : open.some((item) => item.kind === "value_priority")
            ? "Ask the user each open value:priority clarification, then call get_opportunity_ranking again and select_opportunity."
            : "Show summary to the user and call select_opportunity with their chosen opportunity_id.",
      });
    });
  }

  async selectOpportunity(input: {
    project_id: string;
    opportunity_id: string;
  }): Promise<
    Result<
      {
        selected: NonNullable<ReturnType<typeof selectedOpportunity>>;
        open_clarifications: Clarification[];
        next: string;
      },
      FdeaError
    >
  > {
    return this.withProject(input.project_id, async (state) => {
      const skipped = this.painAnalysisSkipped(state);
      if (skipped !== undefined) return err(skipped);
      if (state.opportunity_map === undefined) {
        return err({
          tag: "not_ready",
          message: "Submit an opportunity map before selecting a scope.",
          blockers: readinessBlockers(state),
        });
      }
      const openPriorities = deriveClarifications(state).filter(
        (item) => item.status === "open" && item.kind === "value_priority",
      );
      if (openPriorities.length > 0) {
        return err({
          tag: "not_ready",
          message:
            "Answer every value:priority clarification before selecting the build scope.",
          blockers: openPriorities.map(
            (item) => `Open clarification ${item.id}: ${item.question}`,
          ),
        });
      }
      const opportunity = state.opportunity_map.opportunities.find(
        (item) => item.id === input.opportunity_id,
      );
      if (opportunity === undefined) {
        return err({
          tag: "invalid_input",
          message: `Unknown opportunity ${input.opportunity_id}`,
          issues: state.opportunity_map.opportunities.map((item) => item.id),
        });
      }
      const seq = state.seq + 1;
      const next: ProjectState = {
        ...state,
        seq,
        scope_selection: {
          opportunity_id: opportunity.id,
          opportunity_seq: state.opportunity_seq,
          selected_at: this.timestamp(),
        },
        answers: [
          ...state.answers,
          {
            clarification_id: SCOPE_CLARIFICATION_ID,
            answer: opportunity.id,
            seq,
          },
        ],
        model: undefined,
        schema_decision: undefined,
        access_decision: undefined,
      };
      const open = deriveClarifications(next).filter(
        (item) => item.status === "open",
      );
      return this.commit(next, {
        selected: opportunity,
        open_clarifications: open,
        next: `Scope is "${opportunity.title}". Submit a process model that implements only this opportunity; put everything else in unknowns.`,
      });
    });
  }

  async getProcessModel(input: { project_id: string }): Promise<
    Result<
      {
        model: ProcessModel | null;
        unverified_evidence: UnverifiedEvidence[];
        clarifications: Clarification[];
      },
      FdeaError
    >
  > {
    return this.withProject(input.project_id, async (state) => {
      const unverified = await this.unverifiedEvidence(
        state,
        state.model === undefined ? [] : modelEvidence(state.model),
      );
      if (!unverified.ok) return unverified;
      return ok({
        model: state.model ?? null,
        unverified_evidence: unverified.value,
        clarifications: deriveClarifications(state),
      });
    });
  }

  async submitProcessModel(input: {
    project_id: string;
    model: ProcessModel;
  }): Promise<
    Result<
      {
        summary: Record<string, number>;
        unverified_evidence: UnverifiedEvidence[];
        open_clarifications: Clarification[];
        next: string;
      },
      FdeaError
    >
  > {
    return this.withProject(input.project_id, async (state) => {
      if (!state.skip_pain && !isScopeSelected(state)) {
        return err({
          tag: "not_ready",
          message:
            "Select a build opportunity before submitting the process model.",
          blockers: readinessBlockers(state),
        });
      }
      const verifier = await this.evidenceVerifier(state);
      if (!verifier.ok) return verifier;
      const issues = integrityIssues(input.model, verifier.value);
      if (issues.length > 0) {
        return err({
          tag: "invalid_process_model",
          message: `The process model has ${issues.length} problem(s). Fix them and resubmit.`,
          issues,
        });
      }
      const unverified = await this.unverifiedEvidence(
        state,
        modelEvidence(input.model),
      );
      if (!unverified.ok) return unverified;
      const seq = state.seq + 1;
      const next: ProjectState = {
        ...state,
        seq,
        model: input.model,
        model_seq: seq,
        mock_data:
          state.mock_data !== undefined &&
          mockDataIssues(input.model, state.mock_data).length === 0
            ? state.mock_data
            : undefined,
        schema_decision: undefined,
        access_decision: undefined,
      };
      const open = deriveClarifications(next).filter(
        (item) => item.status === "open",
      );
      const schema = buildDatabaseSchemaPreview(
        input.model,
        next.directives.rbac,
      );
      const selected = selectedOpportunity(state);
      return this.commit(next, {
        summary: {
          actors: input.model.actors.length,
          entities: input.model.entities.length,
          steps: input.model.steps.length,
          open_clarifications: open.length,
          tables: schema.tables.length,
        },
        unverified_evidence: unverified.value,
        open_clarifications: open,
        database_schema: schema,
        selected_opportunity_id: selected?.id,
        next: `${unverifiedHint(unverified.value)}${mockHint(next)}${
          open.length === 0
            ? lacksDatabase(next)
              ? "Check project_status, then generate_application."
              : "Show database_schema.summary to the user (Mermaid ER diagram plus table detail), then call approve_database_schema, which asks them to approve it."
            : lacksDatabase(next)
              ? "Ask the user each open clarification."
              : "Ask the user each open clarification. For directive:schema, call get_database_schema and show the Mermaid summary before approve_database_schema. For directive:access, call get_access_matrix and show who can do what before approve_access_matrix."
        }`,
      });
    });
  }

  async submitMockData(input: {
    project_id: string;
    mock_data: MockData;
  }): Promise<
    Result<{ entities: number; rows: number; next: string }, FdeaError>
  > {
    return this.withProject(input.project_id, async (state) => {
      if (state.model === undefined) {
        return err({
          tag: "not_ready",
          message: "Submit a process model before the mock data.",
          blockers: readinessBlockers(state),
        });
      }
      if (state.directives.fidelity === "foundation") {
        return err({
          tag: "invalid_input",
          message:
            "Mock data applies to prototypes. A foundation ships with real data only.",
        });
      }
      const issues = mockDataIssues(state.model, input.mock_data);
      if (issues.length > 0) {
        return err({
          tag: "invalid_input",
          message: `The mock data has ${issues.length} problem(s). Fix them and resubmit.`,
          issues,
        });
      }
      const seq = state.seq + 1;
      return this.commit(
        { ...state, seq, mock_data: input.mock_data },
        {
          entities: input.mock_data.entities.length,
          rows: input.mock_data.entities.reduce(
            (total, entity) => total + entity.rows.length,
            0,
          ),
          next: "Check project_status, then generate_application.",
        },
      );
    });
  }

  async listClarifications(input: {
    project_id: string;
  }): Promise<
    Result<{ clarifications: Clarification[]; open: number }, FdeaError>
  > {
    return this.withProject(input.project_id, async (state) => {
      const clarifications = deriveClarifications(state);
      return ok({
        clarifications,
        open: clarifications.filter((item) => item.status === "open").length,
      });
    });
  }

  async answerClarifications(input: {
    project_id: string;
    answers: ReadonlyArray<{ id: string; answer: string }>;
  }): Promise<
    Result<
      { recorded: number; open_clarifications: Clarification[]; next: string },
      FdeaError
    >
  > {
    return this.withProject(input.project_id, async (state) => {
      const issues: string[] = [];
      let directives = state.directives;
      let touchesModel = false;
      for (const { id, answer } of input.answers) {
        const known = deriveClarifications({ ...state, directives }).some(
          (item) => item.id === id,
        );
        if (!known) {
          issues.push(`Unknown clarification ${id}`);
          continue;
        }
        const value = answer.trim().toLowerCase();
        if (id === FIDELITY_CLARIFICATION_ID) {
          if (value === "foundation" || value === "prototype")
            directives = updateDirectives(directives, { fidelity: value });
          else issues.push(`${id}: answer foundation or prototype`);
        } else if (id === STACK_CLARIFICATION_ID) {
          if (value === "fullstack" || value === "static")
            directives = updateDirectives(directives, { stack: value });
          else issues.push(`${id}: answer fullstack or static`);
        } else if (id === RBAC_CLARIFICATION_ID) {
          if (["true", "yes"].includes(value))
            directives = updateDirectives(directives, { rbac: true });
          else if (["false", "no"].includes(value))
            directives = updateDirectives(directives, { rbac: false });
          else issues.push(`${id}: answer true or false`);
        } else if (id === MCP_CLARIFICATION_ID) {
          if (["true", "yes"].includes(value))
            directives = updateDirectives(directives, { mcp: true });
          else if (["false", "no"].includes(value))
            directives = updateDirectives(directives, { mcp: false });
          else issues.push(`${id}: answer true or false`);
        } else if (id === DEPLOYMENT_CLARIFICATION_ID) {
          if (value === "cloud" || value === "local")
            directives = updateDirectives(directives, { deployment: value });
          else issues.push(`${id}: answer cloud or local`);
        } else if (id === SCHEMA_CLARIFICATION_ID) {
          issues.push(
            `${id}: use approve_database_schema after showing get_database_schema to the user`,
          );
        } else if (id === ACCESS_CLARIFICATION_ID) {
          issues.push(
            `${id}: use approve_access_matrix after showing get_access_matrix to the user`,
          );
        } else if (id === SCOPE_CLARIFICATION_ID) {
          issues.push(
            `${id}: use select_opportunity after showing get_opportunity_ranking to the user`,
          );
        } else if (id.startsWith("value:")) {
          if (priorityAnswerOf(answer) === undefined) {
            issues.push(`${id}: answer high, medium, low or defer`);
          }
        } else {
          touchesModel = true;
        }
      }
      if (issues.length > 0) {
        return err({
          tag: "invalid_input",
          message: "Some answers were rejected.",
          issues,
        });
      }
      const seq = state.seq + 1;
      const next: ProjectState = {
        ...state,
        seq,
        directives,
        answers: [
          ...state.answers,
          ...input.answers.map(({ id, answer }) => ({
            clarification_id: id,
            answer: answer.trim(),
            seq,
          })),
        ],
      };
      const open = deriveClarifications(next).filter(
        (item) => item.status === "open",
      );
      const rankingReady =
        state.opportunity_map !== undefined &&
        !isScopeSelected(next) &&
        !open.some((item) => item.kind === "value_priority");
      return this.commit(next, {
        recorded: input.answers.length,
        open_clarifications: open,
        next: touchesModel
          ? "Update the process model with these answers and call submit_process_model."
          : rankingReady
            ? "Show get_opportunity_ranking to the user, then call select_opportunity with their choice."
            : open.length > 0
              ? "Ask the user the remaining open clarifications."
              : "Check project_status, then generate_application.",
      });
    });
  }

  async setImplementationDirectives(input: {
    project_id: string;
    fidelity?: Fidelity | undefined;
    stack?: Stack | undefined;
    rbac?: boolean | undefined;
    mcp?: boolean | undefined;
    deployment?: "cloud" | "local" | undefined;
  }): Promise<Result<{ directives: ProjectState["directives"] }, FdeaError>> {
    const { project_id: projectId, ...patch } = input;
    if (Object.values(patch).every((value) => value === undefined)) {
      return err({
        tag: "invalid_input",
        message: "Provide fidelity, stack, rbac, mcp and/or deployment.",
      });
    }
    return this.withProject(projectId, async (state) => {
      const directives = updateDirectives(state.directives, patch);
      return this.commit({ ...state, directives }, { directives });
    });
  }

  async getDesignSpec(input: {
    project_id: string;
  }): Promise<
    Result<{ design: DesignSpec; limitations: string[] }, FdeaError>
  > {
    return this.withProject(input.project_id, async (state) => {
      const design = resolveDesign(state);
      const limitations =
        design.kind === "shadcn_default"
          ? [
              state.sources.some((source) => source.role === "design")
                ? "The design sources contain no usable brand color; the shadcn default is used."
                : "No design source was ingested; the shadcn default is used. Ingest brand or UI references with role design to infer a design.",
            ]
          : design.tokens.font_sans.startsWith('"')
            ? [
                "The brand font is referenced by name; font files are not bundled.",
              ]
            : [];
      return ok({ design, limitations });
    });
  }

  async submitDesignSpec(input: {
    project_id: string;
    design: SubmittedDesign;
  }): Promise<Result<{ design: DesignSpec }, FdeaError>> {
    return this.withProject(input.project_id, async (state) => {
      const known = new Set(state.sources.map((source) => source.id));
      const unknown = input.design.provenance.filter(
        (item) => !known.has(item.source_id),
      );
      if (unknown.length > 0) {
        return err({
          tag: "invalid_input",
          message: "Design provenance cites unknown sources.",
          issues: unknown.map((item) => item.source_id),
        });
      }
      const next: ProjectState = { ...state, submitted_design: input.design };
      return this.commit(next, { design: resolveDesign(next) });
    });
  }

  async getDatabaseSchema(input: { project_id: string }): Promise<
    Result<
      {
        schema: ReturnType<typeof buildDatabaseSchemaPreview>;
        model_seq: number;
        approved: boolean;
        next: string;
      },
      FdeaError
    >
  > {
    return this.withProject(input.project_id, async (state) => {
      if (lacksDatabase(state)) {
        return err({
          tag: "invalid_input",
          message:
            "Database schema does not apply to the static stack (no database).",
        });
      }
      if (state.model === undefined) {
        return err({
          tag: "not_ready",
          message:
            "Submit a process model before requesting the database schema.",
          blockers: readinessBlockers(state),
        });
      }
      const schema = buildDatabaseSchemaPreview(
        state.model,
        state.directives.rbac,
      );
      const status = schemaStatus(state);
      const approved = status === "approved";
      return ok({
        schema,
        model_seq: state.model_seq,
        approved,
        next: approved
          ? "The user already approved this schema."
          : status === "rejected"
            ? SCHEMA_REJECTED
            : "Show schema.summary to the user (includes a Mermaid ER diagram). Then call approve_database_schema, which asks the user to approve it. You cannot approve it for them.",
      });
    });
  }

  private schemaModel(state: ProjectState): Result<ProcessModel, FdeaError> {
    if (lacksDatabase(state)) {
      return err({
        tag: "invalid_input",
        message:
          "Database schema approval does not apply to the static stack (no database).",
      });
    }
    if (state.model === undefined) {
      return err({
        tag: "not_ready",
        message: "Submit a process model before approving the database schema.",
        blockers: readinessBlockers(state),
      });
    }
    return ok(state.model);
  }

  async approveDatabaseSchema(
    input: { project_id: string },
    user: UserChannel,
  ): Promise<Result<ApprovalOutcome, FdeaError>> {
    return this.askApproval(input.project_id, "approve_database_schema", user);
  }

  /** What each approval is about, derived from the project, not the agent. */
  private readonly approvals: Record<ApprovalTool, ApprovalSpec> = {
    approve_database_schema: {
      clarificationId: SCHEMA_CLARIFICATION_ID,
      key: "schema_decision",
      whenRejected: SCHEMA_REJECTED,
      subject: (state) => {
        const model = this.schemaModel(state);
        if (!model.ok) return model;
        const { rbac } = state.directives;
        return ok({
          digest: schemaDigest(model.value, rbac),
          question:
            "Does this database schema correctly represent the process?",
          details: outlineSchema(buildDatabaseSchemaPreview(model.value, rbac)),
        });
      },
    },
    approve_access_matrix: {
      clarificationId: ACCESS_CLARIFICATION_ID,
      key: "access_decision",
      whenRejected: ACCESS_REJECTED,
      subject: (state) => {
        const model = this.accessModel(state);
        if (!model.ok) return model;
        return ok({
          digest: accessDigest(model.value),
          question: "Should each role be able to do exactly this?",
          details: outlineAccess(buildAccessMatrixPreview(model.value)),
        });
      },
    },
  };

  /** The project is not locked while the user thinks: see decideApproval. */
  private async askApproval(
    projectId: string,
    tool: ApprovalTool,
    user: UserChannel,
  ): Promise<Result<ApprovalOutcome, FdeaError>> {
    const shown = await this.describeApproval(projectId, tool);
    if (!shown.ok) return shown;
    const { digest, ...question } = shown.value;
    const reply = await user.ask(question);
    if (reply.decision === "unreachable") {
      return err({
        tag: "approval_pending",
        message: `Only the user can approve this, and FDEA cannot ask them from here. ${reply.instead}`,
      });
    }
    if (reply.decision === "unanswered") {
      return err({
        tag: "approval_pending",
        message: `The user did not answer the question. Nothing was recorded. Ask them whether they are ready, then call ${tool} again.${reply.instead === undefined ? "" : ` If they saw no question: ${reply.instead}`}`,
      });
    }
    return this.decideApproval(projectId, tool, digest, reply.decision);
  }

  /** What to show the user, with the digest their decision will be about. */
  async describeApproval(
    projectId: string,
    tool: ApprovalTool,
  ): Promise<
    Result<ApprovalQuestion & { readonly digest: string }, FdeaError>
  > {
    return this.withProject(projectId, async (state) => {
      const subject = this.approvals[tool].subject(state);
      if (!subject.ok) return subject;
      const { digest, question, details } = subject.value;
      return ok({
        tool,
        project_id: projectId,
        question: `${singleLine(state.name)}: ${question}`,
        details,
        digest,
      });
    });
  }

  /**
   * Records a decision of the user, never of the agent: no tool exposes it. It
   * counts only if the project still derives the content they saw.
   */
  async decideApproval(
    projectId: string,
    tool: ApprovalTool,
    digest: string,
    decision: "approved" | "rejected",
  ): Promise<Result<ApprovalOutcome, FdeaError>> {
    const approval = this.approvals[tool];
    return this.withProject(projectId, async (state) => {
      const current = approval.subject(state);
      if (!current.ok) return current;
      if (current.value.digest !== digest) {
        return err({
          tag: "approval_pending",
          message: `The project changed while the user was deciding. Nothing was recorded. Call ${tool} again.`,
        });
      }
      const approved = decision === "approved";
      const seq = state.seq + 1;
      const next: ProjectState = {
        ...state,
        seq,
        [approval.key]: { digest, decision, decided_at: this.timestamp() },
        answers: [
          ...state.answers,
          {
            clarification_id: approval.clarificationId,
            answer: decision,
            seq,
          },
        ],
      };
      const open = deriveClarifications(next).filter(
        (item) => item.status === "open",
      );
      return this.commit(next, {
        approved,
        model_seq: state.model_seq,
        open_clarifications: open,
        next: !approved
          ? approval.whenRejected
          : open.length > 0
            ? "Ask the user the remaining open clarifications."
            : "Check project_status, then generate_application.",
      });
    });
  }

  private accessModel(state: ProjectState): Result<ProcessModel, FdeaError> {
    if (lacksDatabase(state)) {
      return err({
        tag: "invalid_input",
        message:
          "The access matrix does not apply to the static stack (no users or roles).",
      });
    }
    if (state.directives.rbac !== true) {
      return err({
        tag: "invalid_input",
        message:
          "The access matrix applies only when RBAC is on. Answer directive:rbac with true first.",
      });
    }
    if (state.model === undefined) {
      return err({
        tag: "not_ready",
        message: "Submit a process model before reviewing the access matrix.",
        blockers: readinessBlockers(state),
      });
    }
    return ok(state.model);
  }

  async getAccessMatrix(input: { project_id: string }): Promise<
    Result<
      {
        access: ReturnType<typeof buildAccessMatrixPreview>;
        model_seq: number;
        approved: boolean;
        next: string;
      },
      FdeaError
    >
  > {
    return this.withProject(input.project_id, async (state) => {
      const model = this.accessModel(state);
      if (!model.ok) return model;
      const status = accessStatus(state);
      const approved = status === "approved";
      return ok({
        access: buildAccessMatrixPreview(model.value),
        model_seq: state.model_seq,
        approved,
        next: approved
          ? "The user already approved this access matrix."
          : status === "rejected"
            ? ACCESS_REJECTED
            : "Show access.summary to the user and ask, role by role, whether each role should have exactly these permissions. If they want a change, change the step actors in the process model and resubmit it. Otherwise call approve_access_matrix, which asks the user to approve it. You cannot approve it for them.",
      });
    });
  }

  async approveAccessMatrix(
    input: { project_id: string },
    user: UserChannel,
  ): Promise<Result<ApprovalOutcome, FdeaError>> {
    return this.askApproval(input.project_id, "approve_access_matrix", user);
  }

  async projectStatus(input: { project_id: string }): Promise<
    Result<
      {
        project_id: string;
        name: string;
        delivery: Delivery["mode"];
        out_dir: string | null;
        directives: ProjectState["directives"];
        skip_pain: boolean;
        sources: number;
        opportunities: number | null;
        selected_opportunity_id: string | null;
        model: { actors: number; entities: number; steps: number } | null;
        mock_data: { entities: number; rows: number } | null;
        schema_approval: ApprovalStatus;
        access_approval: ApprovalStatus;
        clarifications: { open: number; answered: number };
        design: DesignSpec["kind"];
        ready: boolean;
        blockers: string[];
        generation: ProjectState["generation"] | null;
        generation_job?:
          | (GenerationJobView & { verification?: ArtifactVerification })
          | null;
      },
      FdeaError
    >
  > {
    return this.withProject(input.project_id, async (state) => {
      const clarifications = deriveClarifications(state);
      const blockers = readinessBlockers(state);
      const job =
        this.delivery.mode === "cloud"
          ? await this.delivery.queue.latest(state.id)
          : undefined;
      if (job !== undefined && !job.ok) return job;
      return ok({
        project_id: state.id,
        name: state.name,
        delivery: this.delivery.mode,
        out_dir: state.out_dir ?? null,
        directives: state.directives,
        skip_pain: state.skip_pain,
        sources: state.sources.length,
        opportunities: state.opportunity_map?.opportunities.length ?? null,
        selected_opportunity_id: isScopeSelected(state)
          ? (state.scope_selection?.opportunity_id ?? null)
          : null,
        model:
          state.model === undefined
            ? null
            : {
                actors: state.model.actors.length,
                entities: state.model.entities.length,
                steps: state.model.steps.length,
              },
        mock_data:
          state.mock_data === undefined
            ? null
            : {
                entities: state.mock_data.entities.length,
                rows: state.mock_data.entities.reduce(
                  (total, entity) => total + entity.rows.length,
                  0,
                ),
              },
        schema_approval: schemaStatus(state),
        access_approval: accessStatus(state),
        clarifications: {
          open: clarifications.filter((item) => item.status === "open").length,
          answered: clarifications.filter((item) => item.status === "answered")
            .length,
        },
        design: resolveDesign(state).kind,
        ready: blockers.length === 0,
        blockers,
        generation: state.generation ?? null,
        ...(job === undefined
          ? {}
          : {
              generation_job:
                job.value === undefined
                  ? null
                  : {
                      ...job.value,
                      ...verificationOf(state, job.value.job_id),
                    },
            }),
      });
    });
  }

  /** What generate_application needs, or why the project is not ready. */
  private readyGeneration(
    state: ProjectState,
  ): Result<ReadyGeneration, FdeaError> {
    const blockers = readinessBlockers(state);
    const { fidelity, stack, rbac, mcp, deployment } = state.directives;
    const access = lacksDatabase(state)
      ? { rbac: false, mcp: false, deployment: "none" as const }
      : rbac === undefined ||
          mcp === undefined ||
          deployment === undefined ||
          deployment === "none"
        ? undefined
        : { rbac, mcp, deployment };
    if (
      blockers.length > 0 ||
      state.model === undefined ||
      fidelity === undefined ||
      stack === undefined ||
      access === undefined
    ) {
      return err({
        tag: "not_ready",
        message:
          "The project is not ready to generate. Resolve the blockers first.",
        blockers,
      });
    }
    return ok({
      projectName: state.name,
      model: state.model,
      fidelity,
      stack,
      ...access,
      design: resolveDesign(state),
      mockData: fidelity === "prototype" ? state.mock_data : undefined,
      directives: { fidelity, stack, ...access },
    });
  }

  private roadmapOf(state: ProjectState, ready: ReadyGeneration): string {
    return renderRoadmap(
      buildImplementationPlan({
        state,
        model: ready.model,
        directives: ready.directives,
        backlog: this.deps.generator.backlog(ready.model, ready.stack),
        delivery: this.delivery.mode,
        artifact: { status: "not_generated" },
        blockers: [],
      }),
    );
  }

  async generateApplication(input: {
    project_id: string;
  }): Promise<
    Result<GenerationResult | (GenerationJobView & { next: string }), FdeaError>
  > {
    return this.withProject<
      GenerationResult | (GenerationJobView & { next: string })
    >(input.project_id, async (state) => {
      const ready = this.readyGeneration(state);
      if (!ready.ok) return ready;
      if (this.delivery.mode === "cloud") {
        const job = await this.delivery.queue.enqueue(state.id);
        if (!job.ok) return job;
        return ok({
          ...job.value,
          next: "Generation runs in the background. Poll project_status until generation_job.status is succeeded, check generation_job.verification, then call get_implementation_plan and download artifact.url.",
        });
      }
      if (state.out_dir === undefined) {
        return err({
          tag: "invalid_input",
          message: "This project has no out_dir to generate into.",
        });
      }
      const { directives: _directives, ...generation } = ready.value;
      const generated = await this.deps.generator.generate({
        ...generation,
        outDir: state.out_dir,
        roadmap: this.roadmapOf(state, ready.value),
      });
      if (!generated.ok) return generated;
      return this.commit(
        { ...state, generation: generated.value },
        generated.value,
      );
    });
  }

  /**
   * Cloud delivery: runs one queued generation into workdir, packs it into an
   * archive and records the result. The project is not locked while the
   * application is generated, so status calls stay responsive.
   */
  async runGenerationJob(input: {
    project_id: string;
    job_id: string;
    workdir: string;
  }): Promise<Result<GenerationResult, FdeaError>> {
    const delivery = this.delivery;
    if (delivery.mode !== "cloud") {
      return err({
        tag: "invalid_input",
        message: "Generation jobs run only on the cloud server.",
      });
    }
    const prepared = await this.withProject(input.project_id, async (state) => {
      const ready = this.readyGeneration(state);
      if (!ready.ok) return ready;
      const { directives: _directives, ...generation } = ready.value;
      return ok<GenerationInput>({
        ...generation,
        outDir: join(input.workdir, kebabCase(state.name) || "app"),
        roadmap: this.roadmapOf(state, ready.value),
      });
    });
    if (!prepared.ok) return prepared;
    const generated = await this.deps.generator.generate(prepared.value);
    if (!generated.ok) return generated;
    const packed = await delivery.packager.pack({
      directory: generated.value.output_dir ?? prepared.value.outDir,
      projectId: input.project_id,
      jobId: input.job_id,
    });
    if (!packed.ok) return packed;
    const { output_dir: _outputDir, ...rest } = generated.value;
    const result: GenerationResult = {
      ...rest,
      artifact: { job_id: input.job_id, object_key: packed.value.objectKey },
    };
    return this.withProject(input.project_id, async (state) =>
      this.commit({ ...state, generation: result }, result),
    );
  }

  private async planArtifact(
    state: ProjectState,
  ): Promise<Result<PlanArtifact, FdeaError>> {
    if (this.delivery.mode === "local") {
      return ok(
        state.generation?.output_dir === undefined
          ? { status: "not_generated" }
          : {
              status: "ready",
              output_dir: state.generation.output_dir,
              ...verificationOf(state),
            },
      );
    }
    const job = await this.delivery.queue.latest(state.id);
    if (!job.ok) return job;
    if (job.value === undefined) return ok({ status: "not_generated" });
    const { job_id, status, error, artifact_url, artifact_url_expires_at } =
      job.value;
    return ok({
      status,
      job_id,
      ...(artifact_url === undefined ? {} : { url: artifact_url }),
      ...(artifact_url_expires_at === undefined
        ? {}
        : { url_expires_at: artifact_url_expires_at }),
      ...(error === undefined ? {} : { error }),
      ...(status === "succeeded" ? verificationOf(state, job_id) : {}),
    });
  }

  async getImplementationPlan(input: {
    project_id: string;
  }): Promise<Result<ImplementationPlan & { next: string }, FdeaError>> {
    return this.withProject(input.project_id, async (state) => {
      const blockers = readinessBlockers(state);
      const generation = state.generation;
      let directives: PlanDirectives;
      if (generation !== undefined) {
        directives = {
          fidelity: generation.fidelity,
          stack: generation.stack,
          rbac: generation.rbac,
          mcp: generation.mcp,
          deployment: generation.deployment,
        };
      } else {
        const ready = this.readyGeneration(state);
        if (!ready.ok) return ready;
        directives = ready.value.directives;
      }
      if (state.model === undefined) {
        return err({
          tag: "not_ready",
          message: "Submit a process model first.",
          blockers,
        });
      }
      const artifact = await this.planArtifact(state);
      if (!artifact.ok) return artifact;
      const plan = buildImplementationPlan({
        state,
        model: state.model,
        directives,
        backlog:
          generation?.ui_backlog ??
          this.deps.generator.backlog(state.model, directives.stack),
        delivery: this.delivery.mode,
        artifact: artifact.value,
        blockers: generation === undefined ? [] : blockers,
      });
      const status = artifact.value.status;
      const failing =
        "verification" in artifact.value &&
        verificationFailed(artifact.value.verification);
      return ok({
        ...plan,
        next: failing
          ? "The generated application failed its own checks (artifact.verification; the compiler output is in project_status generation.verification.output). Fix the foundation during verify_foundation before writing process UI, then follow steps in order."
          : status === "not_generated"
            ? "Call generate_application, then follow steps in order."
            : status === "queued" || status === "running"
              ? "Generation is in progress. Poll project_status, then call get_implementation_plan again for the download URL."
              : status === "failed"
                ? "Generation failed. Fix the cause in artifact.error and call generate_application again."
                : "Follow steps in order. Show your UI plan to the user before writing process UI code.",
      });
    });
  }
}
