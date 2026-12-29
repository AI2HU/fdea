/**
 * Cloud mode against a real PostgreSQL. Skipped unless FDEA_TEST_DATABASE_URL
 * points at a disposable database: the suite drops and recreates its tables.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { unzipSync } from "fflate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FdeaService } from "../src/application/FdeaService.js";
import type { ApplicationGenerator } from "../src/application/ports.js";
import { AccountRepository } from "../src/accounts/AccountRepository.js";
import { JobLedger } from "../src/cloud/GenerationJobs.js";
import { GenerateWorker } from "../src/cloud/GenerateWorker.js";
import { createCloudService } from "../src/composition.js";
import { migrate, pendingMigrations } from "../src/db/migrations.js";
import { createPool, type Db } from "../src/db/pool.js";
import { ok } from "../src/domain/result.js";
import {
  startHttpMcpServer,
  type RunningHttpServer,
} from "../src/server/http.js";
import { MemoryBlobStore } from "../src/storage/BlobStore.js";
import { PROCESS_TEXT, purchaseModel } from "./fixtures.js";

const url = process.env["FDEA_TEST_DATABASE_URL"];

const generator: ApplicationGenerator = {
  generate: async (input) => {
    await mkdir(input.outDir, { recursive: true });
    await writeFile(join(input.outDir, "UI.md"), "# UI");
    await writeFile(join(input.outDir, "ROADMAP.md"), input.roadmap);
    return ok({
      output_dir: input.outDir,
      generated_at: "2026-01-01T00:00:00.000Z",
      scaffold: { kit: "fake", command: "fake" },
      fidelity: input.fidelity,
      stack: input.stack,
      deployment: input.deployment,
      rbac: input.rbac,
      mcp: input.mcp,
      design_kind: input.design.kind,
      files: ["UI.md", "ROADMAP.md"],
      ui_backlog: [],
      verification: { typecheck: "passed", build: "passed" },
      limitations: [],
    });
  },
  backlog: () => [],
};

describe.skipIf(url === undefined)("cloud mode on PostgreSQL", () => {
  let db: Db;
  let blobs: MemoryBlobStore;
  let accounts: AccountRepository;
  let worker: GenerateWorker;
  let http: RunningHttpServer;
  const services = new Map<string, FdeaService>();
  const serviceFor = (accountId: string): FdeaService => {
    let service = services.get(accountId);
    if (service === undefined) {
      service = createCloudService({
        db,
        blobs,
        accountId,
        signedUrlSeconds: 600,
        generator,
        ocr: {
          recognize: async () => ({
            text: "",
            confidence: 0,
            limitation: "stub",
          }),
        },
        notifyWorker: () => worker.notify(),
      });
      services.set(accountId, service);
    }
    return service;
  };

  const connect = async (key: string | undefined) => {
    const client = new Client({ name: "fdea-test", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(http.url), {
      requestInit:
        key === undefined
          ? {}
          : { headers: { authorization: `Bearer ${key}` } },
    });
    // The SDK's transport type predates exactOptionalPropertyTypes.
    await client.connect(
      transport as unknown as Parameters<typeof client.connect>[0],
    );
    return client;
  };

  const callJson = async (client: Client, name: string, args: unknown) => {
    const result = await client.callTool({
      name,
      arguments: args as Record<string, unknown>,
    });
    const [content] = result.content as { type: string; text: string }[];
    return {
      isError: result.isError === true,
      value: JSON.parse(content?.text ?? "null") as Record<string, unknown>,
    };
  };

  beforeAll(async () => {
    db = createPool(url ?? "");
    await db.query(
      "DROP TABLE IF EXISTS generation_jobs, projects, api_keys, accounts, fdea_migrations CASCADE",
    );
    blobs = new MemoryBlobStore();
    accounts = new AccountRepository(db);
    worker = new GenerateWorker({
      ledger: new JobLedger(db),
      serviceFor,
      concurrency: 2,
      pollMs: 200,
      log: () => undefined,
    });
  });

  afterAll(async () => {
    await http?.close();
    await worker?.stop();
    await db?.end();
  });

  it("migrates once", async () => {
    const all = ["0001_cloud_foundation", "0002_approval_secrets"];
    expect(await pendingMigrations(db)).toEqual(all);
    expect(await migrate(db)).toEqual(all);
    expect(await migrate(db)).toEqual([]);
    expect(await pendingMigrations(db)).toEqual([]);
  });

  it("creates accounts and resolves, then revokes, API keys", async () => {
    const acme = await accounts.create("acme");
    await expect(accounts.create("acme")).rejects.toThrow(/taken/);
    await expect(accounts.create("Bad Handle")).rejects.toThrow(/handle/);
    const key = await accounts.createKey("acme");
    expect((await accounts.resolve(key.key))?.id).toBe(acme.id);
    const tampered = `${key.key.slice(0, -1)}${key.key.endsWith("A") ? "B" : "A"}`;
    expect(await accounts.resolve(tampered)).toBeUndefined();
    expect((await accounts.list())[0]).toMatchObject({
      handle: "acme",
      active_keys: 1,
    });
    await accounts.revokeKey(key.prefix);
    expect(await accounts.resolve(key.key)).toBeUndefined();
    await expect(accounts.revokeKey(key.prefix)).rejects.toThrow(
      /No active key/,
    );
  });

  it("gives an account one approval secret, apart from its API keys", async () => {
    expect((await accounts.list())[0]?.has_approval_secret).toBe(false);
    const { approval_secret: first } =
      await accounts.createApprovalSecret("acme");
    expect((await accounts.resolveApprover(first))?.handle).toBe("acme");
    expect((await accounts.list())[0]?.has_approval_secret).toBe(true);
    const { approval_secret: second } =
      await accounts.createApprovalSecret("acme");
    expect(await accounts.resolveApprover(first)).toBeUndefined();
    expect((await accounts.resolveApprover(second))?.handle).toBe("acme");
    const tampered = `${second.slice(0, -1)}${second.endsWith("A") ? "B" : "A"}`;
    expect(await accounts.resolveApprover(tampered)).toBeUndefined();

    const { key } = await accounts.createKey("acme");
    expect(await accounts.resolveApprover(key)).toBeUndefined();
    expect(await accounts.resolve(second)).toBeUndefined();
    const stored = await db.query("SELECT * FROM accounts");
    expect(JSON.stringify(stored.rows)).not.toContain(second);
    await expect(accounts.createApprovalSecret("nobody")).rejects.toThrow(
      /Unknown account/,
    );
  });

  it("serves MCP over HTTP to authenticated accounts only, isolated per account", async () => {
    http = await startHttpMcpServer({
      host: "127.0.0.1",
      port: 0,
      authenticate: (apiKey) => accounts.resolve(apiKey),
      authenticateApprover: (secret) => accounts.resolveApprover(secret),
      serviceFor,
      log: () => undefined,
    });
    await worker.start();

    const anonymous = await fetch(http.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("www-authenticate")).toContain("Bearer");
    await expect(connect("fdea_00000000_nope")).rejects.toThrow();

    await accounts.create("globex");
    const acmeKey = (await accounts.createKey("acme")).key;
    const globexKey = (await accounts.createKey("globex")).key;
    const acme = await connect(acmeKey);
    const globex = await connect(globexKey);

    const tools = (await acme.listTools()).tools.map((tool) => tool.name);
    expect(tools).toContain("get_implementation_plan");

    const created = await callJson(acme, "create_project", {
      name: "Buy Desk",
      skip_pain: true,
    });
    expect(created.isError).toBe(false);
    expect(created.value["delivery"]).toBe("cloud");
    const projectId = created.value["project_id"] as string;

    const foreign = await callJson(globex, "project_status", {
      project_id: projectId,
    });
    expect(foreign.isError).toBe(true);
    expect(JSON.stringify(foreign.value)).toContain("project_not_found");

    const path = await callJson(acme, "ingest_source", {
      project_id: projectId,
      path: "/etc/hosts",
    });
    expect(path.isError).toBe(true);
    const internal = await callJson(acme, "ingest_source", {
      project_id: projectId,
      url: "http://169.254.169.254/latest/meta-data/",
    });
    expect(internal.isError).toBe(true);
    expect(JSON.stringify(internal.value)).toMatch(/public address/);

    const source = await callJson(acme, "ingest_source", {
      project_id: projectId,
      inline: { name: "process.md", text: PROCESS_TEXT },
    });
    expect(source.isError).toBe(false);
    const sourceId = source.value["id"] as string;
    const read = await callJson(acme, "read_source", {
      project_id: projectId,
      source_id: sourceId,
    });
    expect(read.value["text"]).toBe(PROCESS_TEXT);

    await callJson(acme, "submit_process_model", {
      project_id: projectId,
      model: purchaseModel(sourceId),
    });
    await callJson(acme, "answer_clarifications", {
      project_id: projectId,
      answers: [
        { id: "directive:fidelity", answer: "foundation" },
        { id: "directive:stack", answer: "static" },
      ],
    });
    const clarifications = await callJson(acme, "list_clarifications", {
      project_id: projectId,
    });
    const open = (
      clarifications.value["clarifications"] as { id: string; status: string }[]
    ).filter((item) => item.status === "open");
    if (open.length > 0) {
      await callJson(acme, "answer_clarifications", {
        project_id: projectId,
        answers: open.map((item) => ({ id: item.id, answer: "As stated." })),
      });
    }

    const queued = await callJson(acme, "generate_application", {
      project_id: projectId,
    });
    expect(queued.isError).toBe(false);
    expect(["queued", "running", "succeeded"]).toContain(
      queued.value["status"],
    );
    const again = await callJson(acme, "generate_application", {
      project_id: projectId,
    });
    if (again.value["status"] !== "succeeded") {
      expect(again.value["job_id"]).toBe(queued.value["job_id"]);
    }

    let job: Record<string, unknown> | undefined;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const status = await callJson(acme, "project_status", {
        project_id: projectId,
      });
      job = status.value["generation_job"] as Record<string, unknown>;
      if (job["status"] === "succeeded" || job["status"] === "failed") break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(job?.["status"]).toBe("succeeded");
    expect(job?.["artifact_url"]).toMatch(
      /^memory:\/\/accounts\/acc_[0-9a-f]+\/projects\//,
    );

    const key = String(job?.["artifact_url"])
      .replace(/^memory:\/\//, "")
      .replace(/\?.*$/, "");
    const archive = await blobs.get(key);
    expect(archive).toBeDefined();
    const entries = Object.keys(unzipSync(archive ?? new Uint8Array()));
    expect(entries.sort()).toEqual(["buy-desk/ROADMAP.md", "buy-desk/UI.md"]);

    const plan = await callJson(acme, "get_implementation_plan", {
      project_id: projectId,
    });
    expect(plan.value["artifact"]).toMatchObject({ status: "succeeded" });

    await acme.close();
    await globex.close();
  });
});
