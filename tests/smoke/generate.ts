import { join } from "node:path";
import { FdeaService } from "../../src/application/FdeaService.js";
import { callTool } from "../../src/application/tools.js";
import { createGenerator } from "../../src/composition.js";
import type { GenerationResult } from "../../src/contracts/project.js";
import { DiskProjectStore } from "../../src/store/DiskProjectStore.js";
import {
  PROCESS_TEXT,
  purchaseMockData,
  purchaseModel,
  purchaseOpportunityMap,
} from "../fixtures.js";
import type { Combo } from "./combos.js";

type ToolName = Parameters<typeof callTool>[1];

/**
 * Drives the real service, with the real stack generator, through the same
 * tool calls an agent makes, and returns what generate_application returned.
 */
export const generateCombo = async (
  combo: Combo,
  root: string,
): Promise<GenerationResult> => {
  const service = new FdeaService({
    store: new DiskProjectStore(join(root, "home")),
    ocr: {
      recognize: async () => ({ text: "", confidence: 0, limitation: "stub" }),
    },
    generator: createGenerator(),
  });
  const call = async (name: ToolName, input: unknown) => {
    const result = await callTool(service, name, input);
    if (!result.ok)
      throw new Error(`${name} failed: ${JSON.stringify(result.error)}`);
    return result.value as Record<string, unknown>;
  };

  const project = await call("create_project", {
    name: "Buy Desk",
    out_dir: join(root, "app"),
  });
  const projectId = project["project_id"] as string;
  const source = await call("ingest_source", {
    project_id: projectId,
    inline: { name: "process.md", text: PROCESS_TEXT },
  });
  const sourceId = source["id"] as string;

  await call("submit_opportunity_map", {
    project_id: projectId,
    map: purchaseOpportunityMap(sourceId),
  });
  await call("answer_clarifications", {
    project_id: projectId,
    answers: [
      { id: "value:priority:digitize_purchase_requests", answer: "high" },
      { id: "value:priority:approval_visibility", answer: "medium" },
    ],
  });
  await call("select_opportunity", {
    project_id: projectId,
    opportunity_id: "digitize_purchase_requests",
  });
  await call("submit_process_model", {
    project_id: projectId,
    model: purchaseModel(sourceId),
  });

  const answers: Array<{ id: string; answer: string }> = [
    { id: "directive:fidelity", answer: combo.fidelity },
    { id: "directive:stack", answer: combo.stack },
  ];
  if (combo.stack === "fullstack") {
    answers.push(
      { id: "directive:rbac", answer: String(combo.rbac) },
      { id: "directive:mcp", answer: String(combo.mcp) },
      { id: "directive:deployment", answer: combo.deployment },
    );
  }
  await call("answer_clarifications", { project_id: projectId, answers });

  if (combo.fidelity === "prototype") {
    await call("submit_mock_data", {
      project_id: projectId,
      mock_data: purchaseMockData,
    });
  }
  if (combo.stack === "fullstack") {
    await call("approve_database_schema", {
      project_id: projectId,
      approved: true,
    });
    if (combo.rbac) {
      await call("approve_access_matrix", {
        project_id: projectId,
        approved: true,
      });
    }
  }

  return (await call("generate_application", {
    project_id: projectId,
  })) as unknown as GenerationResult;
};
