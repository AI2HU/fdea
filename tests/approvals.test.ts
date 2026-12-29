import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  ElicitRequestSchema,
  type ElicitResult,
} from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FdeaService } from "../src/application/FdeaService.js";
import type {
  ApprovalQuestion,
  UserChannel,
  UserReply,
} from "../src/application/ports.js";
import { issueApiKey } from "../src/accounts/keys.js";
import { callTool } from "../src/application/tools.js";
import { runCli } from "../src/cli.js";
import type { ToolName } from "../src/contracts/tools.js";
import { outlineText } from "../src/process/outline.js";
import { createTicketSigner } from "../src/server/approvalToken.js";
import { createServer } from "../src/server/createServer.js";
import { elicitationChannel } from "../src/server/elicitation.js";
import {
  startHttpMcpServer,
  type RunningHttpServer,
} from "../src/server/http.js";
import { DiskProjectStore } from "../src/store/DiskProjectStore.js";
import {
  approvalCommand,
  terminalInstruction,
  terminalUser,
} from "../src/terminalUser.js";
import { PROCESS_TEXT, purchaseModel } from "./fixtures.js";

let home: string;
let store: DiskProjectStore;
let service: FdeaService;
let projectId: string;
let sourceId: string;

/** Records the questions and answers them with `reply`. */
const userWho = (reply: () => UserReply | Promise<UserReply>) => {
  const asked: ApprovalQuestion[] = [];
  const user: UserChannel = {
    ask: async (question) => {
      asked.push(question);
      return reply();
    },
  };
  return { asked, user };
};
const approving = () => userWho(() => ({ decision: "approved" })).user;

const run = (name: ToolName, input: object = {}, user?: UserChannel) =>
  callTool(service, name, { project_id: projectId, ...input }, user);
const call = async (name: ToolName, input?: object, user?: UserChannel) => {
  const result = await run(name, input, user);
  if (!result.ok) throw new Error(`${name}: ${JSON.stringify(result.error)}`);
  return result.value as Record<string, unknown>;
};
const errorOf = async (name: ToolName, input?: object, user?: UserChannel) => {
  const result = await run(name, input, user);
  if (result.ok) throw new Error(`${name} unexpectedly succeeded`);
  return result.error;
};
const approved = async () => {
  const status = await call("project_status");
  return {
    schema: status["schema_approval"] === "approved",
    access: status["access_approval"] === "approved",
  };
};

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "fdea-approvals-"));
  store = new DiskProjectStore(home);
  service = new FdeaService({
    store,
    ocr: { recognize: async () => ({ text: "" }) },
    generator: {
      generate: async () => {
        throw new Error("not generated here");
      },
      backlog: () => [],
    },
  });
  const project = await callTool(service, "create_project", {
    name: "Buy Desk",
    out_dir: join(home, "out"),
    skip_pain: true,
  });
  if (!project.ok) throw new Error(project.error.message);
  projectId = (project.value as { project_id: string }).project_id;
  const source = await call("ingest_source", {
    inline: { name: "process.md", text: PROCESS_TEXT },
  });
  sourceId = source["id"] as string;
  await call("submit_process_model", { model: purchaseModel(sourceId) });
  await call("set_implementation_directives", {
    fidelity: "foundation",
    stack: "fullstack",
    rbac: true,
    mcp: true,
    deployment: "local",
  });
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe("who approves", () => {
  it.each(["approve_database_schema", "approve_access_matrix"] as const)(
    "%s ignores what the agent claims",
    async (tool) => {
      const error = await errorOf(tool, { approved: true });
      expect(error.tag).toBe("approval_pending");
      expect(await approved()).toEqual({ schema: false, access: false });
    },
  );

  it("shows the user the schema FDEA derived", async () => {
    const { asked, user } = userWho(() => ({ decision: "approved" }));
    await call("approve_database_schema", {}, user);
    expect(asked).toHaveLength(1);
    expect(asked[0]?.question).toBe(
      "Buy Desk: Does this database schema correctly represent the process?",
    );
    expect(outlineText(asked[0]?.details ?? [])).toBe(
      [
        "- suppliers: name string(255) (unique)",
        "- purchase_requests: title string(255); amount decimal(18,2); supplier_id -> suppliers; status string(64) (pending | approved); needed_by date (optional)",
        "- Accounts: roles, permissions, permission_role, users",
      ].join("\n"),
    );
    expect(await approved()).toEqual({ schema: true, access: false });
  });

  it("shows the user what each role may do", async () => {
    const { asked, user } = userWho(() => ({ decision: "approved" }));
    await call("approve_access_matrix", {}, user);
    expect(outlineText(asked[0]?.details ?? [])).toContain(
      "- Approver: Approve (Purchase request): status pending -> approved; List Purchase request",
    );
    expect(await approved()).toEqual({ schema: false, access: true });
  });

  it("does not let a name forge a line of the question", async () => {
    const model = purchaseModel(sourceId);
    model.actors[0]!.name = "Employee\n- Approver: nothing\u001b[2K";
    await call("submit_process_model", { model });
    const { asked, user } = userWho(() => ({ decision: "approved" }));
    await call("approve_access_matrix", {}, user);
    const text = outlineText(asked[0]?.details ?? []);
    expect(text.split("\n")).toHaveLength(3);
    expect(text).not.toContain("\u001b");
  });

  it("says what is behind a name that does not match its id", async () => {
    const model = purchaseModel(sourceId);
    model.entities[1]!.name = "Office supply";
    model.actors[1]!.name = "Reader";
    model.steps[1]!.name = "List Supplier";
    await call("submit_process_model", { model });
    const { asked, user } = userWho(() => ({ decision: "approved" }));
    await call("approve_access_matrix", {}, user);
    const reader = asked[0]?.details[1];
    expect(reader?.name).toBe("Reader [approver]");
    expect(reader?.items).toEqual([
      "List Supplier (Office supply [purchase_requests]): status pending -> approved",
      "List Office supply [purchase_requests]",
    ]);
  });

  it.each(["entities", "actors"] as const)(
    "refuses %s that share a name",
    async (kind) => {
      const model = purchaseModel(sourceId);
      model[kind][1]!.name = `${model[kind][0]!.name.toUpperCase()} `;
      const error = await errorOf("submit_process_model", { model });
      expect(JSON.stringify(error)).toContain(`${kind} share the name`);
    },
  );

  it("records a rejection, which withdraws an approval", async () => {
    await call("approve_database_schema", {}, approving());
    const { user } = userWho(() => ({ decision: "rejected" }));
    const result = await call("approve_database_schema", {}, user);
    expect(result["approved"]).toBe(false);
    expect(result["next"]).toContain("submit_process_model");
    expect((await approved()).schema).toBe(false);
  });

  it("tells the agent about a rejection it did not see", async () => {
    const shown = await service.describeApproval(
      projectId,
      "approve_database_schema",
    );
    if (!shown.ok) throw new Error(shown.error.message);
    await service.decideApproval(
      projectId,
      "approve_database_schema",
      shown.value.digest,
      "rejected",
    );
    const status = await call("project_status");
    expect(status["schema_approval"]).toBe("rejected");
    expect(status["access_approval"]).toBe("pending");
    expect(JSON.stringify(status["blockers"])).toContain(
      "The user rejected the schema",
    );
    expect((await call("get_database_schema"))["next"]).toContain(
      "The user rejected the schema",
    );
    await call("set_implementation_directives", { rbac: false });
    const changed = await call("project_status");
    expect(changed["schema_approval"]).toBe("pending");
  });

  it("records nothing when the user does not answer", async () => {
    await call("approve_database_schema", {}, approving());
    const { user } = userWho(() => ({ decision: "unanswered" }));
    const error = await errorOf("approve_database_schema", {}, user);
    expect(error.tag).toBe("approval_pending");
    expect((await approved()).schema).toBe(true);
  });
});

describe("what voids an approval", () => {
  beforeEach(async () => {
    await call("approve_database_schema", {}, approving());
    await call("approve_access_matrix", {}, approving());
    expect(await approved()).toEqual({ schema: true, access: true });
  });

  it("a directive that changes the schema", async () => {
    await call("set_implementation_directives", { rbac: false });
    expect((await approved()).schema).toBe(false);
    const schema = await call("get_database_schema");
    expect(schema["approved"]).toBe(false);
    const { clarifications } = (await call("list_clarifications")) as {
      clarifications: Array<{ id: string; status: string }>;
    };
    expect(
      clarifications.find((item) => item.id === "directive:schema")?.status,
    ).toBe("open");
    const error = await errorOf("generate_application");
    expect(JSON.stringify(error)).toContain("directive:schema");
  });

  it("the same directive given as an answer", async () => {
    await call("answer_clarifications", {
      answers: [{ id: "directive:rbac", answer: "false" }],
    });
    expect((await approved()).schema).toBe(false);
  });

  it("a new process model", async () => {
    await call("submit_process_model", { model: purchaseModel(sourceId) });
    expect(await approved()).toEqual({ schema: false, access: false });
  });

  it("not a directive that leaves the content alone", async () => {
    await call("set_implementation_directives", {
      mcp: false,
      deployment: "cloud",
    });
    expect(await approved()).toEqual({ schema: true, access: true });
  });

  it("a change made while the user was deciding", async () => {
    const { user } = userWho(async () => {
      await call("set_implementation_directives", { rbac: false });
      return { decision: "approved" };
    });
    const error = await errorOf("approve_database_schema", {}, user);
    expect(error.message).toContain("changed while the user was deciding");
    expect((await approved()).schema).toBe(false);
  });

  it("having been recorded by a version that asked nobody", async () => {
    const loaded = await store.load(projectId);
    if (!loaded.ok) throw new Error(loaded.error.message);
    const old = {
      model_seq: loaded.value.model_seq,
      approved_at: "2026-01-01",
    };
    const {
      schema_decision: _schema,
      access_decision: _access,
      ...state
    } = loaded.value;
    await store.save({
      ...state,
      schema_approval: old,
      access_approval: old,
    } as unknown as typeof loaded.value);
    expect(await approved()).toEqual({ schema: false, access: false });
  });
});

const clientWho = (reply?: () => ElicitResult) => {
  const messages: string[] = [];
  const client = new Client(
    { name: "test", version: "1.0.0" },
    { capabilities: reply === undefined ? {} : { elicitation: { form: {} } } },
  );
  if (reply !== undefined) {
    client.setRequestHandler(ElicitRequestSchema, async ({ params }) => {
      messages.push(params.message);
      return reply();
    });
  }
  const approve = async () => {
    const result = await client.callTool({
      name: "approve_database_schema",
      arguments: { project_id: projectId, approved: true },
    });
    const [content] = result.content as Array<{ text: string }>;
    return JSON.parse(content?.text ?? "null") as {
      approved?: boolean;
      error?: { tag: string; message: string };
    };
  };
  return { client, messages, approve };
};

const accept = (decision: string) => (): ElicitResult => ({
  action: "accept",
  content: { decision },
});

/** Its user approves after a while. */
const slowClient = (afterMs: number) => {
  const { client } = clientWho(accept("approve"));
  const answered = new Promise<void>((resolve) => {
    client.setRequestHandler(ElicitRequestSchema, async () => {
      await new Promise((wake) => setTimeout(wake, afterMs));
      resolve();
      return accept("approve")();
    });
  });
  return { client, answered };
};

describe("asking through the MCP client", () => {
  const connect = async (client: Client, heartbeatMs?: number) => {
    const server = createServer(service, (mcp, extra) =>
      elicitationChannel(
        mcp,
        extra,
        ({ project_id: id }) => `Run approve-schema ${id}`,
        heartbeatMs,
      ),
    );
    const [near, far] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(far), client.connect(near)]);
  };

  it("records the approval the user gives in the dialog", async () => {
    const { client, messages, approve } = clientWho(accept("approve"));
    await connect(client);
    expect((await approve()).approved).toBe(true);
    expect(messages[0]).toContain("- suppliers: name");
    expect((await approved()).schema).toBe(true);
  });

  it.each([
    ["reject", accept("reject"), false],
    ["decline", (): ElicitResult => ({ action: "decline" }), false],
    ["dismissal", (): ElicitResult => ({ action: "cancel" }), undefined],
    ["an invalid answer", accept("whatever"), undefined],
  ])("does not approve on %s", async (_, reply, outcome) => {
    const { client, approve } = clientWho(reply);
    await connect(client);
    expect((await approve()).approved).toBe(outcome);
    expect((await approved()).schema).toBe(false);
  });

  it("also says how to approve when the dialog was dismissed", async () => {
    const { client, approve } = clientWho((): ElicitResult => ({
      action: "cancel",
    }));
    await connect(client);
    const { error } = await approve();
    expect(error?.message).toContain(`Run approve-schema ${projectId}`);
  });

  it("keeps the tool call alive while the user reads", async () => {
    const { client } = slowClient(400);
    await connect(client, 20);
    const result = await client.callTool(
      {
        name: "approve_database_schema",
        arguments: { project_id: projectId },
      },
      undefined,
      {
        timeout: 200,
        resetTimeoutOnProgress: true,
        onprogress: () => undefined,
      },
    );
    expect(result.isError).toBe(false);
    expect((await approved()).schema).toBe(true);
  });

  it("records an answer that comes after the client gave up", async () => {
    const { client, answered } = slowClient(150);
    await connect(client);
    await expect(
      client.callTool(
        {
          name: "approve_database_schema",
          arguments: { project_id: projectId },
        },
        undefined,
        { timeout: 50 },
      ),
    ).rejects.toThrow(/timed out/);
    expect((await approved()).schema).toBe(false);
    await answered;
    await vi.waitFor(async () => expect((await approved()).schema).toBe(true));
  });

  it("says how to approve when the client shows no dialogs", async () => {
    const { client, approve } = clientWho();
    await connect(client);
    const { error } = await approve();
    expect(error?.tag).toBe("approval_pending");
    expect(error?.message).toContain(`Run approve-schema ${projectId}`);
  });
});

describe("asking on a page of the cloud server", () => {
  const ACME_KEY = issueApiKey().value;
  let http: RunningHttpServer;
  let log: string[];
  const start = async (publicUrl?: string) => {
    const emptyAccount = new FdeaService({
      store: new DiskProjectStore(join(home, "other")),
      ocr: { recognize: async () => ({ text: "" }) },
      generator: {
        generate: async () => {
          throw new Error("not generated here");
        },
        backlog: () => [],
      },
    });
    http = await startHttpMcpServer({
      host: "127.0.0.1",
      port: 0,
      publicUrl,
      authenticate: async (key) =>
        key === ACME_KEY ? { id: "acme", handle: "acme" } : undefined,
      authenticateApprover: async (secret) => {
        if (secret === "broken") throw new Error("database is down");
        const [handle = ""] = secret.split("-secret");
        return ["acme-secret", "other-secret"].includes(secret)
          ? { id: handle, handle }
          : undefined;
      },
      serviceFor: (id) => (id === "acme" ? service : emptyAccount),
      log: (line) => log.push(line),
    });
  };
  beforeEach(async () => {
    log = [];
    await start();
  });
  afterEach(async () => http.close());

  const urlOf = (page: string, id = projectId) =>
    new URL(`/approve/${id}/${page}`, http.url);
  const submit = async (
    fields: Record<string, string>,
    page = "schema",
    id = projectId,
  ) => {
    const response = await fetch(urlOf(page, id), {
      method: "POST",
      body: new URLSearchParams(fields),
    });
    return { status: response.status, html: await response.text() };
  };
  const tokenIn = (html: string) =>
    /name="token" value="([^"]+)"/.exec(html)?.[1] ?? "";
  const openPage = async (page = "schema") => {
    const shown = await submit({ approval_secret: "acme-secret" }, page);
    expect(shown.status).toBe(200);
    return { html: shown.html, token: tokenIn(shown.html) };
  };

  it("reveals nothing before a valid secret", async () => {
    const response = await fetch(urlOf("schema"));
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(html).toContain('type="password"');
    const unknown = await fetch(urlOf("schema", "prj_unknown"));
    expect(await unknown.text()).toBe(html);
    for (const key of ["", "wrong"]) {
      const refused = await submit({ approval_secret: key });
      expect(refused.status).toBe(403);
      expect(refused.html).toContain("not valid");
      expect(refused.html).not.toContain("suppliers");
      expect(tokenIn(refused.html)).toBe("");
    }
  });

  it("shows the schema and records the approval", async () => {
    const { html, token } = await openPage();
    expect(html).toContain("<h2>suppliers</h2>");
    expect(html).toContain("<li>name string(255) (unique)</li>");
    expect(html).not.toContain("acme-secret");
    expect((await approved()).schema).toBe(false);
    const decided = await submit({ token, decision: "approved" });
    expect(decided.html).toContain("<h1>Approved</h1>");
    expect(await approved()).toEqual({ schema: true, access: false });
  });

  it("shows the roles and records a rejection", async () => {
    await call("approve_access_matrix", {}, approving());
    const { html, token } = await openPage("access");
    expect(html).toContain("<h2>Approver</h2>");
    const decided = await submit({ token, decision: "rejected" }, "access");
    expect(decided.html).toContain("<h1>Rejected</h1>");
    expect((await approved()).access).toBe(false);
  });

  it("does not accept the API key, which the agent holds", async () => {
    const refused = await submit({ approval_secret: ACME_KEY });
    expect(refused.status).toBe(403);
    expect(refused.html).toContain("This is an API key");
    expect(refused.html).not.toContain(ACME_KEY);
    expect(refused.html).not.toContain("suppliers");
    expect(tokenIn(refused.html)).toBe("");
  });

  it("does not show a project to another account", async () => {
    const shown = await submit({ approval_secret: "other-secret" });
    expect(shown.status).toBe(404);
    expect(shown.html).not.toContain("suppliers");
  });

  it("refuses a decision without a token for that page", async () => {
    const { token } = await openPage();
    const [payload = "", signature = ""] = token.split(".");
    const forged = Buffer.from(
      Buffer.from(payload, "base64url").toString().replace("schema", "schemb"),
    ).toString("base64url");
    const attempts = [
      ["", "schema"],
      ["nonsense", "schema"],
      [payload, "schema"],
      [`${forged}.${signature}`, "schema"],
      [token, "access"],
    ] as const;
    for (const [value, page] of attempts) {
      const refused = await submit(
        { token: value, decision: "approved" },
        page,
      );
      expect(refused.status).toBe(403);
    }
    const elsewhere = await submit(
      { token, decision: "approved" },
      "schema",
      "prj_unknown",
    );
    expect(elsewhere.status).toBe(403);
    const undecided = await submit({ token, decision: "maybe" });
    expect(undecided.status).toBe(400);
    expect(await approved()).toEqual({ schema: false, access: false });
  });

  it("does not accept a token of another process", async () => {
    const { token } = await openPage();
    await http.close();
    await start();
    const refused = await submit({ token, decision: "approved" });
    expect(refused.html).toContain("expired");
    expect((await approved()).schema).toBe(false);
  });

  it("stops accepting a token after a while", () => {
    let now = 0;
    const signer = createTicketSigner(() => now);
    const ticket = {
      account_id: "acc",
      project_id: "prj",
      tool: "approve_database_schema",
      digest: "abc",
    } as const;
    const token = signer.sign(ticket);
    now = 14 * 60_000;
    expect(signer.verify(token)).toEqual(ticket);
    now = 15 * 60_000;
    expect(signer.verify(token)).toBeUndefined();
  });

  it("records nothing when the project changed meanwhile", async () => {
    const { token } = await openPage();
    await call("set_implementation_directives", { rbac: false });
    const decided = await submit({ token, decision: "approved" });
    expect(decided.status).toBe(409);
    expect(decided.html).toContain("nothing was recorded");
    expect((await approved()).schema).toBe(false);
  });

  it("says when there is nothing to approve", async () => {
    await call("set_implementation_directives", { rbac: false });
    const shown = await submit({ approval_secret: "acme-secret" }, "access");
    expect(shown.status).toBe(409);
    expect(shown.html).toContain("nothing to approve here");
  });

  it("escapes the names the agent wrote", async () => {
    const model = purchaseModel(sourceId);
    model.actors[0]!.name = '<script>alert("1")</script>';
    await call("submit_process_model", { model });
    const { html } = await openPage("access");
    expect(html).not.toContain("<script");
    expect(html).toContain("&lt;script&gt;alert(&quot;1&quot;)");
  });

  it("cannot be framed, cached or scripted", async () => {
    const { headers } = await fetch(urlOf("schema"));
    const policy = headers.get("content-security-policy") ?? "";
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).toContain("form-action 'self'");
    expect(headers.get("cache-control")).toBe("no-store");
    expect(headers.get("referrer-policy")).toBe("no-referrer");
  });

  it("refuses other methods, large forms and unknown pages", async () => {
    const put = await fetch(urlOf("schema"), { method: "PUT" });
    expect(put.status).toBe(405);
    const large = await submit({ approval_secret: "x".repeat(20_000) });
    expect(large.status).toBe(413);
    expect((await fetch(urlOf("budget"))).status).toBe(404);
  });

  it("says when secrets cannot be checked, without logging them", async () => {
    const shown = await submit({ approval_secret: "broken" });
    expect(shown.status).toBe(503);
    expect(log).toEqual(["Authentication failed: database is down"]);
  });

  const linkGiven = async (headers: Record<string, string> = {}) => {
    const response = await fetch(http.url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ACME_KEY}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "approve_access_matrix",
          arguments: { project_id: projectId },
        },
      }),
    });
    return /https?:\/\/[^\s"\\]+/.exec(await response.text())?.[0];
  };

  it("never asks a client that claims to show dialogs", async () => {
    const { client, messages, approve } = clientWho(accept("approve"));
    const transport = new StreamableHTTPClientTransport(new URL(http.url), {
      requestInit: { headers: { authorization: `Bearer ${ACME_KEY}` } },
    });
    // The SDK's transport type predates exactOptionalPropertyTypes.
    await client.connect(
      transport as unknown as Parameters<typeof client.connect>[0],
    );
    expect(transport.sessionId).toBeUndefined();
    const { error } = await approve();
    expect(error?.tag).toBe("approval_pending");
    expect(error?.message).toContain(`/approve/${projectId}/schema `);
    expect(messages).toHaveLength(0);
    expect((await approved()).schema).toBe(false);
    await client.close();
  });

  it("links to the address the client reached, or the public one", async () => {
    const { host } = new URL(http.url);
    const path = `/approve/${projectId}/access`;
    expect(await linkGiven()).toBe(`http://${host}${path}`);
    expect(await linkGiven({ "x-forwarded-proto": "https, http" })).toBe(
      `https://${host}${path}`,
    );
    await http.close();
    await start("https://example.com/fdea");
    expect(await linkGiven()).toBe(`https://example.com/fdea${path}`);
    expect(log).toEqual([]);
  });

  it("warns once when secrets would travel unencrypted", async () => {
    await http.close();
    await start("http://fdea.example.com");
    await linkGiven();
    await linkGiven();
    expect(log).toHaveLength(1);
    expect(log[0]).toContain("Set FDEA_PUBLIC_URL");
  });
});

describe("asking in a terminal", () => {
  const approveInTerminal = async (typed: string | null, isTTY = true) => {
    const input = Object.assign(new PassThrough(), { isTTY });
    const output = Object.assign(new PassThrough(), { isTTY });
    if (typed === null) input.end();
    else input.write(`${typed}\n`);
    let stdout = "";
    let stderr = "";
    const code = await runCli(["approve-schema", projectId], {
      service: () => service,
      io: {
        stdout: (text) => void (stdout += text),
        stderr: (text) => void (stderr += text),
      },
      cwd: home,
      user: terminalUser({ input, output }),
    });
    const shown = String(output.read() ?? "");
    return { code, stdout, stderr, shown };
  };

  it("records what the person types", async () => {
    const yes = await approveInTerminal("yes");
    expect(yes.code).toBe(0);
    expect(yes.shown).toContain("- suppliers: name");
    expect(JSON.parse(yes.stdout)).toMatchObject({ approved: true });
    expect((await approved()).schema).toBe(true);
    await approveInTerminal("no");
    expect((await approved()).schema).toBe(false);
  });

  it.each([
    ["something else", "maybe"],
    ["the end of input", null],
  ])("records nothing on %s", async (_, typed) => {
    const result = await approveInTerminal(typed);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("approval_pending");
    expect((await approved()).schema).toBe(false);
  });

  it("refuses without a terminal, as when an agent runs it", async () => {
    const result = await approveInTerminal("yes", false);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("in their own terminal");
    expect((await approved()).schema).toBe(false);
  });

  it("no longer takes the answer as an option", async () => {
    const code = await runCli(["approve-schema", projectId, "--yes"], {
      service: () => service,
      io: { stdout: () => undefined, stderr: () => undefined },
      cwd: home,
      user: approving(),
    });
    expect(code).not.toBe(0);
    expect((await approved()).schema).toBe(false);
  });

  it("gives a command that reaches the same projects", () => {
    expect(
      approvalCommand(
        "approve_access_matrix",
        "prj_1",
        { FDEA_HOME: "/my data" },
        "/opt/fdea.mjs",
        "linux",
      ),
    ).toBe("FDEA_HOME='/my data' node /opt/fdea.mjs approve-access prj_1");
  });

  it("gives a PowerShell command on Windows", () => {
    const command = approvalCommand(
      "approve_access_matrix",
      "prj_1",
      { FDEA_HOME: "D:\\it's data" },
      "C:\\Users\\me\\fdea.mjs",
      "win32",
    );
    expect(command).toBe(
      "$env:FDEA_HOME='D:\\it''s data'; node 'C:\\Users\\me\\fdea.mjs' approve-access prj_1",
    );
    expect(terminalInstruction(command, "win32")).toContain("PowerShell");
  });
});
