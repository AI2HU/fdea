import type { ProcessModel } from "../contracts/processModel.js";
import {
  STUB_PAGE_MARKER,
  type Fidelity,
  type ProjectState,
  type Stack,
  type UiBacklogItem,
} from "../contracts/project.js";
import { deriveClarifications } from "../process/clarifications.js";
import { selectedOpportunity } from "../process/opportunity.js";
import type { GenerationJobStatus } from "./ports.js";

export type DeliveryMode = "local" | "cloud";

export interface PlanDirectives {
  readonly fidelity: Fidelity;
  readonly stack: Stack;
  readonly rbac: boolean;
  readonly mcp: boolean;
  readonly deployment: "cloud" | "local" | "none";
}

/** Whether the generated application passed its own typecheck and build. */
export interface ArtifactVerification {
  readonly typecheck: "passed" | "failed";
  readonly build: "passed" | "failed";
}

export const verificationFailed = (
  verification: ArtifactVerification | undefined,
): boolean =>
  verification !== undefined &&
  (verification.typecheck === "failed" || verification.build === "failed");

export type PlanArtifact =
  | { readonly status: "not_generated" }
  | {
      readonly status: "ready";
      readonly output_dir: string;
      readonly verification?: ArtifactVerification;
    }
  | {
      readonly status: GenerationJobStatus;
      readonly job_id: string;
      readonly url?: string;
      readonly url_expires_at?: string;
      readonly error?: string;
      /** Set once the job succeeded: a succeeded job can hold a failing application. */
      readonly verification?: ArtifactVerification;
    };

export interface PlanStep {
  readonly id: string;
  readonly title: string;
  readonly detail: string;
  readonly done_when: string;
}

export interface ImplementationPlan {
  readonly project_id: string;
  readonly summary: {
    readonly title: string;
    readonly process: string;
    readonly opportunity: {
      readonly id: string;
      readonly title: string;
    } | null;
    readonly actors: number;
    readonly entities: number;
    readonly steps: number;
  };
  readonly delivery: DeliveryMode;
  readonly directives: PlanDirectives;
  readonly constraints: readonly string[];
  readonly steps: readonly PlanStep[];
  readonly backlog: readonly UiBacklogItem[];
  readonly acceptance: readonly string[];
  readonly artifact: PlanArtifact;
}

const OBTAIN_STEP_ID = "obtain_artifact";

const WRITE_OPERATIONS = new Set(["create", "update", "delete", "transition"]);

/** Writes the process performs, which a static site cannot persist. */
const processWrites = (model: ProcessModel): string[] => {
  const labels = new Map(
    model.entities.map((entity) => [entity.id, entity.name]),
  );
  const writes = new Set<string>();
  for (const step of model.steps) {
    for (const operation of step.operations) {
      if (!WRITE_OPERATIONS.has(operation.kind)) continue;
      const entity = labels.get(operation.entity_id) ?? operation.entity_id;
      writes.add(`${operation.kind} ${entity}`);
    }
  }
  return [...writes];
};

const pageFile = (stack: Stack, page: string): string =>
  stack === "fullstack"
    ? `inertia/pages/${page}.vue`
    : `src/pages/${page}.astro`;

const verifyCommands = (directives: PlanDirectives): string =>
  directives.stack === "fullstack"
    ? "`npm run typecheck` and `node ace build`"
    : "`npm run typecheck` and `npm run build`";

const obtainStep = (
  delivery: DeliveryMode,
  artifact: PlanArtifact,
): PlanStep => {
  if (delivery === "local") {
    return {
      id: OBTAIN_STEP_ID,
      title: "Open the generated application",
      detail:
        artifact.status === "ready"
          ? `The application was generated into ${artifact.output_dir}. Work there.`
          : "Call generate_application; the application is generated into the project's output directory.",
      done_when: "The generated application directory is open.",
    };
  }
  const detail =
    artifact.status === "succeeded" && artifact.url !== undefined
      ? `Download the zip archive from artifact.url (a signed URL${artifact.url_expires_at === undefined ? "" : ` that expires at ${artifact.url_expires_at}`}) and unzip it into an empty local directory. Call get_implementation_plan or project_status again for a fresh URL once it expires.`
      : artifact.status === "failed"
        ? `Generation failed${artifact.error === undefined ? "" : `: ${artifact.error}`}. Fix the cause and call generate_application again.`
        : artifact.status === "not_generated"
          ? "Call generate_application. It queues a job; poll project_status until generation_job.status is succeeded, then download artifact_url."
          : "Generation is in progress. Poll project_status until generation_job.status is succeeded, then download artifact_url.";
  return {
    id: OBTAIN_STEP_ID,
    title: "Download the generated application",
    detail,
    done_when:
      "The archive is unzipped locally and contains UI.md and ROADMAP.md.",
  };
};

const constraintsOf = (
  state: ProjectState,
  model: ProcessModel,
  directives: PlanDirectives,
  blockers: readonly string[],
): string[] => {
  const constraints = [
    "Implement only the process in the model: do not invent optional features, fields, roles or steps. Presentation is free; process scope is not.",
  ];
  for (const item of deriveClarifications(state)) {
    if (item.kind !== "declared_unknown" && item.kind !== "process_gap") {
      continue;
    }
    constraints.push(
      item.status === "answered"
        ? `Settled with the user: ${item.question} → ${item.answer ?? ""}`
        : `Still open — ask the user, do not guess: ${item.question}`,
    );
  }
  if (directives.stack === "static") {
    const writes = processWrites(model);
    if (writes.length > 0) {
      constraints.push(
        `A static site cannot persist the process writes (${writes.join(", ")}). Do not fake them in the browser; explain the limit or choose the fullstack stack.`,
      );
    }
  }
  if (directives.fidelity === "prototype") {
    constraints.push(
      directives.stack === "fullstack"
        ? "Prototype: the database holds the submitted mock data only (`node ace db:seed`). Do not invent more records."
        : "Prototype: src/data/*.json holds the submitted mock data only. Do not invent more records.",
    );
  } else {
    constraints.push("Foundation: real data only. Do not add sample records.");
  }
  if (directives.stack === "fullstack" && directives.rbac) {
    constraints.push(
      "RBAC is on: every page and action checks its permission (`useCan` / shared `permissions`), and the UI hides what a user cannot do.",
    );
  }
  if (blockers.length > 0) {
    constraints.push(
      `The project changed since the last generation and cannot be regenerated yet: ${blockers.join("; ")}`,
    );
  }
  return constraints;
};

const stepsOf = (
  delivery: DeliveryMode,
  directives: PlanDirectives,
  backlog: readonly UiBacklogItem[],
  artifact: PlanArtifact,
): PlanStep[] => {
  const fullstack = directives.stack === "fullstack";
  const steps: PlanStep[] = [
    obtainStep(delivery, artifact),
    {
      id: "verify_foundation",
      title: "Verify the foundation",
      detail: fullstack
        ? `Install dependencies (\`npm ci\`), follow the setup commands of the generated README.md (environment, \`node ace migration:run\`${directives.fidelity === "prototype" ? ", `node ace db:seed`" : ""}), then run ${verifyCommands(directives)}.`
        : `Install dependencies (\`npm ci\`), then run ${verifyCommands(directives)}.`,
      done_when: "The untouched foundation typechecks and builds.",
    },
    {
      id: "write_plan",
      title: "Write and show the UI plan",
      detail:
        "Read UI.md and this roadmap, then write a multi-step implementation plan (layout and navigation, each backlog page with its route, props and mutations, verification). Show it to the user before writing any process UI code.",
      done_when: "The user has seen the plan.",
    },
    {
      id: "layout",
      title: "Shared layout and navigation",
      detail: fullstack
        ? "Build the authenticated layout and navigation linking every list page. Keep the login and error pages working."
        : "Build the site layout and navigation linking every list page.",
      done_when: "Every list page is reachable from the navigation.",
    },
  ];
  for (const item of backlog) {
    steps.push({
      id: `page:${item.page}`,
      title: `${item.purpose} (${pageFile(directives.stack, item.page)})`,
      detail: [
        `Route \`${item.route}\`.`,
        item.props.length === 0
          ? "No props."
          : `Props: ${item.props.map((prop) => `\`${prop}\``).join(", ")}.`,
        item.permission === undefined || !directives.rbac
          ? ""
          : `Requires permission \`${item.permission}\`.`,
      ]
        .filter((part) => part !== "")
        .join(" "),
      done_when: fullstack
        ? `${pageFile(directives.stack, item.page)} replaces its stub and renders with the documented props.`
        : `${pageFile(directives.stack, item.page)} renders with the documented props.`,
    });
  }
  steps.push({
    id: "final_verification",
    title: "Final verification",
    detail: `Run ${verifyCommands(directives)} and fix every error.`,
    done_when:
      "Typecheck and production build pass with the process UI in place.",
  });
  return steps;
};

const acceptanceOf = (
  directives: PlanDirectives,
  backlog: readonly UiBacklogItem[],
): string[] => {
  const acceptance = [
    ...backlog.map(
      (item) =>
        `${pageFile(directives.stack, item.page)} exists and serves ${item.route}.`,
    ),
    `${verifyCommands(directives)} pass.`,
    "No process feature, field, role or step outside the process model was added.",
  ];
  if (directives.stack === "fullstack") {
    acceptance.push(
      `No file under inertia/pages/ still contains \`${STUB_PAGE_MARKER}\`.`,
    );
    acceptance.push("Login and error pages still work.");
    if (directives.rbac) {
      acceptance.push(
        "A user without a page's permission can neither see nor perform its actions.",
      );
    }
    if (directives.mcp) {
      acceptance.push(
        "The `/mcp` endpoint still answers with a token from `node ace mcp:token`.",
      );
    }
  }
  if (directives.fidelity === "prototype") {
    acceptance.push(
      directives.stack === "fullstack"
        ? "`node ace db:seed` loads the mock data and the pages show it."
        : "The pages show the records of src/data/*.json and no others.",
    );
  }
  return acceptance;
};

export const buildImplementationPlan = (input: {
  readonly state: ProjectState;
  readonly model: ProcessModel;
  readonly directives: PlanDirectives;
  readonly backlog: readonly UiBacklogItem[];
  readonly delivery: DeliveryMode;
  readonly artifact: PlanArtifact;
  readonly blockers: readonly string[];
}): ImplementationPlan => {
  const { state, model, directives, backlog, delivery, artifact } = input;
  const opportunity = selectedOpportunity(state);
  return {
    project_id: state.id,
    summary: {
      title: opportunity?.title ?? model.title,
      process: model.summary,
      opportunity:
        opportunity === undefined
          ? null
          : { id: opportunity.id, title: opportunity.title },
      actors: model.actors.length,
      entities: model.entities.length,
      steps: model.steps.length,
    },
    delivery,
    directives,
    constraints: constraintsOf(state, model, directives, input.blockers),
    steps: stepsOf(delivery, directives, backlog, artifact),
    backlog,
    acceptance: acceptanceOf(directives, backlog),
    artifact,
  };
};

const list = (items: readonly string[]): string =>
  items.map((item) => `- ${item}`).join("\n");

/** ROADMAP.md, shipped inside the generated application. */
export const renderRoadmap = (plan: ImplementationPlan): string => {
  const { directives } = plan;
  const steps = plan.steps.filter((step) => step.id !== OBTAIN_STEP_ID);
  return `# Roadmap — ${plan.summary.title}

This is the implementation roadmap FDEA derived from the process model. Follow it in order. Read \`UI.md\` for the page contract; **write a multi-step plan and show it to the user before writing any process UI code.**

${plan.summary.process}

## Directives

| Fidelity | Stack | RBAC | MCP | Deployment |
| -------- | ----- | ---- | --- | ---------- |
| ${directives.fidelity} | ${directives.stack} | ${directives.rbac ? "on" : "off"} | ${directives.mcp ? "on" : "off"} | ${directives.deployment} |

## Constraints

${list(plan.constraints)}

## Steps

${steps
  .map(
    (step, index) =>
      `${index + 1}. **${step.title}** — ${step.detail}\n   - Done when: ${step.done_when}`,
  )
  .join("\n")}

## Acceptance

${list(plan.acceptance.map((item) => `[ ] ${item}`))}
`;
};
