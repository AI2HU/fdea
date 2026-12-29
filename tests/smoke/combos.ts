import type { Fidelity, Stack } from "../../src/contracts/project.js";

export interface Combo {
  readonly id: string;
  readonly stack: Stack;
  readonly fidelity: Fidelity;
  /** Fullstack only. */
  readonly rbac: boolean;
  /** Fullstack only. */
  readonly mcp: boolean;
  /** Fullstack only; static sites have no database. */
  readonly deployment: "cloud" | "local" | "none";
}

/**
 * A pairwise slice of the option space: every option value appears at least
 * once, and the riskiest pairings (prototype seeding with RBAC and MCP, RBAC
 * on PostgreSQL) are run together.
 */
export const COMBOS: readonly Combo[] = [
  {
    id: "fullstack-prototype-rbac-mcp-local",
    stack: "fullstack",
    fidelity: "prototype",
    rbac: true,
    mcp: true,
    deployment: "local",
  },
  {
    id: "fullstack-foundation-open-local",
    stack: "fullstack",
    fidelity: "foundation",
    rbac: false,
    mcp: false,
    deployment: "local",
  },
  {
    id: "fullstack-foundation-rbac-cloud",
    stack: "fullstack",
    fidelity: "foundation",
    rbac: true,
    mcp: false,
    deployment: "cloud",
  },
  {
    id: "static-prototype",
    stack: "static",
    fidelity: "prototype",
    rbac: false,
    mcp: false,
    deployment: "none",
  },
  {
    id: "static-foundation",
    stack: "static",
    fidelity: "foundation",
    rbac: false,
    mcp: false,
    deployment: "none",
  },
];
