import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { purchaseMockData, purchaseModel } from "../fixtures.js";
import { Checks, type Check } from "./checks.js";
import { COMBOS, type Combo } from "./combos.js";
import { checkFullstack } from "./fullstack.js";
import { generateCombo } from "./generate.js";
import { checkStatic } from "./static.js";

/**
 * Generates real applications for a slice of the option space, then runs
 * them: production build, migrations, seeders, sign-in per role, every
 * route against the access matrix, transitions, and MCP tools.
 *
 *   FDEA_SMOKE_DIR            where apps and report.md go (kept for inspection)
 *   FDEA_SMOKE_ONLY           comma-separated combo ids
 *   FDEA_SMOKE_DATABASE_URL   PostgreSQL URL that may create databases (cloud combo)
 */
const root = process.env["FDEA_SMOKE_DIR"] ?? join(tmpdir(), "fdea-smoke");
const only = process.env["FDEA_SMOKE_ONLY"]?.split(",").filter(Boolean);
const adminDatabaseUrl = process.env["FDEA_SMOKE_DATABASE_URL"] || undefined;
const selected = COMBOS.filter(
  (combo) => only === undefined || only.includes(combo.id),
);
const results = new Map<string, readonly Check[]>();

const runCombo = async (combo: Combo, index: number): Promise<Checks> => {
  const checks = new Checks();
  const dir = join(root, combo.id);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const started = Date.now();
  const result = await checks.step("generate_application", () =>
    generateCombo(combo, dir),
  );
  if (result === undefined) return checks;
  const appDir = result.output_dir ?? join(dir, "app");
  checks.pass(
    "generation time",
    `${Math.round((Date.now() - started) / 1000)} s`,
  );
  checks.expect(
    "generated typecheck",
    result.verification.typecheck === "passed",
    result.verification.output ?? "",
  );
  checks.expect(
    "generated production build",
    result.verification.build === "passed",
    result.verification.output ?? "",
  );
  try {
    await runtimeChecks(combo, index, appDir, checks);
  } catch (error) {
    checks.fail(
      "runtime checks crashed",
      error instanceof Error ? (error.stack ?? error.message) : String(error),
    );
  }
  return checks;
};

const runtimeChecks = async (
  combo: Combo,
  index: number,
  appDir: string,
  checks: Checks,
): Promise<void> => {
  const model = purchaseModel("smoke");
  const mockData =
    combo.fidelity === "prototype" ? purchaseMockData : undefined;
  if (combo.stack === "fullstack") {
    await checkFullstack(
      {
        appDir,
        combo,
        model,
        mockData,
        port: 3400 + index,
        adminDatabaseUrl,
      },
      checks,
    );
  } else {
    await checkStatic({ appDir, model, mockData }, checks);
  }
};

const cell = (text: string | undefined): string =>
  (text ?? "").replaceAll("|", "\\|").replaceAll("\n", " ").slice(0, 400);

const report = (): string => {
  const lines = [
    "# FDEA generation smoke run",
    "",
    "| Combo | Pass | Fail | Skip |",
    "| --- | --- | --- | --- |",
  ];
  for (const [id, checks] of results) {
    const count = (status: Check["status"]) =>
      checks.filter((check) => check.status === status).length;
    lines.push(
      `| ${id} | ${count("pass")} | ${count("fail")} | ${count("skip")} |`,
    );
  }
  for (const [id, checks] of results) {
    const notable = checks.filter((check) => check.status !== "pass");
    if (notable.length === 0) continue;
    lines.push(
      "",
      `## ${id}`,
      "",
      "| Check | Status | Detail |",
      "| --- | --- | --- |",
    );
    for (const check of notable)
      lines.push(
        `| ${cell(check.name)} | ${check.status} | ${cell(check.detail)} |`,
      );
  }
  return `${lines.join("\n")}\n`;
};

afterAll(async () => {
  if (results.size === 0) return;
  await mkdir(root, { recursive: true });
  const text = report();
  await writeFile(join(root, "report.md"), text);
  await writeFile(
    join(root, "report.json"),
    JSON.stringify(Object.fromEntries(results), null, 2),
  );
  process.stdout.write(`\n${text}\nApps and report: ${root}\n`);
});

describe("generation smoke", () => {
  selected.forEach((combo, index) => {
    it(combo.id, async () => {
      const checks = await runCombo(combo, index);
      results.set(combo.id, checks.list);
      expect(
        checks.failed.map((check) => `${check.name}: ${check.detail ?? ""}`),
      ).toEqual([]);
    });
  });
});
