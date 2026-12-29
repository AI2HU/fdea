import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unzipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FdeaService } from "../src/application/FdeaService.js";
import type {
  ApplicationGenerator,
  GenerationInput,
  GenerationJobView,
  GenerationQueue,
} from "../src/application/ports.js";
import { callTool } from "../src/application/tools.js";
import {
  apiKeyPrefix,
  approvalSecretPrefix,
  bearerToken,
  hashCredential,
  issueApiKey,
  issueApprovalSecret,
  matchesHash,
} from "../src/accounts/keys.js";
import { readCloudConfig } from "../src/cloud/config.js";
import { GenerateWorker } from "../src/cloud/GenerateWorker.js";
import type { JobLedger } from "../src/cloud/GenerationJobs.js";
import { zipDirectory } from "../src/cloud/ZipPackager.js";
import { ok } from "../src/domain/result.js";
import { isPublicAddress } from "../src/ingestion/publicAddress.js";
import { DiskProjectStore } from "../src/store/DiskProjectStore.js";
import { PNG_1X1, PROCESS_TEXT, purchaseModel } from "./fixtures.js";

let home: string;
let generated: GenerationInput[];
let jobs: GenerationJobView[];
let packed: string[];
let verification: {
  typecheck: "passed" | "failed";
  build: "passed" | "failed";
};
let service: FdeaService;

const generator: ApplicationGenerator = {
  generate: async (input) => {
    generated.push(input);
    await mkdir(input.outDir, { recursive: true });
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
      files: ["ROADMAP.md"],
      ui_backlog: generator.backlog(input.model, input.stack).map((item) => ({
        ...item,
        props: [...item.props],
      })),
      verification,
      limitations: [],
    });
  },
  backlog: () => [
    {
      page: "purchase_requests/index",
      route: "/purchase-requests/",
      purpose: "List Purchase Requests",
      props: ["purchaseRequests: CollectionEntry<'purchase_requests'>[]"],
    },
  ],
};

/** Disk-backed state, but stored files are reported as signed URLs. */
class SignedDiskStore extends DiskProjectStore {
  override async sourceMediaLocation(reference: string) {
    return ok(`https://signed.test/${encodeURIComponent(reference)}`);
  }
}

const queue: GenerationQueue = {
  enqueue: async () => {
    const job: GenerationJobView = {
      job_id: `job_${jobs.length + 1}`,
      status: "queued",
      error: undefined,
      artifact_url: undefined,
      artifact_url_expires_at: undefined,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
    };
    jobs.push(job);
    return ok(job);
  },
  latest: async () => ok(jobs.at(-1)),
};

const call = async (name: Parameters<typeof callTool>[1], input: unknown) => {
  const result = await callTool(service, name, input);
  if (!result.ok) throw new Error(`${name}: ${JSON.stringify(result.error)}`);
  return result.value as Record<string, unknown>;
};

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "fdea-cloud-test-"));
  generated = [];
  jobs = [];
  verification = { typecheck: "passed", build: "passed" };
  packed = [];
  service = new FdeaService({
    store: new SignedDiskStore(home),
    ocr: {
      recognize: async () => ({ text: "", confidence: 0, limitation: "stub" }),
    },
    generator,
    delivery: {
      mode: "cloud",
      queue,
      packager: {
        pack: async ({ directory, jobId }) => {
          packed.push(directory);
          return ok({ objectKey: `artifacts/${jobId}.zip` });
        },
      },
    },
  });
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** A skip_pain static foundation: the shortest path to a ready project. */
const readyProject = async (): Promise<string> => {
  const project = await call("create_project", {
    name: "Buy Desk",
    skip_pain: true,
  });
  const projectId = project["project_id"] as string;
  const source = await call("ingest_source", {
    project_id: projectId,
    inline: { name: "process.md", text: PROCESS_TEXT },
  });
  await call("submit_process_model", {
    project_id: projectId,
    model: purchaseModel(source["id"] as string),
  });
  await call("answer_clarifications", {
    project_id: projectId,
    answers: [
      { id: "directive:fidelity", answer: "foundation" },
      { id: "directive:stack", answer: "static" },
    ],
  });
  const open = (await call("list_clarifications", { project_id: projectId }))[
    "clarifications"
  ] as { id: string; status: string }[];
  const remaining = open.filter((item) => item.status === "open");
  if (remaining.length > 0) {
    await call("answer_clarifications", {
      project_id: projectId,
      answers: remaining.map((item) => ({ id: item.id, answer: "As stated." })),
    });
  }
  const status = await call("project_status", { project_id: projectId });
  expect(status["blockers"]).toEqual([]);
  return projectId;
};

describe("cloud delivery", () => {
  it("creates projects without out_dir and refuses local paths", async () => {
    const project = await call("create_project", { name: "Buy Desk" });
    expect(project["delivery"]).toBe("cloud");
    expect(project).not.toHaveProperty("out_dir");

    const refused = await callTool(service, "ingest_source", {
      project_id: project["project_id"],
      path: "/etc/hosts",
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.message).toMatch(/inline/);
  });

  it("lists stored images as signed media URLs", async () => {
    const project = await call("create_project", { name: "Brand" });
    const projectId = project["project_id"] as string;
    await call("ingest_source", {
      project_id: projectId,
      role: "design",
      inline: { name: "logo.png", base64: PNG_1X1, media_type: "image/png" },
    });
    const listed = await call("list_sources", { project_id: projectId });
    const [source] = listed["sources"] as Record<string, unknown>[];
    expect(source?.["media_url"]).toMatch(/^https:\/\/signed\.test\//);
    expect(source).not.toHaveProperty("stored_path");
  });

  it("links unverified evidence to a signed URL of its image", async () => {
    const project = await call("create_project", {
      name: "Brand",
      skip_pain: true,
    });
    const projectId = project["project_id"] as string;
    const image = await call("ingest_source", {
      project_id: projectId,
      inline: { name: "form.png", base64: PNG_1X1, media_type: "image/png" },
    });
    const evidence = [
      { source_id: image["id"], quote: "A stamp reads approved" },
    ];
    const result = await call("submit_process_model", {
      project_id: projectId,
      model: {
        title: "Purchases",
        summary: "Clerks buy.",
        actors: [{ id: "clerk", name: "Clerk", evidence }],
        entities: [],
        steps: [],
        unknowns: [],
      },
    });
    const [item] = result["unverified_evidence"] as Record<string, unknown>[];
    expect(item?.["image"]).toMatch(/^https:\/\/signed\.test\//);
  });

  it("queues generation, runs the job into a workdir and records the artifact", async () => {
    const projectId = await readyProject();

    const queued = await call("generate_application", {
      project_id: projectId,
    });
    expect(queued["status"]).toBe("queued");
    expect(queued["job_id"]).toBe("job_1");
    expect(generated).toHaveLength(0);

    const status = await call("project_status", { project_id: projectId });
    expect((status["generation_job"] as GenerationJobView).status).toBe(
      "queued",
    );

    const workdir = join(home, "work");
    const ran = await service.runGenerationJob({
      project_id: projectId,
      job_id: "job_1",
      workdir,
    });
    expect(ran.ok).toBe(true);
    expect(generated[0]?.outDir).toBe(join(workdir, "buy-desk"));
    expect(packed).toEqual([join(workdir, "buy-desk")]);
    const roadmap = await readFile(
      join(workdir, "buy-desk", "ROADMAP.md"),
      "utf8",
    );
    expect(roadmap).toContain("# Roadmap");
    expect(roadmap).toContain("src/pages/purchase_requests/index.astro");
    expect(roadmap).not.toContain("Download the generated application");

    const after = await call("project_status", { project_id: projectId });
    const generation = after["generation"] as Record<string, unknown>;
    expect(generation["artifact"]).toEqual({
      job_id: "job_1",
      object_key: "artifacts/job_1.zip",
    });
    expect(generation).not.toHaveProperty("output_dir");
  });

  it("returns an implementation plan that points the agent at the artifact", async () => {
    const projectId = await readyProject();
    const before = await call("get_implementation_plan", {
      project_id: projectId,
    });
    expect(before["artifact"]).toEqual({ status: "not_generated" });
    expect(before["next"]).toMatch(/generate_application/);

    jobs.push({
      job_id: "job_9",
      status: "succeeded",
      error: undefined,
      artifact_url: "https://signed.test/artifact.zip",
      artifact_url_expires_at: "2026-01-01T01:00:00.000Z",
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
    });
    const plan = await call("get_implementation_plan", {
      project_id: projectId,
    });
    expect(plan["artifact"]).toMatchObject({
      status: "succeeded",
      url: "https://signed.test/artifact.zip",
    });
    const steps = plan["steps"] as { id: string; detail: string }[];
    expect(steps.map((step) => step.id)).toEqual([
      "obtain_artifact",
      "verify_foundation",
      "write_plan",
      "layout",
      "page:purchase_requests/index",
      "final_verification",
    ]);
    expect(steps[0]?.detail).toContain("artifact.url");
    const constraints = (plan["constraints"] as string[]).join("\n");
    expect(constraints).toMatch(/static site cannot persist/);
    expect(plan["acceptance"]).toContain(
      "src/pages/purchase_requests/index.astro exists and serves /purchase-requests/.",
    );
  });

  it("reports a succeeded job whose application failed its checks", async () => {
    const projectId = await readyProject();
    verification = { typecheck: "failed", build: "failed" };
    const queued = await call("generate_application", {
      project_id: projectId,
    });
    const jobId = queued["job_id"] as string;
    const ran = await service.runGenerationJob({
      project_id: projectId,
      job_id: jobId,
      workdir: join(home, "work"),
    });
    expect(ran.ok).toBe(true);
    jobs[jobs.length - 1] = {
      ...(jobs.at(-1) as GenerationJobView),
      status: "succeeded",
      artifact_url: "https://signed.test/artifact.zip",
    };

    const status = await call("project_status", { project_id: projectId });
    expect(status["generation_job"]).toMatchObject({
      status: "succeeded",
      verification: { typecheck: "failed", build: "failed" },
    });
    const plan = await call("get_implementation_plan", {
      project_id: projectId,
    });
    expect(plan["artifact"]).toMatchObject({
      status: "succeeded",
      verification: { typecheck: "failed", build: "failed" },
    });
    expect(plan["next"]).toMatch(/failed its own checks/);

    // A newer job is not described by the previous generation's checks.
    jobs.push({ ...(jobs.at(-1) as GenerationJobView), job_id: "job_new" });
    const newer = await call("project_status", { project_id: projectId });
    expect(newer["generation_job"]).not.toHaveProperty("verification");
  });

  it("refuses an implementation plan before the project is ready", async () => {
    const project = await call("create_project", { name: "Early" });
    const result = await callTool(service, "get_implementation_plan", {
      project_id: project["project_id"],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.tag).toBe("not_ready");
  });
});

describe("API keys", () => {
  it("issues keys that resolve by prefix and verify by hash", () => {
    const issued = issueApiKey();
    expect(issued.value).toMatch(/^fdea_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/);
    expect(apiKeyPrefix(issued.value)).toBe(issued.prefix);
    expect(issued.hash).toBe(hashCredential(issued.value));
    expect(matchesHash(issued.value, issued.hash)).toBe(true);
    const tampered = `${issued.value.slice(0, -1)}${issued.value.endsWith("A") ? "B" : "A"}`;
    expect(matchesHash(tampered, issued.hash)).toBe(false);
    expect(apiKeyPrefix("fdea_nothex!_secret")).toBeUndefined();
  });

  it("tells approval secrets from keys", () => {
    const issued = issueApprovalSecret();
    expect(approvalSecretPrefix(issued.value)).toBe(issued.prefix);
    expect(matchesHash(issued.value, issued.hash)).toBe(true);
    expect(apiKeyPrefix(issued.value)).toBeUndefined();
    expect(approvalSecretPrefix(issueApiKey().value)).toBeUndefined();
  });

  it("reads bearer tokens", () => {
    expect(bearerToken("Bearer fdea_abc")).toBe("fdea_abc");
    expect(bearerToken("bearer  fdea_abc ")).toBe("fdea_abc");
    expect(bearerToken("Basic abc")).toBeUndefined();
    expect(bearerToken(undefined)).toBeUndefined();
  });
});

describe("cloud configuration", () => {
  const base = {
    DATABASE_URL: "postgres://localhost/fdea",
    S3_ACCESS_KEY_ID: "id",
    S3_SECRET_ACCESS_KEY: "secret",
    S3_REGION: "eu-west-3",
    S3_BUCKET: "fdea",
  };

  it("requires PostgreSQL and S3", () => {
    const missing = readCloudConfig({ DATABASE_URL: base.DATABASE_URL });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.issues.join("\n")).toContain("S3_BUCKET");
    }
  });

  it("applies defaults and CLI overrides", () => {
    const config = readCloudConfig(base, { port: 9000 });
    expect(config.ok).toBe(true);
    if (config.ok) {
      expect(config.value.host).toBe("127.0.0.1");
      expect(config.value.port).toBe(9000);
      expect(config.value.signedUrlSeconds).toBe(3600);
      expect(config.value.s3.endpoint).toBeUndefined();
      expect(config.value.publicUrl).toBeUndefined();
    }
  });

  it("takes the public URL of the approval page", () => {
    const publicUrl = (value: string) => {
      const config = readCloudConfig({ ...base, FDEA_PUBLIC_URL: value });
      return config.ok ? config.value.publicUrl : config.issues.join();
    };
    expect(publicUrl("https://example.com/fdea/")).toBe(
      "https://example.com/fdea",
    );
    expect(publicUrl("")).toBeUndefined();
    for (const wrong of [
      "https://example.com/mcp",
      "https://example.com/mcp/",
      "https://example.com/?a=1",
      "https://example.com/#top",
      "https://me:pw@example.com",
    ]) {
      expect(publicUrl(wrong), wrong).toContain("base address");
    }
    expect(publicUrl("example.com")).toContain("FDEA_PUBLIC_URL");
    expect(publicUrl("javascript:alert(1)")).toContain("FDEA_PUBLIC_URL");
  });
});

describe("public address guard", () => {
  it("refuses loopback, private, link-local and mapped addresses", () => {
    for (const address of [
      "127.0.0.1",
      "10.1.2.3",
      "172.20.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "::1",
      "fd00::1",
      "::ffff:127.0.0.1",
      "0.0.0.0",
    ]) {
      expect(isPublicAddress(address), address).toBe(false);
    }
    expect(isPublicAddress("93.184.216.34")).toBe(true);
    expect(isPublicAddress("2606:4700::1111")).toBe(true);
  });
});

describe("artifact packing", () => {
  it("zips the application under its directory name without node_modules", async () => {
    const app = join(home, "buy-desk");
    await mkdir(join(app, "node_modules", "pkg"), { recursive: true });
    await mkdir(join(app, "src"), { recursive: true });
    await writeFile(join(app, "node_modules", "pkg", "index.js"), "x");
    await writeFile(join(app, "UI.md"), "# UI");
    await writeFile(join(app, "src", "app.ts"), "export {};");
    const entries = unzipSync(await zipDirectory(app));
    expect(Object.keys(entries).sort()).toEqual([
      "buy-desk/UI.md",
      "buy-desk/src/app.ts",
    ]);
  });
});

describe("S3 blob store", () => {
  it("presigns path-style GET URLs for S3-compatible endpoints", async () => {
    const { S3BlobStore } = await import("../src/storage/S3BlobStore.js");
    const store = new S3BlobStore({
      accessKeyId: "id",
      secretAccessKey: "secret",
      region: "eu-west-3",
      bucket: "fdea",
      endpoint: "http://127.0.0.1:9000",
    });
    const url = new URL(
      await store.signedUrl(
        "accounts/acc_1/projects/prj_1/artifacts/job_1.zip",
        900,
      ),
    );
    expect(url.origin).toBe("http://127.0.0.1:9000");
    expect(url.pathname).toBe(
      "/fdea/accounts/acc_1/projects/prj_1/artifacts/job_1.zip",
    );
    expect(url.searchParams.get("X-Amz-Expires")).toBe("900");
  });
});

describe("generate worker", () => {
  it("removes workspaces a crash left behind when it starts", async () => {
    const root = join(home, "work-root");
    await mkdir(join(root, "fdea-generate-crashed", "app"), {
      recursive: true,
    });
    await mkdir(join(root, "unrelated"), { recursive: true });
    const ledger = {
      failInterrupted: async () => 1,
      claim: async () => undefined,
    } as unknown as JobLedger;
    const logs: string[] = [];
    const worker = new GenerateWorker({
      ledger,
      serviceFor: () => service,
      concurrency: 1,
      pollMs: 60_000,
      workRoot: root,
      log: (message) => logs.push(message),
    });
    await worker.start();
    await worker.stop();
    expect(await readdir(root)).toEqual(["unrelated"]);
    expect(logs.join("\n")).toContain("Removed 1 workspace(s)");
  });
});
