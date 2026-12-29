import { access, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildPlan } from "../../src/codegen/adonis/plan.js";
import type { MockData } from "../../src/contracts/mockData.js";
import type { ProcessModel } from "../../src/contracts/processModel.js";
import { Checks, runOk } from "./checks.js";

const SMOKE_PAGE = "src/pages/fdea-smoke.json.ts";

/**
 * Reads every collection the way an agent-written page would, and resolves
 * every reference, so the data the agent builds on is checked end to end.
 */
const smokePage = (
  collections: ReadonlyArray<{ name: string; references: string[] }>,
): string => `// @ts-nocheck
import { getCollection, getEntry } from 'astro:content'

const collections = ${JSON.stringify(collections)}

export async function GET() {
  const result = {}
  for (const { name, references } of collections) {
    const rows = await getCollection(name)
    const dangling = []
    for (const row of rows) {
      for (const field of references) {
        const target = row.data[field]
        if (target && !(await getEntry(target))) dangling.push(row.id + '.' + field)
      }
    }
    result[name] = { count: rows.length, dangling }
  }
  return new Response(JSON.stringify(result))
}
`;

export interface StaticOptions {
  readonly appDir: string;
  readonly model: ProcessModel;
  readonly mockData: MockData | undefined;
}

export const checkStatic = async (
  options: StaticOptions,
  checks: Checks,
): Promise<void> => {
  const { appDir, model } = options;
  const plan = buildPlan(model);
  const collections = plan.entities.map((entity) => ({
    name: entity.names.plural,
    references: entity.references.map(({ field }) => field.name),
    expected:
      options.mockData?.entities.find(
        (item) => item.entity_id === entity.entity.id,
      )?.rows.length ?? 0,
  }));

  for (const collection of collections) {
    const path = join(appDir, "src", "data", `${collection.name}.json`);
    const rows = await checks.step(
      `src/data/${collection.name}.json parses`,
      async () => JSON.parse(await readFile(path, "utf8")) as unknown,
    );
    if (rows !== undefined) {
      checks.expect(
        `src/data/${collection.name}.json holds ${collection.expected} records`,
        Array.isArray(rows) && rows.length === collection.expected,
        `holds ${Array.isArray(rows) ? rows.length : typeof rows}`,
      );
    }
  }

  await writeFile(join(appDir, SMOKE_PAGE), smokePage(collections));
  try {
    const built = await checks.step(
      "astro build with a collection-reading page",
      () =>
        runOk("npm", ["run", "build"], { cwd: appDir, timeoutMs: 10 * 60_000 }),
    );
    if (built === undefined) return;
    for (const page of ["index.html", "404.html"]) {
      const exists = await access(join(appDir, "dist", page)).then(
        () => true,
        () => false,
      );
      checks.expect(`dist/${page} is built`, exists, "missing");
    }
    const report = JSON.parse(
      await readFile(join(appDir, "dist", "fdea-smoke.json"), "utf8"),
    ) as Record<string, { count: number; dangling: string[] }>;
    for (const collection of collections) {
      const loaded = report[collection.name];
      checks.expect(
        `collection ${collection.name} loads ${collection.expected} entries`,
        loaded?.count === collection.expected,
        `loaded ${loaded?.count ?? "nothing"}`,
      );
      if (collection.references.length > 0) {
        checks.expect(
          `collection ${collection.name} references resolve`,
          loaded !== undefined && loaded.dangling.length === 0,
          `dangling: ${loaded?.dangling.join(", ") ?? "collection missing"}`,
        );
      }
    }
  } finally {
    await rm(join(appDir, SMOKE_PAGE), { force: true });
    await rm(join(appDir, "dist", "fdea-smoke.json"), { force: true });
  }
};
