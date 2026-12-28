import { appendFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, basename, join } from "node:path";
import type {
  ApplicationGenerator,
  GenerationInput,
} from "../../application/ports.js";
import type { ProcessModel } from "../../contracts/processModel.js";
import type {
  GenerationResult,
  UiBacklogItem,
} from "../../contracts/project.js";
import type { FdeaError, Result } from "../../domain/result.js";
import { SpawnRunner, tail, type CommandRunner } from "../runner.js";
import {
  execStep,
  generateInto,
  MINUTE,
  StepFailure,
  writeAll,
} from "../workspace.js";
import {
  cloudDatabaseConfig,
  cloudEnvFile,
  cloudEnvSchema,
  cloudEnvTestFile,
  gitignoreForLocal,
  localBuildRc,
  localDatabaseConfig,
  localEnvFile,
} from "./database.js";
import {
  databaseName,
  emitProject,
  KIT_FILES_TO_REMOVE,
} from "./emitProject.js";
import { validatorFieldNames } from "./emitData.js";
import { MCP_ROUTE } from "./emitHttp.js";
import { ensureMcpRc } from "./emitMcp.js";
import {
  driveConfig,
  ensureMailDriveRc,
  mailConfig,
  mailDriveEnvFile,
  mailDriveEnvSchema,
} from "./mailDrive.js";
import { file } from "../files.js";
import { backlogItems, uiBacklog } from "./emitUi.js";
import { buildPlan } from "./plan.js";

const SCAFFOLD_ARGS = ["--kit=vue", "--pkg=npm", "--skip-migrations"] as const;
const UI_PACKAGES = [
  "tailwindcss",
  "@tailwindcss/vite",
  "clsx",
  "tailwind-merge",
  "class-variance-authority",
] as const;

export interface AdonisGeneratorOptions {
  readonly runner?: CommandRunner;
  readonly nodeVersion?: string;
}

export class AdonisGenerator implements ApplicationGenerator {
  private readonly runner: CommandRunner;
  private readonly nodeVersion: string | undefined;

  constructor(options: AdonisGeneratorOptions = {}) {
    this.runner = options.runner ?? new SpawnRunner();
    this.nodeVersion = options.nodeVersion;
  }

  generate(
    input: GenerationInput,
  ): Promise<Result<GenerationResult, FdeaError>> {
    return generateInto(
      this.runner,
      this.nodeVersion ?? process.versions.node,
      input.outDir,
      (outDir) => this.run(input, outDir),
    );
  }

  backlog(model: ProcessModel): UiBacklogItem[] {
    return backlogItems(uiBacklog(buildPlan(model)));
  }

  private exec(
    step: string,
    cwd: string,
    command: string,
    args: readonly string[],
    timeoutMs: number,
  ): Promise<string> {
    return execStep(this.runner, step, cwd, command, args, timeoutMs);
  }

  private async run(
    input: GenerationInput,
    outDir: string,
  ): Promise<GenerationResult> {
    const name = basename(outDir);
    const scaffoldArgs = [
      "create",
      "adonisjs@latest",
      name,
      "--",
      ...SCAFFOLD_ARGS,
    ];
    await this.exec(
      "scaffold",
      dirname(outDir),
      "npm",
      scaffoldArgs,
      15 * MINUTE,
    );
    await this.exec(
      "install_ui_dependencies",
      outDir,
      "npm",
      ["install", "--save", ...UI_PACKAGES],
      10 * MINUTE,
    );
    await this.exec(
      "install_bouncer",
      outDir,
      "node",
      ["ace", "add", "@adonisjs/bouncer", "--package-manager=npm"],
      10 * MINUTE,
    );
    if (input.mcp) {
      await this.exec(
        "install_mcp",
        outDir,
        "npm",
        ["install", "--save", "@jrmc/adonis-mcp"],
        10 * MINUTE,
      );
    }

    for (const path of KIT_FILES_TO_REMOVE) {
      await rm(join(outDir, path), { force: true });
    }
    const plan = buildPlan(input.model);
    const files = [...emitProject(input), file("ROADMAP.md", input.roadmap)];
    await writeAll(outDir, files);

    await appendFile(
      join(outDir, "start", "validator.ts"),
      validatorFieldNames(plan.entities),
    );
    await this.configureDatabase(input, outDir);

    // Defer MCP provider registration until after migrate: ace boots providers
    // during codegen/migrate, and MCP tools import models that extend
    // #database/schema classes produced by Lucid schemaGeneration on migrate.
    await this.exec("codegen", outDir, "node", ["ace", "codegen"], 5 * MINUTE);
    await this.exec(
      "migrate",
      outDir,
      "node",
      ["ace", "migration:run"],
      5 * MINUTE,
    );
    if (input.mcp) {
      await this.configureMcp(outDir);
      await appendFile(join(outDir, "start", "routes.ts"), `\n${MCP_ROUTE}`);
    }
    await rm(join(outDir, "tmp", "db.sqlite3"), { force: true });
    await rm(join(outDir, "storage", "db.sqlite3"), { force: true });

    if (input.deployment === "cloud")
      await this.switchToPostgres(outDir, input.projectName);
    await this.configureMailAndDrive(outDir, input.model.title);

    const backlog = uiBacklog(plan);
    const limitations = [
      `Codegen emits the foundation only (data, HTTP, auth,${input.mcp ? " MCP," : ""} design tokens, shell). Process Inertia pages are typed stubs with no UI — write a multi-step plan from UI.md, then replace them with full creative freedom.`,
      "The foundation shell uses a light theme; process UI may change that.",
      "The design font is applied by name; web fonts are not bundled.",
      "Sign-up is closed; create users with `node ace user:create`.",
      "Mail uses Amazon SES through the SES_* variables; file storage uses Amazon S3 through the S3_* variables.",
      ...(!input.mcp
        ? ["MCP is off: the application exposes no `/mcp` endpoint for agents."]
        : input.rbac
          ? [
              "Agents authenticate to `/mcp` with a bearer access token from `node ace mcp:token`.",
              "MCP tools enforce the same RBAC permissions as the UI through Bouncer policies.",
            ]
          : [
              "Agents authenticate to `/mcp` with a bearer access token from `node ace mcp:token`.",
              "RBAC is off: every authenticated MCP token may call every process tool.",
            ]),
      ...(input.mockData === undefined
        ? []
        : [
            "Prototype: the database holds mock data only. Load it with `node ace db:seed` (database/seeders/mock_data_seeder.ts).",
          ]),
    ];
    if (
      input.deployment === "local" &&
      input.model.entities.some((entity) =>
        entity.fields.some((field) => field.type === "decimal"),
      )
    ) {
      limitations.push(
        "SQLite stores decimal values as floating-point numbers.",
      );
    }
    if (input.deployment === "cloud") {
      limitations.push(
        "Schema classes were generated against SQLite; PostgreSQL was not run during generation.",
        "The PostgreSQL connection uses the DB_* variables without TLS options.",
      );
    }

    const format = await this.runner.run(
      "npx",
      [
        "prettier",
        "--write",
        "app",
        "commands",
        "database",
        "start",
        "inertia",
        "config",
      ],
      { cwd: outDir, timeoutMs: 5 * MINUTE },
    );
    if (format.code !== 0) {
      limitations.push(
        `Generated sources were not formatted: ${tail(format.output, 500)}`,
      );
    }

    const typecheck = await this.runner.run("npm", ["run", "typecheck"], {
      cwd: outDir,
      timeoutMs: 10 * MINUTE,
    });
    const passed = typecheck.code === 0 && !typecheck.timedOut;
    if (!passed) {
      limitations.push(
        "The generated application did not pass its TypeScript check; see verification output.",
      );
    }

    const build = await this.runner.run("node", ["ace", "build"], {
      cwd: outDir,
      timeoutMs: 10 * MINUTE,
    });
    const built = build.code === 0 && !build.timedOut;
    await rm(join(outDir, "build"), { recursive: true, force: true });
    await rm(join(outDir, "public", "assets"), {
      recursive: true,
      force: true,
    });
    if (!built) {
      limitations.push("The production build failed; see verification output.");
    }

    return {
      output_dir: outDir,
      generated_at: new Date().toISOString(),
      scaffold: {
        kit: "adonisjs/starter-kits inertia-vue",
        command: `npm ${scaffoldArgs.join(" ")}`,
      },
      fidelity: input.fidelity,
      stack: "fullstack",
      deployment: input.deployment,
      rbac: input.rbac,
      mcp: input.mcp,
      design_kind: input.design.kind,
      files: files.map((generated) => generated.path),
      ui_backlog: backlogItems(backlog),
      verification: {
        typecheck: passed ? "passed" : "failed",
        build: built ? "passed" : "failed",
        ...(passed && built
          ? {}
          : {
              output: tail(passed ? build.output : typecheck.output, 6000),
            }),
      },
      limitations,
    };
  }

  private async configureMcp(outDir: string): Promise<void> {
    const rcPath = join(outDir, "adonisrc.ts");
    const patched = ensureMcpRc(await readFile(rcPath, "utf8"));
    if (patched === undefined) {
      throw new StepFailure(
        "configure_mcp",
        "adonisrc.ts has an unexpected shape after installing Bouncer",
      );
    }
    await writeFile(rcPath, patched);
  }

  private async configureDatabase(
    input: GenerationInput,
    outDir: string,
  ): Promise<void> {
    if (input.deployment !== "local") return;
    const configPath = join(outDir, "config", "database.ts");
    const patched = localDatabaseConfig(await readFile(configPath, "utf8"));
    if (patched === undefined) {
      throw new StepFailure(
        "configure_database",
        "the starter kit database configuration has an unexpected shape",
      );
    }
    await writeFile(configPath, patched);
    await this.patchEnvFiles(outDir, [".env.example", ".env"], localEnvFile);
    await mkdir(join(outDir, "storage"), { recursive: true });
    await writeFile(join(outDir, "storage", ".gitkeep"), "");
    const rcPath = join(outDir, "adonisrc.ts");
    const rc = localBuildRc(await readFile(rcPath, "utf8"));
    if (rc === undefined) {
      throw new StepFailure(
        "configure_database",
        "adonisrc.ts has no public/** metaFiles entry to follow",
      );
    }
    await writeFile(rcPath, rc);
    const ignorePath = join(outDir, ".gitignore");
    await writeFile(
      ignorePath,
      gitignoreForLocal(await readFile(ignorePath, "utf8")),
    );
  }

  /** Patches each env file that exists; a file of an unexpected shape fails the step. */
  private async patchEnvFiles(
    outDir: string,
    envFiles: readonly string[],
    patch: (source: string) => string | undefined,
  ): Promise<void> {
    for (const envFile of envFiles) {
      const path = join(outDir, envFile);
      const source = await readFile(path, "utf8").catch(() => undefined);
      if (source === undefined) continue;
      const updated = patch(source);
      if (updated === undefined) {
        throw new StepFailure(
          "configure_database",
          `${envFile} has an unexpected shape`,
        );
      }
      await writeFile(path, updated);
    }
  }

  private async switchToPostgres(outDir: string, name: string): Promise<void> {
    await writeFile(
      join(outDir, "config", "database.ts"),
      cloudDatabaseConfig(),
    );
    const envSchemaPath = join(outDir, "start", "env.ts");
    const schema = cloudEnvSchema(await readFile(envSchemaPath, "utf8"));
    if (schema === undefined) {
      throw new StepFailure(
        "configure_database",
        "start/env.ts has an unexpected shape",
      );
    }
    await writeFile(envSchemaPath, schema);
    const database = databaseName(name);
    await this.patchEnvFiles(outDir, [".env.example", ".env"], (source) =>
      cloudEnvFile(source, database),
    );
    await this.patchEnvFiles(outDir, [".env.test"], (source) =>
      cloudEnvTestFile(source, database),
    );
    await this.exec(
      "install_postgres",
      outDir,
      "npm",
      ["install", "--save", "pg"],
      10 * MINUTE,
    );
    await this.exec(
      "remove_sqlite",
      outDir,
      "npm",
      ["uninstall", "--save", "better-sqlite3"],
      10 * MINUTE,
    );
  }

  private async configureMailAndDrive(
    outDir: string,
    fromName: string,
  ): Promise<void> {
    await this.exec(
      "install_mail_drive",
      outDir,
      "npm",
      [
        "install",
        "--save",
        "@adonisjs/mail",
        "@adonisjs/drive",
        "@aws-sdk/client-sesv2",
        "@aws-sdk/client-s3",
        "@aws-sdk/s3-request-presigner",
      ],
      10 * MINUTE,
    );

    await writeFile(join(outDir, "config", "mail.ts"), mailConfig());
    await writeFile(join(outDir, "config", "drive.ts"), driveConfig());

    const rcPath = join(outDir, "adonisrc.ts");
    const patchedRc = ensureMailDriveRc(await readFile(rcPath, "utf8"));
    if (patchedRc === undefined) {
      throw new StepFailure(
        "configure_mail_drive",
        "adonisrc.ts has an unexpected shape after installing mail and drive",
      );
    }
    await writeFile(rcPath, patchedRc);

    const envSchemaPath = join(outDir, "start", "env.ts");
    const schema = mailDriveEnvSchema(await readFile(envSchemaPath, "utf8"));
    if (schema === undefined) {
      throw new StepFailure(
        "configure_mail_drive",
        "start/env.ts has an unexpected shape",
      );
    }
    await writeFile(envSchemaPath, schema);

    for (const envFile of [".env.example", ".env"]) {
      const path = join(outDir, envFile);
      const source = await readFile(path, "utf8").catch(() => undefined);
      if (source === undefined) continue;
      const updated = mailDriveEnvFile(source, fromName);
      if (updated === undefined) {
        throw new StepFailure(
          "configure_mail_drive",
          `${envFile} has an unexpected shape`,
        );
      }
      await writeFile(path, updated);
    }
  }
}
