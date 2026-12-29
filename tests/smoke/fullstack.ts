import { spawn, type ChildProcess } from "node:child_process";
import { access, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseEnv } from "node:util";
import pg from "pg";
import {
  attribute,
  buildPlan,
  createFields,
  initialValues,
  updateFields,
  type EntityPlan,
  type GenerationPlan,
} from "../../src/codegen/adonis/plan.js";
import type { MockData } from "../../src/contracts/mockData.js";
import type { Field, ProcessModel } from "../../src/contracts/processModel.js";
import { camelCase } from "../../src/process/naming.js";
import { crudPermission } from "../../src/process/access.js";
import { Checks, run, runOk, tail } from "./checks.js";
import type { Combo } from "./combos.js";
import { accepted, Session, waitFor, type Response } from "./http.js";
import { McpClient } from "./mcp.js";

const PASSWORD = "smoke-password-1";

interface SmokeUser {
  readonly email: string;
  readonly fullName: string;
  /** Role slug; undefined without RBAC. */
  readonly role: string | undefined;
  readonly permissions: ReadonlySet<string>;
}

interface Database {
  readonly env: Record<string, string>;
  readonly drop: () => Promise<void>;
}

const usersOf = (plan: GenerationPlan, rbac: boolean): SmokeUser[] =>
  rbac
    ? plan.roles.map((role) => ({
        email: `${role.actor.id}@smoke.test`,
        fullName: role.actor.name,
        role: role.actor.id,
        permissions: new Set(role.permissions),
      }))
    : [
        {
          email: "user@smoke.test",
          fullName: "Smoke User",
          role: undefined,
          permissions: new Set(plan.permissions),
        },
      ];

/** Entities ordered so that every referenced entity comes before its referrers. */
const referenceOrder = (plan: GenerationPlan): EntityPlan[] => {
  const ordered: EntityPlan[] = [];
  const visit = (entity: EntityPlan, path: Set<string>): void => {
    if (ordered.includes(entity) || path.has(entity.entity.id)) return;
    path.add(entity.entity.id);
    for (const { target } of entity.references) visit(target, path);
    ordered.push(entity);
  };
  for (const entity of plan.entities) visit(entity, new Set());
  return ordered;
};

let counter = 0;
const valueFor = (
  field: Field,
  ids: ReadonlyMap<string, number>,
): string | number | undefined => {
  counter += 1;
  switch (field.type) {
    case "string":
    case "text":
      return `Smoke ${field.name} ${counter}`;
    case "integer":
      return counter;
    case "decimal":
      return "12.50";
    case "boolean":
      return "true";
    case "date":
      return "2026-01-15";
    case "datetime":
      return "2026-01-15T10:00";
    case "enum":
      return field.enum_values?.[0];
    case "reference":
      return field.references === undefined
        ? undefined
        : ids.get(field.references);
  }
};

const payloadFor = (
  fields: readonly Field[],
  ids: ReadonlyMap<string, number>,
): Record<string, string | number> => {
  const form: Record<string, string | number> = {};
  for (const field of fields) {
    const value = valueFor(field, ids);
    if (value !== undefined) form[attribute(field)] = value;
  }
  return form;
};

const rowsOf = (
  response: Response,
  entity: EntityPlan,
): Array<Record<string, unknown>> | undefined => {
  const rows = response.page?.props[entity.names.pluralVar];
  return Array.isArray(rows)
    ? (rows as Array<Record<string, unknown>>)
    : undefined;
};

const describe = (response: Response): string =>
  `HTTP ${response.status}${response.location === undefined ? "" : ` → ${response.location}`}${response.page === undefined ? `: ${tail(response.body, 300)}` : ` (${response.page.component})`}`;

const expectedStatus = (allowed: boolean): number => (allowed ? 200 : 403);

/**
 * Bouncer answers a refused form post by flashing the error and redirecting
 * back, and a refused JSON request with 403; either is a refusal as long as
 * the data did not change.
 */
const refused = (response: Response, unchanged: boolean): boolean =>
  unchanged &&
  (response.status === 403 ||
    response.status === 302 ||
    response.status === 303);

const snapshot = (row: Record<string, unknown> | undefined): string => {
  if (row === undefined) return "missing";
  const { updatedAt: _updatedAt, ...rest } = row;
  return JSON.stringify(rest);
};

const createDatabase = async (adminUrl: string): Promise<Database> => {
  const name = `fdea_smoke_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const url = new URL(adminUrl);
  return {
    env: {
      DB_HOST: url.hostname,
      DB_PORT: url.port === "" ? "5432" : url.port,
      DB_USER: decodeURIComponent(url.username),
      DB_PASSWORD: decodeURIComponent(url.password),
      DB_DATABASE: name,
    },
    drop: async () => {
      const client = new pg.Client({ connectionString: adminUrl });
      await client.connect();
      await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await client.end();
    },
  };
};

/** A list tool answers its permitted roles in a usable shape and refuses the rest. */
const checkMcpList = async (
  client: McpClient,
  user: SmokeUser,
  entity: EntityPlan,
  checks: Checks,
): Promise<void> => {
  const name = `${entity.entity.id}_list`;
  const allowed = user.permissions.has(
    crudPermission(entity.entity.id, "list"),
  );
  const result = await client.callTool(name, {});
  checks.expect(
    `${user.email}: MCP ${name} ${allowed ? "answers" : "is denied"}`,
    allowed ? result.ok : !result.ok,
    JSON.stringify(result.raw).slice(0, 300),
  );
  if (!allowed || !result.ok) return;
  const rows = result.structured?.[entity.names.pluralVar];
  checks.expect(
    `MCP ${name} returns ${entity.names.pluralVar} as an array`,
    Array.isArray(rows),
    `structuredContent.${entity.names.pluralVar} is ${JSON.stringify(rows).slice(0, 160)}`,
  );
  checks.expect(
    `MCP ${name} also answers in content`,
    result.contentCount > 0,
    "result.content is empty; clients that read only content see nothing",
  );
};

/**
 * An update tool follows the rules of the form: it ignores a field the server
 * manages, refuses an invalid value, and keeps an optional field left out.
 */
const checkMcpUpdate = async (
  client: McpClient,
  entity: EntityPlan,
  ids: ReadonlyMap<string, number>,
  rowById: (id: number) => Promise<Record<string, unknown> | undefined>,
  checks: Checks,
): Promise<void> => {
  const id = ids.get(entity.entity.id);
  if (id === undefined) return;
  const readRow = () => rowById(id);
  const name = `${entity.entity.id}_update`;
  const fields = updateFields(entity);
  const complete = { id, ...payloadFor(fields, ids) };
  const filled = await client.callTool(name, complete);
  checks.expect(
    `MCP ${name} accepts a valid update`,
    filled.ok,
    JSON.stringify(filled.raw).slice(0, 300),
  );

  for (const { field } of entity.managed) {
    const key = attribute(field);
    const before = (await readRow())?.[key];
    const other = field.enum_values?.find((value) => value !== before);
    await client.callTool(name, { ...complete, [key]: other });
    const after = (await readRow())?.[key];
    checks.expect(
      `MCP ${name} cannot set ${key}`,
      before !== undefined && after === before,
      `${key} went from ${String(before)} to ${String(after)}`,
    );
  }

  const optional = fields.filter((field) => !field.required).map(attribute);
  if (optional.length > 0) {
    const before = await readRow();
    const partial = await client.callTool(
      name,
      Object.fromEntries(
        Object.entries(complete).filter(([key]) => !optional.includes(key)),
      ),
    );
    const after = await readRow();
    checks.expect(
      `MCP ${name} keeps optional fields left out`,
      partial.ok &&
        optional.every(
          (key) => before?.[key] != null && after?.[key] === before[key],
        ),
      `${JSON.stringify(partial.raw).slice(0, 300)}; before ${snapshot(before)}; after ${snapshot(after)}`,
    );
  }

  const text = fields.find((field) => field.type === "string");
  if (text === undefined) return;
  const before = snapshot(await readRow());
  const invalid = await client.callTool(name, {
    ...complete,
    [attribute(text)]: "x".repeat(300),
  });
  const after = snapshot(await readRow());
  checks.expect(
    `MCP ${name} refuses an invalid ${attribute(text)}`,
    !invalid.ok && after === before,
    `${JSON.stringify(invalid.raw).slice(0, 300)}; row ${before === after ? "unchanged" : "changed"}`,
  );
};

export interface FullstackOptions {
  readonly appDir: string;
  readonly combo: Combo;
  readonly model: ProcessModel;
  readonly mockData: MockData | undefined;
  readonly port: number;
  /** PostgreSQL URL allowed to create and drop databases; needed for cloud. */
  readonly adminDatabaseUrl: string | undefined;
}

/** Builds, migrates, seeds and boots a generated fullstack app, then drives it. */
export const checkFullstack = async (
  options: FullstackOptions,
  checks: Checks,
): Promise<void> => {
  const { appDir, combo, model } = options;
  const plan = buildPlan(model);
  const buildDir = join(appDir, "build");
  const users = usersOf(plan, combo.rbac);

  let database: Database | undefined;
  if (combo.deployment === "cloud") {
    if (options.adminDatabaseUrl === undefined) {
      checks.skip(
        "runtime",
        "Set FDEA_SMOKE_DATABASE_URL to a PostgreSQL URL that may create databases.",
      );
      return;
    }
    database = await createDatabase(options.adminDatabaseUrl);
  }

  const dotenv = parseEnv(await readFile(join(appDir, ".env"), "utf8"));
  const env: Record<string, string> = {
    ...(dotenv as Record<string, string>),
    ...database?.env,
    NODE_ENV: "production",
    HOST: "127.0.0.1",
    PORT: String(options.port),
    LOG_LEVEL: "warn",
  };
  delete env["APP_URL"];
  const ace = (args: readonly string[], input?: string) =>
    run("node", ["ace.js", ...args], {
      cwd: buildDir,
      env,
      timeoutMs: 2 * 60_000,
      ...(input === undefined ? {} : { input }),
    });

  let server: ChildProcess | undefined;
  let serverOutput = "";
  try {
    const built = await checks.step("production build", () =>
      runOk("node", ["ace", "build"], { cwd: appDir, timeoutMs: 10 * 60_000 }),
    );
    if (built === undefined) return;
    const installed = await checks.step("production install", () =>
      runOk("npm", ["ci", "--omit=dev"], {
        cwd: buildDir,
        timeoutMs: 10 * 60_000,
      }),
    );
    if (installed === undefined) return;

    if (combo.deployment === "local") {
      const hasStorage = await access(join(buildDir, "storage")).then(
        () => true,
        () => false,
      );
      checks.expect(
        "production build ships the SQLite storage directory",
        hasStorage,
        "build/ has no storage/ directory, so migrations and the server cannot open storage/db.sqlite3 (the Dockerfile image has the same layout). Worked around with mkdir to continue.",
      );
      if (!hasStorage) await mkdir(join(buildDir, "storage"));
    }

    const migrate = await ace(["migration:run", "--force"]);
    if (
      !checks.expect(
        "migration:run (production)",
        migrate.code === 0,
        tail(migrate.output),
      )
    )
      return;
    const seed = await ace(["db:seed"]);
    checks.expect(
      "db:seed (production)",
      seed.code === 0 && !/❯ error/.test(seed.output),
      tail(seed.output),
    );

    // The emitted command itself, with no terminal: scripts, CI and agents use it this way.
    for (const user of users) {
      const created = await ace([
        "user:create",
        `--email=${user.email}`,
        `--full-name=${user.fullName}`,
        `--password=${PASSWORD}`,
        ...(user.role === undefined ? [] : [`--role=${user.role}`]),
      ]);
      if (
        !checks.expect(
          `user:create ${user.email} without a terminal`,
          created.code === 0 && /created/.test(created.output),
          tail(created.output, 600),
        )
      )
        return;
    }

    server = spawn("node", ["bin/server.js"], {
      cwd: buildDir,
      env: { ...process.env, ...env },
    });
    server.on("error", (error) => (serverOutput += `\n${String(error)}`));
    server.stdout?.on("data", (chunk: Buffer) => (serverOutput += chunk));
    server.stderr?.on("data", (chunk: Buffer) => (serverOutput += chunk));
    const base = `http://127.0.0.1:${options.port}`;
    if (
      !checks.expect(
        "server boots",
        await waitFor(`${base}/login`, 60_000),
        tail(serverOutput),
      )
    )
      return;

    const sessions = new Map<SmokeUser, Session>();
    for (const user of users) {
      const session = new Session(base);
      const login = await session.login(user.email, PASSWORD);
      const dashboard = await session.get("/dashboard");
      if (
        checks.expect(
          `${user.email}: sign in`,
          login.location?.endsWith("/dashboard") === true &&
            dashboard.status === 200,
          `login ${describe(login)}; dashboard ${describe(dashboard)}`,
        )
      )
        sessions.set(user, session);
    }
    if (sessions.size !== users.length) return;
    const sessionOf = (user: SmokeUser): Session => sessions.get(user)!;
    const can = (user: SmokeUser, permission: string) =>
      user.permissions.has(permission);
    const firstWith = (permission: string) =>
      users.find((user) => can(user, permission));

    /** GET a list page; on a prototype, it holds exactly the mock rows. */
    const checkListPage = async (user: SmokeUser, entity: EntityPlan) => {
      const base = `/${entity.names.routePath}`;
      const allowed = can(user, crudPermission(entity.entity.id, "list"));
      const list = await sessionOf(user).get(base);
      const rows = rowsOf(list, entity);
      checks.expect(
        `${user.email}: GET ${base}`,
        list.status === expectedStatus(allowed) &&
          (!allowed ||
            (list.page?.component === `${entity.names.pageDir}/index` &&
              rows !== undefined)),
        `expected ${expectedStatus(allowed)}, got ${describe(list)}`,
      );
      const mockRows = options.mockData?.entities.find(
        (item) => item.entity_id === entity.entity.id,
      )?.rows.length;
      if (!allowed || mockRows === undefined || rows === undefined) return;
      checks.expect(
        `${user.email}: ${base} lists the ${mockRows} mock rows`,
        rows.length === mockRows,
        `listed ${rows.length}`,
      );
    };

    // Reads before any write, so prototype lists hold exactly the mock rows.
    for (const entity of plan.entities) {
      const base = `/${entity.names.routePath}`;
      for (const user of users) {
        if (entity.crud.has("list")) await checkListPage(user, entity);
        if (entity.crud.has("create")) {
          const allowed = can(user, crudPermission(entity.entity.id, "create"));
          const form = await sessionOf(user).get(`${base}/create`);
          checks.expect(
            `${user.email}: GET ${base}/create`,
            form.status === expectedStatus(allowed),
            `expected ${expectedStatus(allowed)}, got ${describe(form)}`,
          );
        }
      }
    }

    const ids = new Map<string, number>();
    for (const row of options.mockData?.entities ?? []) {
      if (row.rows.length > 0) ids.set(row.entity_id, 1);
    }
    const lister = (entity: EntityPlan) =>
      firstWith(crudPermission(entity.entity.id, "list"));
    const readRows = async (entity: EntityPlan) => {
      const user = lister(entity);
      if (user === undefined) return undefined;
      return rowsOf(
        await sessionOf(user).get(`/${entity.names.routePath}`),
        entity,
      );
    };
    const rowById = async (entity: EntityPlan, id: number) =>
      (await readRows(entity))?.find((row) => Number(row["id"]) === id);
    const newestId = async (entity: EntityPlan) => {
      const rows = await readRows(entity);
      const found = rows
        ?.map((row) => Number(row["id"]))
        .filter(Number.isFinite);
      return found === undefined || found.length === 0
        ? undefined
        : Math.max(...found);
    };

    /** Creates one record as the first role allowed to; the others are refused. */
    const createRecord = async (
      entity: EntityPlan,
      label: string,
    ): Promise<number | undefined> => {
      const base = `/${entity.names.routePath}`;
      const permission = crudPermission(entity.entity.id, "create");
      const form = payloadFor(createFields(entity), ids);
      for (const user of users.filter(
        (candidate) => !can(candidate, permission),
      )) {
        const before = (await readRows(entity))?.length;
        const denied = await sessionOf(user).request("POST", base, {
          form,
          referer: `${base}/create`,
        });
        const after = (await readRows(entity))?.length;
        checks.expect(
          `${user.email}: POST ${base} is refused`,
          refused(denied, before === after),
          `${describe(denied)}; rows ${String(before)} → ${String(after)}`,
        );
      }
      const creator = firstWith(permission);
      if (creator === undefined) return undefined;
      const store = await sessionOf(creator).request("POST", base, {
        form,
        referer: `${base}/create`,
      });
      if (
        !checks.expect(
          `${creator.email}: POST ${base} (${label})`,
          accepted(store, "/create"),
          `${describe(store)}; payload ${JSON.stringify(form)}`,
        )
      )
        return undefined;
      const fromLocation = /\/(\d+)$/.exec(store.location ?? "")?.[1];
      return fromLocation === undefined
        ? await newestId(entity)
        : Number(fromLocation);
    };

    for (const entity of referenceOrder(plan)) {
      const base = `/${entity.names.routePath}`;
      if (entity.crud.has("create")) {
        const id = await createRecord(entity, "store");
        if (id !== undefined) ids.set(entity.entity.id, id);
      }
      const id = ids.get(entity.entity.id);
      if (id === undefined) continue;

      for (const kind of ["view", "update"] as const) {
        if (!entity.crud.has(kind)) continue;
        const path = kind === "view" ? `${base}/${id}` : `${base}/${id}/edit`;
        const page = kind === "view" ? "show" : "edit";
        for (const user of users) {
          const allowed = can(user, crudPermission(entity.entity.id, kind));
          const response = await sessionOf(user).get(path);
          checks.expect(
            `${user.email}: GET ${path}`,
            response.status === expectedStatus(allowed) &&
              (!allowed ||
                response.page?.component === `${entity.names.pageDir}/${page}`),
            `expected ${expectedStatus(allowed)}, got ${describe(response)}`,
          );
        }
      }

      if (entity.crud.has("update")) {
        const permission = crudPermission(entity.entity.id, "update");
        const ordered = [
          ...users.filter((user) => !can(user, permission)),
          ...users.filter((user) => can(user, permission)).slice(0, 1),
        ];
        for (const user of ordered) {
          const allowed = can(user, permission);
          const form = payloadFor(updateFields(entity), ids);
          const before = snapshot(await rowById(entity, id));
          const response = await sessionOf(user).request(
            "PUT",
            `${base}/${id}`,
            { form, referer: `${base}/${id}/edit` },
          );
          const after = snapshot(await rowById(entity, id));
          checks.expect(
            `${user.email}: PUT ${base}/${id}${allowed ? "" : " is refused"}`,
            allowed
              ? accepted(response, "/edit") && after !== before
              : refused(response, after === before),
            `${describe(response)}; payload ${JSON.stringify(form)}; row ${before === after ? "unchanged" : "changed"}`,
          );
        }
      }
    }

    for (const entity of plan.entities) {
      const base = `/${entity.names.routePath}`;
      for (const transition of entity.transitions) {
        const field = camelCase(transition.field);
        const initial = initialValues(entity).find(
          (value) => value.field.name === transition.field,
        )?.value;
        if (
          !entity.crud.has("create") ||
          initial === undefined ||
          (transition.from !== undefined && !transition.from.includes(initial))
        ) {
          checks.skip(
            `${transition.routeName}`,
            "no record can be created in a state this transition leaves",
          );
          continue;
        }
        const id = await createRecord(
          entity,
          `record for ${transition.stepId}`,
        );
        if (id === undefined) continue;
        const path = `${base}/${id}/${transition.stepId.replaceAll("_", "-")}`;
        const stateOf = async () =>
          (await readRows(entity))?.find((row) => Number(row["id"]) === id)?.[
            field
          ];
        for (const user of users.filter(
          (candidate) => !can(candidate, transition.permission),
        )) {
          const denied = await sessionOf(user).request("POST", path, {
            referer: base,
          });
          const state = await stateOf();
          checks.expect(
            `${user.email}: POST ${path} is refused`,
            refused(denied, state === initial),
            `${describe(denied)}; ${field} is ${String(state)}`,
          );
        }
        const actor = firstWith(transition.permission);
        if (actor === undefined) continue;
        const moved = await sessionOf(actor).request("POST", path, {
          referer: base,
        });
        const state = await stateOf();
        checks.expect(
          `${actor.email}: POST ${path} moves ${field} to ${transition.to}`,
          (moved.status === 302 || moved.status === 303) &&
            state === transition.to,
          `${describe(moved)}; ${field} is ${String(state)}`,
        );
        if (
          transition.from !== undefined &&
          !transition.from.includes(transition.to)
        ) {
          const again = await sessionOf(actor).request("POST", path, {
            referer: base,
          });
          const after = await stateOf();
          checks.expect(
            `${actor.email}: POST ${path} again is refused`,
            again.status < 400 && after === transition.to,
            `${describe(again)}; ${field} is ${String(after)}`,
          );
        }
      }
    }

    for (const entity of plan.entities) {
      if (!entity.crud.has("delete")) continue;
      const id = await createRecord(entity, "record to delete");
      if (id === undefined) continue;
      const path = `/${entity.names.routePath}/${id}`;
      const permission = crudPermission(entity.entity.id, "delete");
      for (const user of users) {
        const allowed = can(user, permission);
        const response = await sessionOf(user).request("DELETE", path, {
          referer: `/${entity.names.routePath}`,
        });
        const still = (await rowById(entity, id)) !== undefined;
        checks.expect(
          `${user.email}: DELETE ${path}${allowed ? "" : " is refused"}`,
          allowed
            ? accepted(response, path) && !still
            : refused(response, still),
          `${describe(response)}; row ${still ? "still there" : "gone"}`,
        );
        if (allowed) break;
      }
    }

    if (combo.mcp) {
      for (const user of users) {
        const token = await ace(["mcp:token", `--email=${user.email}`]);
        const value = /oat_[A-Za-z0-9._~-]+/.exec(token.output)?.[0];
        if (
          !checks.expect(
            `${user.email}: mcp:token`,
            value !== undefined,
            tail(token.output),
          ) ||
          value === undefined
        )
          continue;
        const client = new McpClient(`${base}/mcp`, value);
        const initialized = await checks.step(
          `${user.email}: MCP initialize`,
          async () => {
            await client.initialize();
            return true;
          },
        );
        if (initialized === undefined) continue;
        const whoami = await client.callTool("whoami", {});
        checks.expect(
          `${user.email}: MCP whoami`,
          whoami.structured?.["email"] === user.email,
          JSON.stringify(whoami.raw).slice(0, 300),
        );
        for (const entity of plan.entities.filter((item) =>
          item.crud.has("list"),
        ))
          await checkMcpList(client, user, entity, checks);
        for (const entity of plan.entities.filter((item) =>
          can(user, crudPermission(item.entity.id, "update")),
        ))
          await checkMcpUpdate(
            client,
            entity,
            ids,
            (id) => rowById(entity, id),
            checks,
          );
      }
    }
  } finally {
    server?.kill("SIGTERM");
    if (server !== undefined && checks.failed.length > 0) {
      const errors = serverOutput
        .split("\n")
        .filter((line) => /"level":50|error/i.test(line))
        .slice(-5);
      if (errors.length > 0)
        checks.record(
          "server log (errors)",
          "skip",
          tail(errors.join("\n"), 1500),
        );
    }
    await database?.drop();
  }
};
