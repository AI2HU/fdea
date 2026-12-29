import { createHash } from "node:crypto";
import type { ProcessModel } from "../contracts/processModel.js";
import type { Decision, ProjectState } from "../contracts/project.js";
import { buildAccessMatrixPreview } from "./access.js";
import { buildDatabaseSchemaPreview } from "./schemaPreview.js";

const digestOf = (content: unknown): string =>
  createHash("sha256").update(JSON.stringify(content)).digest("hex");

/**
 * Identify exactly what a user decides on. A decision holds only while the
 * project still derives the same content, whatever made it change: a new model
 * or a directive such as RBAC, which adds tables.
 */
export const schemaDigest = (
  model: ProcessModel,
  rbac: boolean | undefined,
): string => digestOf(buildDatabaseSchemaPreview(model, rbac).tables);

export const accessDigest = (model: ProcessModel): string => {
  const { roles, permissions } = buildAccessMatrixPreview(model);
  return digestOf({ roles, permissions });
};

/** "pending" also when the content changed after the user decided. */
export type ApprovalStatus = "pending" | Decision["decision"];

const statusOf = (
  decided: Decision | undefined,
  digest: string,
): ApprovalStatus =>
  decided?.digest === digest ? decided.decision : "pending";

export const schemaStatus = (state: ProjectState): ApprovalStatus =>
  state.model === undefined
    ? "pending"
    : statusOf(
        state.schema_decision,
        schemaDigest(state.model, state.directives.rbac),
      );

export const accessStatus = (state: ProjectState): ApprovalStatus =>
  state.model === undefined
    ? "pending"
    : statusOf(state.access_decision, accessDigest(state.model));

/** What the agent does next. The user may have decided out of its sight. */
export const SCHEMA_REJECTED =
  "The user rejected the schema. Ask what is wrong, correct the process model and call submit_process_model. If they changed their mind, call approve_database_schema again.";
export const ACCESS_REJECTED =
  "The user rejected the permissions. Ask who should do what, change the actors of the steps to match, then call submit_process_model. If they changed their mind, call approve_access_matrix again.";
