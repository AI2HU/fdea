import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GenerationInput } from "../src/application/ports.js";
import { AdonisGenerator } from "../src/codegen/adonis/AdonisGenerator.js";
import {
  cloudEnvFile,
  cloudEnvSchema,
  cloudEnvTestFile,
  localBuildRc,
  localDatabaseConfig,
  localEnvFile,
} from "../src/codegen/adonis/database.js";
import { emitProject } from "../src/codegen/adonis/emitProject.js";
import type { CommandResult, CommandRunner } from "../src/codegen/runner.js";
import { atLeast } from "../src/codegen/toolchain.js";
import { SHADCN_DEFAULT_TOKENS } from "../src/design/infer.js";
import { purchaseModel } from "./fixtures.js";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "fdea-codegen-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const inputFor = (
  overrides: Partial<GenerationInput> = {},
): GenerationInput => ({
  projectName: "Buy Desk",
  outDir: overrides.outDir ?? join(root, "out"),
  model: purchaseModel("src_01"),
  fidelity: "foundation",
  stack: "fullstack",
  rbac: true,
  mcp: true,
  deployment: "cloud",
  design: {
    kind: "shadcn_default",
    tokens: SHADCN_DEFAULT_TOKENS,
    provenance: [],
  },
  mockData: undefined,
  roadmap: "# Roadmap\n",
  ...overrides,
});

const contentsOf = (
  files: ReturnType<typeof emitProject>,
  path: string,
): string => {
  const found = files.find((file) => file.path === path);
  if (found === undefined) throw new Error(`missing ${path}`);
  return found.contents;
};

describe("emitted application", () => {
  const files = emitProject(inputFor({ outDir: "/unused" }));

  it("grants each actor only the permissions of its steps", () => {
    const seeder = contentsOf(files, "database/seeders/access_seeder.ts");
    expect(seeder).toContain(
      '{ slug: "approver", name: "Approver", permissions: ["purchase_request.approve_request", "purchase_request.list"] }',
    );
    expect(seeder).toContain(
      '"supplier.create", "supplier.list", "supplier.update"',
    );
  });

  it("binds the created record only when it redirects to it", () => {
    const controller = contentsOf(
      files,
      "app/controllers/suppliers_controller.ts",
    );
    expect(controller).toContain("    await Supplier.create(");
    expect(controller).not.toContain("const supplier = await Supplier.create(");
  });

  it("guards every controller action with its policy", () => {
    const controller = contentsOf(
      files,
      "app/controllers/purchase_requests_controller.ts",
    );
    expect(controller).toContain(
      'bouncer.with(PurchaseRequestPolicy).authorize("approve_request")',
    );
    expect(controller).toContain(
      'bouncer.with(PurchaseRequestPolicy).authorize("create")',
    );
    expect(controller).not.toContain('authorize("delete")');
  });

  it("sets the initial state and keeps the state field out of validators", () => {
    const controller = contentsOf(
      files,
      "app/controllers/purchase_requests_controller.ts",
    );
    expect(controller).toContain('status: "pending"');
    expect(
      contentsOf(files, "app/validators/purchase_request.ts"),
    ).not.toContain("status:");
  });

  it("emits typed stub pages and a UI contract instead of process pages", () => {
    const paths = files.map((file) => file.path);
    expect(paths).toContain("UI.md");
    expect(paths).not.toContain(
      "inertia/components/forms/purchase_request_fields.vue",
    );
    const contract = contentsOf(files, "UI.md");
    expect(contract).toContain("purchase_requests/index");
    expect(contract).toContain("purchase_requests.store");
    expect(contract).toContain("FDEA stub page");

    // One stub per backlog page, typed with the props its controller passes.
    const list = contentsOf(files, "inertia/pages/purchase_requests/index.vue");
    expect(list).toContain("<!-- FDEA stub page:");
    expect(list).toContain("import type { Data } from '@generated/data'");
    expect(list).toContain(
      "defineProps<{\n  purchaseRequests: Data.PurchaseRequest[]\n}>()",
    );
    expect(list).not.toMatch(/v-for|<table|<Form/);
    const create = contentsOf(
      files,
      "inertia/pages/purchase_requests/create.vue",
    );
    expect(create).toContain(
      "supplierOptions: { id: number | string; label: string }[]",
    );
    const controller = contentsOf(
      files,
      "app/controllers/purchase_requests_controller.ts",
    );
    for (const page of controller.matchAll(/inertia\.render\('([^']+)'/g)) {
      expect(paths).toContain(`inertia/pages/${page[1]}.vue`);
    }
  });

  it("seeds a prototype with its mock data in reference order", () => {
    const proto = emitProject(
      inputFor({
        fidelity: "prototype",
        mockData: {
          entities: [
            {
              entity_id: "purchase_request",
              rows: [
                {
                  id: "r1",
                  values: {
                    title: "Laptops",
                    amount: 1200,
                    supplier: "acme",
                    status: "pending",
                  },
                },
              ],
            },
            {
              entity_id: "supplier",
              rows: [{ id: "acme", values: { name: "Acme Corp" } }],
            },
          ],
        },
      }),
    );
    const seeder = contentsOf(proto, "database/seeders/mock_data_seeder.ts");
    expect(seeder.indexOf("Acme Corp")).toBeLessThan(seeder.indexOf("Laptops"));
    expect(seeder).toContain('supplierId: ref("supplier", "acme")');
    expect(seeder).toContain('amount: "1200.00"');
    expect(proto.map((file) => file.path)).toContain("UI.md");
  });

  it("only registers routes for operations the process performs", () => {
    const routes = contentsOf(files, "start/routes.ts");
    expect(routes).toContain('"/purchase-requests/:id/approve-request"');
    expect(routes).not.toMatch(/router\.delete/);
  });

  it("emits no access-control files without RBAC", () => {
    const plain = emitProject(inputFor({ rbac: false }));
    const paths = plain.map((file) => file.path);
    expect(paths.some((path) => path.startsWith("app/policies/"))).toBe(false);
    expect(paths).not.toContain("database/seeders/access_seeder.ts");
    expect(
      contentsOf(plain, "app/controllers/purchase_requests_controller.ts"),
    ).not.toContain("bouncer");
  });

  it("emits an MCP server whose tools reuse RBAC permissions", () => {
    const paths = files.map((file) => file.path);
    expect(paths).toContain("app/mcp/tools/purchase_request_create_tool.ts");
    expect(paths).toContain(
      "app/mcp/tools/purchase_request_approve_request_tool.ts",
    );
    expect(paths).toContain("app/mcp/tools/list_allowed_tools_tool.ts");
    expect(paths).toContain("commands/mcp_token.ts");
    expect(
      contentsOf(files, "app/mcp/tools/purchase_request_create_tool.ts"),
    ).toContain('bouncer.with(PurchaseRequestPolicy).authorize("create")');
    expect(contentsOf(files, "app/models/user.ts")).toContain("accessTokens");
  });

  it("answers MCP tools with plain JSON as text and structured content", () => {
    const tools = files.filter((file) =>
      file.path.startsWith("app/mcp/tools/"),
    );
    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) {
      expect(tool.contents).not.toContain("response.structured(");
      expect(tool.contents).toContain(
        "import { toolResult } from '#services/mcp_result'",
      );
    }
    expect(
      contentsOf(files, "app/mcp/tools/purchase_request_list_tool.ts"),
    ).toContain(
      "return toolResult(response, {\n      purchaseRequests: PurchaseRequestTransformer.transform(rows),",
    );
    const helper = contentsOf(files, "app/services/mcp_result.ts");
    expect(helper).toContain("serializer.serializeWithoutWrapping(");
    expect(helper).toContain(
      "return [response.text(JSON.stringify(plain)), response.structured(plain)]",
    );
  });

  it("lets user:create run without a terminal", () => {
    for (const rbac of [true, false]) {
      const command = contentsOf(
        emitProject(inputFor({ rbac })),
        "commands/user_create.ts",
      );
      expect(command).toContain("declare password?: string");
      expect(command).toContain(
        "const password = this.password ?? (await this.prompt.secure<string>(",
      );
    }
    expect(contentsOf(files, "README.md")).toContain(
      'node ace user:create --email=you@example.com --full-name="You" --password=... --role=<slug>',
    );
  });

  it("emits no MCP server when MCP is off", () => {
    const plain = emitProject(inputFor({ mcp: false }));
    const paths = plain.map((file) => file.path);
    expect(paths.some((path) => path.startsWith("app/mcp/"))).toBe(false);
    expect(paths).not.toContain("commands/mcp_token.ts");
    expect(paths).not.toContain("config/mcp.ts");
    expect(contentsOf(plain, "app/models/user.ts")).not.toContain(
      "accessTokens",
    );
    expect(contentsOf(plain, "start/kernel.ts")).not.toContain("mcp");
    expect(contentsOf(plain, "start/kernel.ts")).toContain(
      "initialize_bouncer_middleware",
    );
    expect(contentsOf(plain, "config/auth.ts")).not.toContain("tokensGuard");
    expect(contentsOf(plain, "config/shield.ts")).not.toContain("/mcp");
    expect(contentsOf(plain, "README.md")).not.toContain("/mcp");
    expect(contentsOf(plain, "UI.md")).not.toContain("MCP");
  });

  it("asks the agent for a multi-step plan before UI code", () => {
    expect(contentsOf(files, "UI.md")).toContain(
      "1. Before writing any code, write a multi-step implementation plan",
    );
  });

  it("carries the design tokens into the stylesheet", () => {
    const tokens = {
      ...SHADCN_DEFAULT_TOKENS,
      primary: "#0f766e",
      radius: "0.5rem",
    };
    const themed = emitProject(
      inputFor({ design: { kind: "inferred", tokens, provenance: [] } }),
    );
    const css = contentsOf(themed, "inertia/css/app.css");
    expect(css).toContain("--primary: #0f766e;");
    expect(css).toContain("--radius: 0.5rem;");
  });
});

class FakeRunner implements CommandRunner {
  readonly calls: string[] = [];
  constructor(private readonly respond: (line: string) => CommandResult) {}
  async run(command: string, args: readonly string[]): Promise<CommandResult> {
    const line = [command, ...args].join(" ");
    this.calls.push(line);
    return this.respond(line);
  }
}

const success: CommandResult = { code: 0, timedOut: false, output: "11.0.0" };

describe("starter kit database patches", () => {
  // Verbatim excerpts of the AdonisJS 7 Vue starter kit.
  const kitEnv = `# App
APP_KEY=key

# Session
SESSION_DRIVER=cookie

# Database (file name inside ./tmp)
DB_DATABASE=db.sqlite3`;
  const kitEnvTest = `SESSION_DRIVER=memory

# Dedicated test database. The test runner migrates and truncates it,
# so it must never point at the development database.
DB_DATABASE=test.sqlite3
`;
  const kitEnvSchema = `export default await Env.create(new URL('../', import.meta.url), {
  // Session
  SESSION_DRIVER: Env.schema.enum(['cookie', 'memory', 'database'] as const),

  // Database
  DB_DATABASE: Env.schema.string(),
})
`;
  const kitDatabase = `import env from '#start/env'
import app from '@adonisjs/core/services/app'
import { defineConfig } from '@adonisjs/lucid'

const dbConfig = defineConfig({
  connection: 'sqlite',
  connections: {
    sqlite: {
      client: 'better-sqlite3',
      connection: {
        filename: app.tmpPath(env.get('DB_DATABASE')),
      },
    },
  },
})
`;
  const kitRc = `  metaFiles: [
    {
      pattern: 'resources/views/**/*.edge',
      reloadServer: false,
    },
    {
      pattern: 'public/**',
      reloadServer: false,
    },
  ],
`;
  const occurrences = (text: string, needle: string): number =>
    text.split(needle).length - 1;

  it("replaces the SQLite file name with one PostgreSQL connection", () => {
    const env = cloudEnvFile(kitEnv, "buy_desk") ?? "";
    expect(occurrences(env, "DB_DATABASE=")).toBe(1);
    expect(env).toContain("DB_HOST=127.0.0.1\nDB_PORT=5432");
    expect(env).toContain("DB_DATABASE=buy_desk");
    expect(env).not.toContain("sqlite");

    const schema = cloudEnvSchema(kitEnvSchema) ?? "";
    expect(occurrences(schema, "DB_DATABASE:")).toBe(1);
    expect(schema).toContain("DB_HOST: Env.schema.string({ format: 'host' })");

    expect(cloudEnvTestFile(kitEnvTest, "buy_desk")).toContain(
      "DB_DATABASE=buy_desk_test",
    );
  });

  it("keeps the local SQLite file in ./storage", () => {
    const config = localDatabaseConfig(kitDatabase) ?? "";
    expect(config).toContain(
      "filename: `${process.cwd()}/storage/${env.get('DB_DATABASE')}`",
    );
    expect(config).not.toContain("services/app");
    expect(localEnvFile(kitEnv)).toContain(
      "# Database (file name inside ./storage)",
    );
  });

  it("ships ./storage with the production build", () => {
    expect(localBuildRc(kitRc)).toContain(
      "    {\n      pattern: 'storage/.gitkeep',\n      reloadServer: false,\n    },\n  ],",
    );
  });

  it("fails loudly when the kit changes shape", () => {
    expect(cloudEnvFile("# Session\n", "x")).toBeUndefined();
    expect(cloudEnvSchema("  // Session\n")).toBeUndefined();
    expect(
      localBuildRc(kitRc.replace("public/**", "public/*")),
    ).toBeUndefined();
    expect(
      localDatabaseConfig(
        kitDatabase.replace("env.get('DB_DATABASE')", "'db'"),
      ),
    ).toBeUndefined();
  });
});

describe("generator preconditions", () => {
  it("refuses a non-empty output directory before running anything", async () => {
    await mkdir(join(root, "out"), { recursive: true });
    await writeFile(join(root, "out", "keep.txt"), "mine");
    const runner = new FakeRunner(() => success);

    const result = await new AdonisGenerator({
      runner,
      nodeVersion: "24.11.0",
    }).generate(inputFor());

    expect(result).toMatchObject({
      ok: false,
      error: { tag: "output_not_empty" },
    });
    expect(runner.calls).toEqual(["npm --version"]);
  });

  it("removes its partial output when a step fails", async () => {
    const runner = new FakeRunner((line) =>
      line.startsWith("npm create")
        ? { code: 1, timedOut: false, output: "network unreachable" }
        : success,
    );

    const result = await new AdonisGenerator({
      runner,
      nodeVersion: "24.11.0",
    }).generate(inputFor());

    expect(result).toMatchObject({
      ok: false,
      error: { tag: "generation_failed", step: "scaffold" },
    });
    expect(await readdir(root)).toEqual([]);
  });

  it("compares versions numerically", () => {
    expect(atLeast("v24.11.0", [24, 11, 0])).toBe(true);
    expect(atLeast("24.9.9", [24, 11, 0])).toBe(false);
    expect(atLeast("100.0.0", [24, 11, 0])).toBe(true);
  });
});
